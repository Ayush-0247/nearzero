import { z } from "zod";
import { serverIdField, serviceNameField } from "./projects.ts";
import { TEMPLATE_GONE } from "./template-rules.ts";

/** Creating a service from a template (spec 56.5). */

export * from "./template-rules.ts";

export const createFromTemplateRequestSchema = z.object({
  templateId: z
    .string({ error: TEMPLATE_GONE })
    .trim()
    .min(1, TEMPLATE_GONE)
    .max(64, TEMPLATE_GONE),
  name: serviceNameField,
  serverId: serverIdField,
  /** A domain of the person's own for the web service; empty for an automatic hostname. */
  hostname: z.string().trim().max(253, "That hostname is too long.").default(""),
});

export type CreateFromTemplateRequest = z.output<typeof createFromTemplateRequestSchema>;
