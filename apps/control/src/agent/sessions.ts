import {
  ACCESS_MESSAGES,
  AGENT_LIMITS,
  AGENT_MESSAGES,
  type AgentPlace,
  AppError,
} from "@nearzero/shared";
import { sql } from "kysely";
import { isWorkspaceAdmin } from "../access/evaluate.ts";
import { type Redactor, redactDeep, redacts } from "../access/redact.ts";
import { recordAudit } from "../audit/audit.ts";
import { auditActor, type WorkspaceActor } from "../http/actor.ts";
import { displayName } from "../identity/names.ts";
import type { ControlServices } from "../services.ts";
import { eventId, readEvents, type ShownEvent, type StoredEvent } from "./events.ts";
import {
  FILE_COLUMNS,
  type FileRow,
  type FileView,
  fileView,
  lockedFileView,
  opensFor,
} from "./files.ts";
import { linkRedactor } from "./links.ts";
import type { ModelInputs } from "./provider/provider.ts";
import "./tables.ts";

/**
 * Agent sessions (spec 19.5, 25 D4, 60.7): read by their author and the workspace's owners, and
 * by everyone in the workspace once shared; only their author writes in them. Listed by position
 * (new on top, moves swap positions), renamed by their author, deleted with their messages and
 * files. Viewers of someone else's session see only the steps they may see (G6).
 */

export type SessionOutcome = "finished" | "failed" | "stopped" | "permission";

export interface SessionView {
  id: string;
  title: string | null;
  titleSource: "provisional" | "generated" | "person" | null;
  shared: boolean;
  mine: boolean;
  author: { id: string; name: string };
  position: number;
  state: "idle" | "working" | "waiting";
  /**
   * How its last answer ended (62.6): done, failed, stopped by the person, or waiting for a
   * permission. Null while one runs, and before the first.
   */
  outcome: SessionOutcome | null;
  /** The last thing the Agent has for its author: an answer that ended, or a question (62.6). */
  news: string | null;
  /** Its author hasn't seen that yet; false in other people's chats. */
  unread: boolean;
  liveTurnId: string | null;
  lastMessageAt: string | null;
  createdAt: string;
  /**
   * In a session's own view, for someone else's shared chat that touched things the viewer
   * wasn't given: the sentence its top shows (32.23a). Null otherwise; lists leave it out.
   */
  hiddenNotice?: string | null;
}

interface SessionRow {
  id: string;
  workspace_id: string;
  author_id: string;
  title: string | null;
  title_source: SessionView["titleSource"];
  shared: boolean;
  position: number;
  last_message_at: Date | null;
  read_news: string | null;
  created_at: Date;
  first_name: string | null;
  last_name: string | null;
  email: string;
}

const isId = (value: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);

export const SESSION_NOT_FOUND = "This session doesn't exist, or you can't open it.";

/** Owners read every chat of their workspace, shared or not (60.7). */
export function readsEveryChat(actor: Pick<WorkspaceActor, "role">): boolean {
  return actor.role === "owner";
}

/** Whether someone may read a chat: their own, a shared one, or any as an owner. */
export function mayReadChat(
  actor: Pick<WorkspaceActor, "role" | "personId">,
  chat: { author_id: string; shared: boolean },
): boolean {
  return chat.author_id === actor.personId || chat.shared || readsEveryChat(actor);
}

function sessionQuery(services: ControlServices) {
  return services.db
    .selectFrom("agent_session as s")
    .innerJoin("person as p", "p.id", "s.author_id")
    .select([
      "s.id",
      "s.workspace_id",
      "s.author_id",
      "s.title",
      "s.title_source",
      "s.shared",
      "s.position",
      "s.last_message_at",
      "s.read_news",
      "s.created_at",
      "p.first_name",
      "p.last_name",
      "p.email",
    ]);
}

interface LastTurn {
  id: string;
  /** The answer that ended (the turn's id) or the question that waits ("turn/form"), or null. */
  news: string | null;
  open: "working" | "waiting" | null;
  outcome: SessionOutcome | null;
}

