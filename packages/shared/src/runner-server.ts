import { z } from "zod";
import { SECURITY_MODES, SERVER_RESTART_SCRIPTS } from "./server-access.ts";

/**
 * Nearzero's own work on the server itself, as named steps whose scripts are part of the runner.
 * A server that only lets Nearzero manage apps refuses scripts sent to it, and runs these.
 */
export const serverCommandSchemas = {
  /** Streams its output and answers like `task.run`. */
  "server.security-updates": z.object({
    mode: z.enum(SECURITY_MODES),
    /** Package lists older than this are refreshed first. */
    listsMaxAgeSeconds: z
      .number()
      .int()
      .min(0)
      .max(30 * 86_400),
    timeoutSeconds: z.number().int().min(1).max(3_600),
  }),
  /** Streams its output and answers like `task.run`. */
  "server.restart": z.object({
    step: z.enum(SERVER_RESTART_SCRIPTS),
    timeoutSeconds: z.number().int().min(1).max(3_600),
  }),
} as const;
export type ServerCommandKind = keyof typeof serverCommandSchemas;
export const SERVER_STREAMING_COMMANDS = ["server.security-updates", "server.restart"] as const;
