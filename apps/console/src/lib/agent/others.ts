import type { SessionView } from "./types.ts";

/**
 * Other people's chats in the Agent's list (spec 60.7): the newest 50 come with the list, "Show
 * more" adds the ones before them, and every refresh brings the newest 50 again.
 */

/** When a chat last had a message, as the list is ordered by it. */
export const chatTime = (chat: Pick<SessionView, "lastMessageAt" | "createdAt">): string =>
  chat.lastMessageAt ?? chat.createdAt;

/** Whether `chat` comes after `other` in the list: newest first, the id settling the same moment. */
function isBelow(chat: SessionView, other: SessionView): boolean {
  const [a, b] = [Date.parse(chatTime(chat)), Date.parse(chatTime(other))];
  return a === b ? chat.id < other.id : a < b;
}

/**
 * The list after a refresh: the newest ones just read, then the ones shown before that follow
 * them, such as those "Show more" added or a newer chat pushed out of the first 50. When so many
 * came in between that the two don't meet, the older ones go, and "Show more" brings them back.
 */
export function refreshedChats(
  shown: { shared: SessionView[]; moreShared: boolean },
  read: { shared: SessionView[]; moreShared: boolean },
): { shared: SessionView[]; moreShared: boolean } {
  const [first] = shown.shared;
  const last = read.shared.at(-1);
  if (!read.moreShared || !first || !last || isBelow(first, last)) return read;
  const now = new Set(read.shared.map((chat) => chat.id));
  const older = shown.shared.filter((chat) => !now.has(chat.id) && isBelow(chat, last));
  return older.length === 0
    ? read
    : { shared: [...read.shared, ...older], moreShared: shown.moreShared };
}