/** Each chat's last turn: the one that runs or waits, else how the last one ended. */
async function lastTurns(services: ControlServices, ids: string[]): Promise<Map<string, LastTurn>> {
  if (ids.length === 0) return new Map();
  const rows = await services.db
    // The last turns first, so only their events are looked through.
    .with("last", (db) =>
      db
        .selectFrom("agent_turn as t")
        .distinctOn("t.session_id")
        .select([
          "t.id",
          "t.session_id",
          "t.state",
          sql<string>`coalesce(t.wait ->> 'formId', 'wait')`.as("form"),
        ])
        .where("t.session_id", "in", ids)
        .orderBy("t.session_id")
        .orderBy(sql`t.state in ('working', 'waiting')`, "desc")
        .orderBy("t.created_at", "desc"),
    )
    .selectFrom("last")
    .select((eb) => [
      "last.id",
      "last.session_id",
      "last.state",
      "last.form",
      eb
        .exists(
          eb
            .selectFrom("agent_event as e")
            .select("e.seq")
            .whereRef("e.turn_id", "=", "last.id")
            .where("e.type", "=", "permission.needed"),
        )
        .as("permission"),
    ])
    .execute();
  return new Map(
    rows.map((row) => {
      const open = row.state === "working" || row.state === "waiting" ? row.state : null;
      const outcome = open ? null : row.permission ? "permission" : (row.state as SessionOutcome);
      const news =
        open === "working" ? null : open === "waiting" ? `${row.id}/${row.form}` : row.id;
      return [row.session_id, { id: row.id, news, open, outcome }];
    }),
  );
}

/**
 * What someone else's shared chat shows a viewer passes through the viewer's own redaction
 * (32.23a): the names of everything they weren't given, of every kind, in any letter case. Null
 * for the author's own chats, which show as they were written for them.
 */
export async function viewerRedactor(
  viewer: WorkspaceActor,
  authorId: string,
): Promise<Redactor | null> {
  return authorId === viewer.personId ? null : othersRedactor(viewer);
}

async function othersRedactor(viewer: WorkspaceActor): Promise<Redactor | null> {
  const { redact, ids } = await viewer.access.unseen();
  // A link to something not given is words only, redacted like any other (32.23a).
  return redacts(redact) ? linkRedactor(redact, ids) : null;
}

/** Fields of an event that hold ids and fixed words, never anything written about a thing. */
const KEPT_FIELDS =
  /^(id|ids|seq|type|kind|state|status|code|policy|capability|area|url|href)$|Ids?$/;

function redactEvent(data: Record<string, unknown>, redact: Redactor): Record<string, unknown> {
  return redactDeep(data, redact, (key) => KEPT_FIELDS.test(key));
}

function view(
  row: SessionRow,
  viewer: WorkspaceActor,
  last?: LastTurn,
  redact?: Redactor | null,
): SessionView {
  const mine = row.author_id === viewer.personId;
  return {
    id: row.id,
    title: row.title !== null && redact ? redact(row.title) : row.title,
    titleSource: row.title_source,
    shared: row.shared,
    mine,
    author: { id: row.author_id, name: displayName(row) },
    position: Number(row.position),
    state: last?.open ?? "idle",
    outcome: last?.outcome ?? null,
    news: last?.news ?? null,
    unread: mine && Boolean(last?.news) && last?.news !== row.read_news,
    liveTurnId: last?.open ? last.id : null,
    lastMessageAt: row.last_message_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
  };
}

export async function listSessions(services: ControlServices, actor: WorkspaceActor) {
  const mine = (await sessionQuery(services)
    .where("s.workspace_id", "=", actor.workspace.id)
    .where("s.author_id", "=", actor.personId)
    .orderBy("s.position", "desc")
    .limit(AGENT_LIMITS.sessionsListed)
    .execute()) as SessionRow[];
  const last = await lastTurns(
    services,
    mine.map((row) => row.id),
  );
  const others = await othersSessions(services, actor);
  return {
    sessions: mine.map((row) => view(row, actor, last.get(row.id))),
    shared: others.shared,
    moreShared: others.more,
    people: await chatAuthors(services, actor),
    /** An owner's list of other people's chats holds all of them, not only the shared ones. */
    everyChat: readsEveryChat(actor),
    limit: AGENT_LIMITS.sessionsListed,
  };
}

