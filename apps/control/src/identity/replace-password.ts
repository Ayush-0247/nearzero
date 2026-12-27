import { sql } from "kysely";
import type { Db } from "../db/database.ts";
import { endOtherSessions } from "./sessions.ts";

/**
 * Gives an account a password that someone else chose: an administrator in Members & access
 * (spec 60.3), or root with `sudo nearzero reset-password`. Every session ends, a sign-in that
 * was half done with the old password stops, and the failed tries are forgotten, so someone who
 * locked themselves out can sign in at once. Two-factor sign-in stays as it is. Returns how many
 * sessions ended.
 */
export async function replacePassword(
  db: Db,
  person: { id: string; email: string },
  passwordHash: string,
): Promise<number> {
  await db
    .updateTable("person")
    .set({
      password_hash: passwordHash,
      password_changed_at: sql<Date>`now()`,
      updated_at: new Date(),
    })
    .where("id", "=", person.id)
    .execute();
  await db.deleteFrom("sign_in_challenge").where("person_id", "=", person.id).execute();
  await db
    .deleteFrom("attempt_record")
    .where((eb) =>
      eb.or([
        eb.and([
          eb("bucket", "=", "sign-in"),
          eb(sql<boolean>`starts_with(subject, ${`${person.email}|`})`, "=", true),
        ]),
        eb.and([eb("bucket", "=", "sign-in-email"), eb("subject", "=", person.email)]),
        eb.and([eb("bucket", "=", "password-check"), eb("subject", "=", person.id)]),
      ]),
    )
    .execute();
  return endOtherSessions(db, person.id, null);
}
