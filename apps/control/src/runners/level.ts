import { AppError, type ServerAccess, serverAccessRefusal } from "@nearzero/shared";
import type { Db } from "../db/database.ts";
import { HOST_TARGET } from "./hub.ts";

/**
 * What a server lets Nearzero do (spec 65.4), as its runner last said it. The runner is what holds
 * to it: it refuses the rest whatever arrives. These only say so before anything is sent. A
 * server that never said it has full access, as every server had before there was a choice.
 */
export async function levelOf(db: Db, target: string): Promise<ServerAccess> {
  const row = await db
    .selectFrom("runner")
    .select("access")
    .where("server_id", target === HOST_TARGET ? "is" : "=", target === HOST_TARGET ? null : target)
    .executeTakeFirst();
  return row?.access === "apps" ? "apps" : "full";
}

/** Why this server doesn't take part in `what` ("run commands on the server itself"), or null. */
export async function levelRefusal(db: Db, target: string, what: string): Promise<string | null> {
  return (await levelOf(db, target)) === "apps"
    ? serverAccessRefusal(what, target === HOST_TARGET)
    : null;
}

export async function requireFullAccess(db: Db, target: string, what: string): Promise<void> {
  const refusal = await levelRefusal(db, target, what);
  if (refusal) throw new AppError("conflict", refusal);
}

export const ON_THE_SERVER = "run commands on the server itself";
