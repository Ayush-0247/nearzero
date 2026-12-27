import { randomBytes } from "node:crypto";
import {
  AppError,
  type CreateFromTemplateRequest,
  createServiceRequestSchema,
  TEMPLATE_GONE,
  TEMPLATE_NEEDS_DOMAIN,
} from "@nearzero/shared";
import { startServiceDeploy } from "../deploys/routes.ts";
import { checkNewHostname, createHostname, givesAutomaticHostname } from "../domains/hostnames.ts";
import type { WorkspaceActor } from "../http/actor.ts";
import { generatePassword } from "../services/generate.ts";
import { choosePlacement, serverIdOut } from "../services/placement.ts";
import {
  type CreateServiceOptions,
  type CreateServiceResult,
  createService,
} from "../services/records.ts";
import type { ControlServices } from "../services.ts";
import { findTemplate, type SecretForm, type Template, templateView } from "./catalog.ts";

/**
 * A service from a template (spec 56.5): checked first, so a refusal leaves nothing behind, then
 * created as an ordinary Compose service with passwords and keys of its own, and deployed.
 */

const ADD_A_DOMAIN =
  "The app needs its address to start, and this server has no automatic hostname. Add a domain under Domains, then deploy.";

/** A fresh value: long enough for any app here, and safe inside a connection string. */
function secretValue(form: SecretForm): string {
  if (form === "hex-32") return randomBytes(16).toString("hex");
  if (form === "hex-64") return randomBytes(32).toString("hex");
  return generatePassword();
}

/** The template's variables with new values, never the same twice. */
export function templateVariables(template: Template): { name: string; value: string }[] {
  return Object.entries(template.secrets).map(([name, form]) => ({
    name,
    value: secretValue(form),
  }));
}

export interface CreatedFromTemplate extends CreateServiceResult {
  /** The deploy that was started; null when it waits for someone, with a note saying why. */
  deployment: { id: string } | null;
}

export async function createFromTemplate(
  services: ControlServices,
  actor: WorkspaceActor,
  environmentId: string,
  input: CreateFromTemplateRequest,
  options: Pick<CreateServiceOptions, "skipCopy"> & {
    /** The Agent only creates: deploying is its own tool, under its own policy. */
    deploy: boolean;
  },
): Promise<CreatedFromTemplate> {
  await actor.access.require("service.create", { kind: "environment", id: environmentId });
  const template = findTemplate(input.templateId);
  if (!template) {
    throw new AppError("invalid_request", TEMPLATE_GONE, { fields: { templateId: TEMPLATE_GONE } });
  }
  const serverId = serverIdOut(await choosePlacement(services.db, actor, input.serverId));
  const { needsAddress } = templateView(template);
  if (input.hostname) actor.access.checkRole("service.hostnames");
  const hostname = input.hostname
    ? await checkNewHostname(services, actor, input.hostname, serverId)
    : null;
  const homeless =
    needsAddress &&
    !hostname &&
    !(await givesAutomaticHostname(services, {
      workspaceId: actor.workspace.id,
      environmentId,
      serverId,
    }));
  if (homeless && options.deploy) {
    throw new AppError("invalid_request", TEMPLATE_NEEDS_DOMAIN, {
      fields: { hostname: TEMPLATE_NEEDS_DOMAIN },
    });
  }

  const created = await createService(
    services,
    actor,
    environmentId,
    createServiceRequestSchema.parse({
      kind: "compose",
      name: input.name,
      serverId: input.serverId,
      description: template.firstVisit,
      settings: { composeFile: template.file },
      variables: templateVariables(template),
    }),
    {
      ...(options.skipCopy ? { skipCopy: options.skipCopy } : {}),
      copyVariables: () => templateVariables(template),
      template: template.name,
    },
  );
  const notes = [...created.notes];
  if (homeless) notes.push(ADD_A_DOMAIN);
  let ready = true;
  if (hostname) {
    try {
      await createHostname(services, actor, {
        hostname,
        connect: { serviceId: created.service.id, path: "/" },
      });
    } catch (error) {
      // Taken or changed in between: the service stays.
      if (!(error instanceof AppError)) throw error;
      notes.push(`${hostname} wasn't added: ${error.message}`);
      ready = !needsAddress;
      if (!ready) notes.push(ADD_A_DOMAIN);
    }
  }
  const deployment =
    options.deploy && ready ? await deployIt(services, actor, created.service.id, notes) : null;
  return { ...created, notes, deployment };
}

/** Starts its first deploy; one that can't start leaves the service, and a note says why. */
async function deployIt(
  services: ControlServices,
  actor: WorkspaceActor,
  serviceId: string,
  notes: string[],
): Promise<{ id: string } | null> {
  try {
    const started = await startServiceDeploy(services, actor, serviceId, { cleanCache: false });
    return { id: started.deployment.id };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    notes.push(`It isn't deployed yet: ${error.message}`);
    return null;
  }
}
