import { DEFAULT_GITEA_URL, DEFAULT_GITLAB_URL, GIT_PROVIDER_LABELS } from "@nearzero/shared";
import { sql } from "kysely";
import type { WorkspaceAccess } from "../access/grants.ts";
import { clientFor } from "../git-providers/clients.ts";
import { readyProviders } from "../git-providers/lookup.ts";
import {
  loadProviderRow,
  type OAuthSettings,
  type ProviderRow,
  settingsOf,
} from "../git-providers/records.ts";
import { providerSourceOf } from "../git-providers/sources.ts";
import { readSource } from "../service-runtime/app-settings.ts";
import type { ServiceRow } from "../services/records.ts";
import type { ControlServices } from "../services.ts";

/**
 * Where a service's code comes from once its project is in the other workspace (spec 55.4). A
 * connected account or an SSH key never follows an app: the new workspace's own account that
 * reads the same repository is used, or its own copy of the same key.
 */
export interface CodeAfterMove {
  serviceId: string;
  kind: "provider" | "key";
  /** The repository, for whoever reads the plan. */
  repository: string;
  /** The account or key it uses there; null when the new workspace has none that fits. */
  id: string | null;
  name: string | null;
  /** What it is called: "GitHub account", "SSH key". */
  label: string;
}

/** The address a self-hosted provider lives at, so two of a kind are only the same at one host. */
function hostOf(row: ProviderRow): string {
  if (row.kind === "github" || row.kind === "bitbucket") return row.kind;
  const fallback = row.kind === "gitlab" ? DEFAULT_GITLAB_URL : DEFAULT_GITEA_URL;
  const url = settingsOf<OAuthSettings>(row).url || fallback;
  return url.replace(/\/+$/, "").toLowerCase();
}

export async function codeAfterMove(
  services: ControlServices,
  from: string,
  to: { id: string; access: WorkspaceAccess },
  rows: readonly Pick<ServiceRow, "id" | "kind" | "settings">[],
  /** SSH keys that go along with their servers: they serve the apps as before. */
  keysMoving: ReadonlySet<string>,
): Promise<Map<string, CodeAfterMove>> {
  const out = new Map<string, CodeAfterMove>();
  let accounts: ProviderRow[] | null = null;
  const found = new Map<string, ProviderRow | null>();
  for (const row of rows) {
    if (row.kind !== "application" && row.kind !== "compose") continue;
    const source = providerSourceOf(row.settings);
    if (source) {
      const old = source.providerId
        ? await loadProviderRow(services.db, from, source.providerId)
        : null;
      const key = `${source.provider}\n${old ? hostOf(old) : ""}\n${source.repository}`;
      if (!found.has(key)) {
        accounts ??= await readyProviders(services, to.id, to.access);
        let match: ProviderRow | null = null;
        for (const account of accounts) {
          if (account.kind !== source.provider) continue;
          if (old && hostOf(account) !== hostOf(old)) continue;
          try {
            const seen = await clientFor(services, account).getRepository(source.repository);
            if (source.repositoryId && seen.id && String(seen.id) !== source.repositoryId) continue;
            match = account;
            break;
          } catch {
            // Not this one: it can't see the repository, or its host didn't answer.
          }
        }
        found.set(key, match);
      }
      const match = found.get(key) ?? null;
      out.set(row.id, {
        serviceId: row.id,
        kind: "provider",
        repository: source.repository,
        id: match?.id ?? null,
        name: match?.name ?? null,
        label: `${GIT_PROVIDER_LABELS[source.provider]} account`,
      });
      continue;
    }
    const git = readSource(row.settings?.source);
    if (git?.type !== "git" || !git.sshKeyId || keysMoving.has(git.sshKeyId)) continue;
    const same = await services.db
      .selectFrom("ssh_key as theirs")
      .innerJoin("ssh_key as ours", "ours.fingerprint", "theirs.fingerprint")
      .select(["theirs.id", "theirs.name"])
      .where("ours.id", "=", git.sshKeyId)
      .where("ours.workspace_id", "=", from)
      .where("theirs.workspace_id", "=", to.id)
      .orderBy(sql`theirs.created_at`)
      .limit(1)
      .executeTakeFirst();
    out.set(row.id, {
      serviceId: row.id,
      kind: "key",
      repository: git.url,
      id: same?.id ?? null,
      name: same?.name ?? null,
      label: "SSH key",
    });
  }
  return out;
}