/** The chats of other people this person may read: the shared ones, or an owner's all (60.7). */
function othersChats(services: ControlServices, actor: WorkspaceActor) {
  const query = sessionQuery(services)
    .where("s.workspace_id", "=", actor.workspace.id)
    .where("s.author_id", "!=", actor.personId);
  return readsEveryChat(actor)
    ? query.where((eb) =>
        eb.or([eb("s.shared", "=", true), eb("s.last_message_at", "is not", null)]),
      )
    : query.where("s.shared", "=", true);
}

/** Whose chats the list can show besides one's own (61.1), by name. */
async function chatAuthors(
  services: ControlServices,
  actor: WorkspaceActor,
): Promise<{ id: string; name: string }[]> {
  const rows = await othersChats(services, actor)
    .clearSelect()
    .select(["s.author_id", "p.first_name", "p.last_name", "p.email"])
    .distinct()
    .execute();
  return rows
    .map((row) => ({ id: row.author_id, name: displayName(row) }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/**
 * Other people's chats this person may read, newest message first, or only one person's
 * (`author`). `after` is the time and id of the last chat already shown: the next ones follow it,
 * also when that chat is gone by now.
 */
export async function othersSessions(
  services: ControlServices,
  actor: WorkspaceActor,
  options: { after?: { at: string; id: string }; author?: string } = {},
): Promise<{ shared: SessionView[]; more: boolean }> {
  const { after, author } = options;
  const at = after === undefined ? null : new Date(after.at);
  if (
    (after !== undefined && (!isId(after.id) || at === null || Number.isNaN(at.getTime()))) ||
    (author !== undefined && !isId(author))
  ) {
    return { shared: [], more: false };
  }
  // To the millisecond, as the answers say it.
  const newest = sql`date_trunc('milliseconds', coalesce(s.last_message_at, s.created_at))`;
  let query = othersChats(services, actor);
  if (author !== undefined) query = query.where("s.author_id", "=", author);
  if (after !== undefined) {
    query = query.where(
      sql<boolean>`(${newest}, s.id) < (${at?.toISOString()}::timestamptz, ${after.id}::uuid)`,
    );
  }
  const rows = (await query
    .orderBy(sql`${newest} desc`)
    .orderBy("s.id", "desc")
    .limit(AGENT_LIMITS.sessionsListed + 1)
    .execute()) as SessionRow[];
  const shown = rows.slice(0, AGENT_LIMITS.sessionsListed);
  const last = await lastTurns(
    services,
    shown.map((row) => row.id),
  );
  // Someone else's title was written from their message: it follows the viewer too (32.23a).
  const redact = shown.length > 0 ? await othersRedactor(actor) : null;
  return {
    shared: shown.map((row) => view(row, actor, last.get(row.id), redact)),
    more: rows.length > shown.length,
  };
}

/** A session the person may read: theirs, one shared with the workspace, or any as an owner. */
export async function visibleSession(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
  options: { own?: boolean } = {},
): Promise<SessionRow> {
  if (!isId(id)) throw new AppError("not_found", SESSION_NOT_FOUND);
  const row = (await sessionQuery(services)
    .where("s.workspace_id", "=", actor.workspace.id)
    .where("s.id", "=", id)
    .executeTakeFirst()) as SessionRow | undefined;
  if (!row || !mayReadChat(actor, row)) throw new AppError("not_found", SESSION_NOT_FOUND);
  if (options.own && row.author_id !== actor.personId) {
    throw new AppError("forbidden", "Only the person who started this session can do that.");
  }
  return row;
}

export async function sessionViewOf(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
): Promise<SessionView> {
  const row = await visibleSession(services, actor, id);
  const last = await lastTurns(services, [id]);
  return view(row, actor, last.get(id), await viewerRedactor(actor, row.author_id));
}

export async function createSession(
  services: ControlServices,
  actor: WorkspaceActor,
): Promise<SessionView> {
  await actor.access.require("agent.use");
  const row = await services.db
    .insertInto("agent_session")
    .values({ workspace_id: actor.workspace.id, author_id: actor.personId })
    .returning("id")
    .executeTakeFirstOrThrow();
  return sessionViewOf(services, actor, row.id);
}

/**
 * The author has what the Agent last had for them on the screen (62.6): the chat's dot goes, on
 * every device of theirs. The page says what it showed, so an answer that ends right after it is
 * still new.
 */
export async function readSession(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
  news: string,
): Promise<SessionView> {
  await visibleSession(services, actor, id, { own: true });
  const last = (await lastTurns(services, [id])).get(id);
  if (last?.news === news) {
    await services.db
      .updateTable("agent_session")
      .set({ read_news: news })
      .where("id", "=", id)
      .execute();
  }
  return sessionViewOf(services, actor, id);
}

export async function renameSession(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
  title: string,
): Promise<SessionView> {
  await visibleSession(services, actor, id, { own: true });
  await services.db
    .updateTable("agent_session")
    .set({ title, title_source: "person", updated_at: new Date() })
    .where("id", "=", id)
    .execute();
  return sessionViewOf(services, actor, id);
}

export async function shareSession(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
  shared: boolean,
): Promise<{ session: SessionView; message: string }> {
  const row = await visibleSession(services, actor, id, { own: true });
  if (row.shared !== shared) {
    await services.db
      .updateTable("agent_session")
      .set({ shared, updated_at: new Date() })
      .where("id", "=", id)
      .execute();
    await recordAudit(services.db, services.log, auditActor(actor), {
      action: shared ? "agent-session.shared" : "agent-session.unshared",
      workspaceId: actor.workspace.id,
      target: { kind: "agent_session", id },
    });
  }
  return {
    session: await sessionViewOf(services, actor, id),
    message: shared ? AGENT_MESSAGES.shared : await notSharedMessage(services, actor),
  };
}

/** Who can still read a chat that isn't shared: its author, and the workspace's owners (60.7). */
async function notSharedMessage(services: ControlServices, actor: WorkspaceActor): Promise<string> {
  const owner = await services.db
    .selectFrom("membership")
    .select("person_id")
    .where("workspace_id", "=", actor.workspace.id)
    .where("role", "=", "owner")
    .where("person_id", "!=", actor.personId)
    .limit(1)
    .executeTakeFirst();
  return owner ? AGENT_MESSAGES.unsharedOwners : AGENT_MESSAGES.unshared;
}

/** Moves swap the positions sessions already hold; a changed list is refused (spec 19.5). */
export async function reorderSessions(
  services: ControlServices,
  actor: WorkspaceActor,
  input: { seen: { id: string; position: number }[]; order: string[] },
) {
  const seenIds = input.seen.map((item) => item.id);
  const same =
    new Set(seenIds).size === seenIds.length &&
    seenIds.length === input.order.length &&
    input.order.every((id) => seenIds.includes(id));
  if (!same) {
    throw new AppError("invalid_request", "Send the same sessions in `order` as in `seen`.");
  }
  await services.db.transaction().execute(async (trx) => {
    const rows = await trx
      .selectFrom("agent_session")
      .select(["id", "position"])
      .where("workspace_id", "=", actor.workspace.id)
      .where("author_id", "=", actor.personId)
      .where("id", "in", seenIds)
      .forUpdate()
      .execute();
    const current = new Map(rows.map((row) => [row.id, Number(row.position)]));
    const changed = input.seen.some((item) => current.get(item.id) !== item.position);
    if (rows.length !== seenIds.length || changed) {
      throw new AppError("conflict", AGENT_MESSAGES.sessionsChanged);
    }
    const positions = input.seen.map((item) => item.position).sort((a, b) => b - a);
    for (const [index, id] of input.order.entries()) {
      await trx
        .updateTable("agent_session")
        .set({ position: positions[index] as number })
        .where("id", "=", id)
        .execute();
    }
  });
  return listSessions(services, actor);
}

export async function deleteSession(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
): Promise<void> {
  if (!isId(id)) return;
  const row = await services.db
    .selectFrom("agent_session")
    .select(["id", "author_id", "shared"])
    .where("workspace_id", "=", actor.workspace.id)
    .where("id", "=", id)
    .executeTakeFirst();
  // Already gone counts as success (spec 19.5); someone else's private session looks gone too.
  if (!row || !mayReadChat(actor, row)) return;
  if (row.author_id !== actor.personId) {
    throw new AppError("forbidden", "Only the person who started this session can delete it.");
  }
  const working = await services.db
    .selectFrom("agent_turn")
    .select("id")
    .where("session_id", "=", id)
    .where("state", "=", "working")
    .executeTakeFirst();
  if (working) throw new AppError("conflict", AGENT_MESSAGES.stillWorking);
  await services.db.deleteFrom("agent_session").where("id", "=", id).execute();
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: "agent-session.deleted",
    workspaceId: actor.workspace.id,
    target: { kind: "agent_session", id },
  });
}

// ---- The conversation

export interface PersonMessage {
  id: string;
  text: string;
  quote: string | null;
  /** Projects and servers attached to it, as they were named then. */
  places: AgentPlace[];
  files: FileView[];
  author: { id: string; name: string } | null;
  createdAt: string;
}

export interface TurnView {
  id: string;
  state: "working" | "waiting" | "finished" | "stopped" | "failed";
  message: PersonMessage;
  events: { id: string; seq: number; type: string; data: Record<string, unknown> }[];
  answerText: string;
  footer: string | null;
  canRetry: boolean;
  canEdit: boolean;
  live: boolean;
  lastEventId: string;
  /**
   * When the current working stretch began (the turn's start, or the last form answer), while
   * it works; null otherwise. The status line's timer counts from it after a reload (19.4).
   */
  workingSince: string | null;
}

/**
 * What one viewer may see of an event: internal fields go, and in someone else's session the
 * viewer's own access decides (spec 19.5, 24 G6; B1-22). A step shows its target and result only
 * when it names what it touched and the viewer can see all of it; anything else (lists of SSH
 * keys, tasks, Git accounts or repositories, a task's script, repository contents, guided rows and
 * sub-steps) shows its label and state only. Forms and the choice made in them are the author's:
 * others see that the chat waited, not what was offered or picked. A guided flow's words name
 * what it touched (repositories, projects, servers), so others get one sentence in their place
 * (C1-15). Everything else another viewer reads passes through `redact`, the viewer's own
 * redaction (32.23a), except the words of text events: a name can be split across two of them,
 * so callers redact each run of text whole ({@link redactTextRuns}, {@link streamViewFor}).
 * `touched` is set when anything was hidden.
 */
export function eventViewFor(
  actor: WorkspaceActor,
  authorId: string,
  hiddenSteps: Set<string>,
  options: { redact?: Redactor | null; touched?: { hidden: boolean } } = {},
): (event: StoredEvent) => Record<string, unknown> {
  const foreign = authorId !== actor.personId;
  const { redact, touched } = options;
  const shown = foreign ? eventShownFor(actor, hiddenSteps, touched) : null;
  return (event) => {
    if (!shown) {
      const { refs: _refs, guided: _guided, first: _first, ...data } = event.data;
      return data;
    }
    const data = shown(event);
    if (!redact || event.type === "text") return data;
    const out = redactEvent(data, redact);
    if (touched && JSON.stringify(out) !== JSON.stringify(data)) touched.hidden = true;
    return out;
  };
}

/**
 * Redacts each run of text events whole, as one text, and puts it in the run's first event
 * (the others are left empty): the model's words are saved in pieces every few milliseconds, so a
 * name may be split across two of them (32.23a).
 */
export function redactTextRuns(
  items: { event: StoredEvent; data: Record<string, unknown> }[],
  redact: Redactor,
  touched?: { hidden: boolean },
): void {
  let start = -1;
  const close = (end: number) => {
    if (start < 0) return;
    const run = items.slice(start, end);
    const text = run.map((item) => String(item.data.delta ?? "")).join("");
    const out = redact(text);
    if (touched && out !== text) touched.hidden = true;
    for (const [index, item] of run.entries()) {
      item.data = { ...item.data, delta: index === 0 ? out : "" };
    }
    start = -1;
  };
  for (const [index, item] of items.entries()) {
    if (item.event.type !== "text") close(index);
    else if (start < 0) start = index;
  }
  close(items.length);
}

/**
 * The live stream of someone else's turn for a viewer with things to hide: each run of text is
 * held until it ends and then sent whole, redacted, just before the event that ends it (or by
 * `flush` when the turn ends on words), so a name split across two saved pieces is still found
 * (32.23a). Text events themselves go out empty, keeping their places. Without a redaction,
 * events go out as they are.
 */
export function streamViewFor(
  view: (event: StoredEvent) => Record<string, unknown>,
  redact: Redactor | null,
): ((event: StoredEvent) => ShownEvent[]) & { flush: () => ShownEvent[] } {
  if (!redact) {
    return Object.assign((event: StoredEvent) => [{ type: event.type, data: view(event) }], {
      flush: () => [],
    });
  }
  let held = "";
  const flush = (): ShownEvent[] => {
    const out: ShownEvent[] = held === "" ? [] : [{ type: "text", data: { delta: redact(held) } }];
    held = "";
    return out;
  };
  return Object.assign(
    (event: StoredEvent): ShownEvent[] => {
      const data = view(event);
      if (event.type === "text") {
        held += String(data.delta ?? "");
        return [{ type: event.type, data: { ...data, delta: "" } }];
      }
      return [...flush(), { type: event.type, data }];
    },
    { flush },
  );
}

/** {@link eventViewFor} for someone else's session, before the viewer's redaction. */
function eventShownFor(
  actor: WorkspaceActor,
  hiddenSteps: Set<string>,
  touched: { hidden: boolean } | undefined,
): (event: StoredEvent) => Record<string, unknown> {
  // One sentence stands for a run of guided words, however many replies it held.
  let inHiddenWords = false;
  return (event) => {
    const { refs, guided, first, ...data } = event.data as Record<string, unknown> & {
      refs?: unknown;
      guided?: unknown;
      first?: unknown;
    };
    if (event.type === "text") {
      if (guided !== true) {
        if (String(data.delta ?? "").trim() !== "") inHiddenWords = false;
        return data;
      }
      if (touched) touched.hidden = true;
      if (first !== true || inHiddenWords) return { ...data, delta: "" };
      inHiddenWords = true;
      const lead = /^\s*/.exec(String(data.delta ?? ""))?.[0] ?? "";
      return { ...data, delta: `${lead}${GUIDED_TEXT_HIDDEN}` };
    }
    if (event.type.startsWith("step.")) inHiddenWords = false;
    // Follow-up suggestions are the author's to click, and they name what the answer touched.
    if (event.type === "suggestions") return { ...data, items: [] };
    const stepId = String(data.stepId);
    if (event.type === "step.finished") {
      const list = Array.isArray(refs)
        ? (refs as { kind: string; id: string; projectId?: string; environmentId?: string }[])
        : [];
      const blocked =
        list.length === 0 ||
        list.some((ref) => !actor.access.can(`${ref.kind}.see` as never, ref as never));
      if (blocked) hiddenSteps.add(stepId);
      else hiddenSteps.delete(stepId);
    }
    if (
      (event.type === "step.started" || event.type === "step.finished") &&
      hiddenSteps.has(stepId)
    ) {
      return {
        ...data,
        target: "",
        result: null,
        records: undefined,
        reason: data.reason ? "You don't have access to what this step touched." : null,
      };
    }
    if (event.type === "form.requested") {
      const { form: _form, ...rest } = data;
      return rest;
    }
    if (event.type === "form.answered") return { ...data, label: "" };
    return data;
  };
}

/** What others read in place of a guided flow's reply in a shared chat (C1-15). */
export const GUIDED_TEXT_HIDDEN =
  "_This part of the answer is shown only to the person who asked: it may name things you don't have access to._";

/**
 * Steps a viewer may not see, read ahead so even their "started" rows are blanked: in someone
 * else's session every step is hidden until its finished row shows the viewer may see it.
 */
export function hiddenStepsFor(
  actor: WorkspaceActor,
  authorId: string,
  events: StoredEvent[],
): Set<string> {
  const hidden = new Set<string>();
  if (authorId === actor.personId) return hidden;
  for (const event of events) {
    if (event.type === "step.started")
      hidden.add(String((event.data as { stepId?: unknown }).stepId));
  }
  const viewOf = eventViewFor(actor, authorId, hidden);
  for (const event of events) if (event.type === "step.finished") viewOf(event);
  return hidden;
}

/** The newest turn a session shows, which alone may be retried or edited (spec 19.4). */
export async function lastTurnOf(
  services: ControlServices,
  sessionId: string,
): Promise<string | null> {
  const row = await services.db
    .selectFrom("agent_turn")
    .select("id")
    .where("session_id", "=", sessionId)
    .where("hidden", "=", false)
    .orderBy("created_at", "desc")
    .orderBy("id", "desc")
    .limit(1)
    .executeTakeFirst();
  return row?.id ?? null;
}

export async function sessionDetail(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
  before: string | null,
  inputs: ModelInputs | null,
): Promise<{ session: SessionView; turns: TurnView[]; more: boolean }> {
  const session = await visibleSession(services, actor, id);
  let query = services.db
    .selectFrom("agent_turn as t")
    .innerJoin("agent_message as m", "m.id", "t.message_id")
    .leftJoin("person as p", "p.id", "m.author_id")
    .select([
      "t.id",
      "t.state",
      "t.answer_text",
      "t.created_at",
      "t.closed_at",
      "t.work_started_at",
      "m.id as message_id",
      "m.text",
      "m.quote",
      "m.file_ids",
      "m.places",
      "m.created_at as message_at",
      "m.author_id",
      "p.first_name",
      "p.last_name",
      "p.email",
    ])
    .where("t.session_id", "=", id)
    .where("t.hidden", "=", false);
  if (before && isId(before)) {
    const pivot = await services.db
      .selectFrom("agent_turn")
      .select("created_at")
      .where("id", "=", before)
      .executeTakeFirst();
    if (pivot) query = query.where("t.created_at", "<", pivot.created_at);
  }
  const rows = await query
    .orderBy("t.created_at", "desc")
    .limit(AGENT_LIMITS.turnsPerPage + 1)
    .execute();
  const more = rows.length > AGENT_LIMITS.turnsPerPage;
  const page = rows.slice(0, AGENT_LIMITS.turnsPerPage).reverse();
  const fileIds = [...new Set(page.flatMap((row) => row.file_ids))];
  const files =
    fileIds.length === 0
      ? new Map<string, FileRow>()
      : new Map(
          (
            (await services.db
              .selectFrom("agent_file")
              .select(FILE_COLUMNS)
              .where("id", "in", fileIds)
              .execute()) as FileRow[]
          ).map((row) => [row.id, row]),
        );
  // Retry and Edit belong to the session's last turn only (spec 19.4), not to the newest turn of
  // an older page (B1-57).
  const lastTurnId = await lastTurnOf(services, id);
  // Someone else's chat reaches this viewer only through their own redaction (32.23a).
  const redact = await viewerRedactor(actor, session.author_id);
  const touched = { hidden: false };
  const words = (text: string): string => {
    if (!redact) return text;
    const out = redact(text);
    if (out !== text) touched.hidden = true;
    return out;
  };
  const turns: TurnView[] = [];
  for (const row of page) {
    const events = await readEvents(services.db, row.id);
    const hidden = hiddenStepsFor(actor, session.author_id, events);
    const viewOf = eventViewFor(actor, session.author_id, hidden, { redact, touched });
    const finished = events.findLast((event) => event.type === "turn.finished");
    const last = row.id === lastTurnId;
    const shown = events.map((event) => ({ event, data: viewOf(event) }));
    if (redact) redactTextRuns(shown, redact, touched);
    // Someone else's answer is what their events show them, guided words replaced (C1-15).
    const answerText =
      session.author_id === actor.personId
        ? row.answer_text
        : shown
            .filter((item) => item.event.type === "text")
            .map((item) => String(item.data.delta ?? ""))
            .join("");
    const state = row.state as TurnView["state"];
    const footer = finished ? String(finished.data.footer ?? "") : null;
    turns.push({
      id: row.id,
      state,
      message: {
        id: row.message_id,
        text: words(row.text),
        quote: row.quote === null ? null : words(row.quote),
        // Someone else's chat never names what this viewer wasn't given (32.23a).
        places: row.places.map((place) => {
          const name = words(place.name);
          return { kind: place.kind, id: name === place.name ? place.id : "", name };
        }),
        files: row.file_ids
          .map((fileId) => files.get(fileId))
          .filter((file): file is FileRow => !!file)
          .map((file) => {
            const shownFile = { ...fileView(file, inputs), name: words(file.name) };
            // Only a text file opens for another viewer, through their redaction (32.23a).
            return opensFor(actor, file) ? shownFile : lockedFileView(shownFile);
          }),
        author:
          row.author_id && row.email
            ? {
                id: row.author_id,
                name: displayName(
                  row as { first_name: string | null; last_name: string | null; email: string },
                ),
              }
            : null,
        createdAt: row.message_at.toISOString(),
      },
      events: shown.map(({ event, data }) => ({
        id: eventId(row.id, event.seq),
        seq: event.seq,
        type: event.type,
        data,
      })),
      answerText,
      footer: footer === null ? null : words(footer),
      canRetry: last && session.author_id === actor.personId && Boolean(finished?.data.canRetry),
      canEdit:
        last && session.author_id === actor.personId && state !== "working" && state !== "waiting",
      live: row.closed_at === null,
      lastEventId: eventId(row.id, events.at(-1)?.seq ?? 0),
      workingSince:
        state === "working" && row.work_started_at ? row.work_started_at.toISOString() : null,
    });
  }
  const last = await lastTurns(services, [id]);
  const hiddenNotice =
    session.author_id !== actor.personId &&
    !isWorkspaceAdmin(actor.role) &&
    (touched.hidden || (await stepsTouchedUngiven(services, actor, id)))
      ? ACCESS_MESSAGES.sharedChatHidden
      : null;
  return {
    session: { ...view(session, actor, last.get(id), redact), hiddenNotice },
    turns,
    more,
  };
}

/**
 * Whether any finished step of the session touched something the viewer wasn't given, or
 * touched things it doesn't name (such steps show others their label only): then the shared
 * chat says at its top that parts of it are hidden (32.23a). For members viewing someone else's
 * chat; owners and admins were given everything.
 */
async function stepsTouchedUngiven(
  services: ControlServices,
  actor: WorkspaceActor,
  sessionId: string,
): Promise<boolean> {
  const rows = await services.db
    .selectFrom("agent_event as e")
    .innerJoin("agent_turn as t", "t.id", "e.turn_id")
    .select(sql<unknown>`e.data -> 'refs'`.as("refs"))
    .where("t.session_id", "=", sessionId)
    .where("t.hidden", "=", false)
    .where("e.type", "=", "step.finished")
    .execute();
  return rows.some((row) => {
    const refs = Array.isArray(row.refs)
      ? (row.refs as { kind: string; id: string; projectId?: string; environmentId?: string }[])
      : [];
    return (
      refs.length === 0 ||
      refs.some((ref) => !actor.access.can(`${ref.kind}.see` as never, ref as never))
    );
  });
}
