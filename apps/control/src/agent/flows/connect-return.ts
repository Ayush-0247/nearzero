import { usableProviders } from "../../git-providers/area.ts";
import type { WorkspaceActor } from "../../http/actor.ts";
import type { ControlServices } from "../../services.ts";
import { GUIDED_CAPABILITY, type GuidedState } from "../flows.ts";
import { answerForm } from "../messages.ts";
import type { WaitState } from "../turns.ts";

/**
 * Coming back from a Connect button (spec 19.7 step 1): the Git import waits on its Connect
 * form (or the model's Git action on its access card), and when its author opens the chat again
 * within 30 minutes with a Git account they can now use, it carries on by itself, as if they had
 * answered the form. The open chat asks too while its Connect buttons show (`watching`), so an
 * account connected in another window counts as well (62.2). True when it carried on.
 */
export async function resumeAfterConnect(
  services: ControlServices,
  actor: WorkspaceActor,
  sessionId: string,
  watching = false,
): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(sessionId)) return false;
  const turn = await services.db
    .selectFrom("agent_turn as t")
    .innerJoin("agent_session as s", "s.id", "t.session_id")
    .select(["t.id", "t.wait", "s.author_id"])
    .where("t.session_id", "=", sessionId)
    .where("t.workspace_id", "=", actor.workspace.id)
    .where("t.state", "=", "waiting")
    .executeTakeFirst();
  if (!turn || turn.author_id !== actor.personId) return false;
  const wait = turn.wait as WaitState | null;
  if (wait?.kind !== "form") return false;
  // The guided import's Connect form, or the model's Git action's access card (31d R4-01).
  const until =
    wait.capability === GUIDED_CAPABILITY
      ? (wait.context as GuidedState).connectUntil
      : typeof wait.context.connectUntil === "string"
        ? wait.context.connectUntil
        : null;
  if (!until || Date.parse(until) < Date.now()) return false;
  // The accounts there were when Connect was shown: only a new one is worth going on for.
  const known =
    wait.capability === GUIDED_CAPABILITY
      ? (wait.context as GuidedState).current?.state.known
      : undefined;
  if (watching && !Array.isArray(known)) return false;
  const before = new Set(Array.isArray(known) ? (known as string[]) : []);
  const added = (await usableProviders(services, actor)).filter(
    (provider) => provider.ready && !before.has(provider.id),
  );
  if (added.length === 0) return false;
  const [account] = added;
  await answerForm(services, actor, turn.id, wait.formId, {
    outcome: "connected",
    label:
      Array.isArray(known) && added.length === 1 && account
        ? `Connected ${account.name}`
        : "Connected a Git account",
  });
  return true;
}
