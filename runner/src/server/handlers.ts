import type { ParsedCommandParams, ServerCommandKind, TaskRunAnswer } from "@nearzero/shared";
import { restartScripts, securityRunnerScript } from "@nearzero/shared/server-scripts";
import { noteRunning } from "../access/running.ts";
import { serviceIsLimited } from "../access/service.ts";
import { type CommandContext, CommandError } from "../commands.ts";
import { runScriptOnServer } from "../tasks/handlers.ts";

/**
 * Nearzero's own work on the server itself (spec 65.4): its security updates and its restart,
 * with the scripts this runner was built with. The control plane says which one to run and never
 * what is in it, so a server that only lets Nearzero manage apps can still run them.
 */

type Handler<K extends ServerCommandKind> = (
  params: ParsedCommandParams<K>,
  context: CommandContext,
) => Promise<unknown>;

function run(script: string, timeoutSeconds: number, context: CommandContext) {
  if (!context.stream) throw new CommandError("invalid", "This command needs a stream id.");
  return runScriptOnServer(
    {
      runId: crypto.randomUUID(),
      shell: "sh",
      script,
      timeoutMs: timeoutSeconds * 1000,
      user: null,
      outside: serviceIsLimited(),
    },
    context,
    context.stream,
  );
}

export const serverHandlers: { [K in ServerCommandKind]: Handler<K> } = {
  "server.security-updates": (params, context): Promise<TaskRunAnswer> =>
    run(
      securityRunnerScript(params.mode, params.listsMaxAgeSeconds),
      params.timeoutSeconds,
      context,
    ),
  "server.restart": async (params, context): Promise<TaskRunAnswer> => {
    // Not a reason to leave the server as it is: what this list is for is only started later.
    if (params.step === "restart") {
      await noteRunning(context.docker, context.workDirectory).catch(() => {});
    }
    return run(restartScripts[params.step], params.timeoutSeconds, context);
  },
};
