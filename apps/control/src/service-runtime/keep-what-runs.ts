import { runningOptionKeys } from "../compose-runtime/routes.ts";
import { SERVICE_COLUMNS, type ServiceRow } from "../services/records.ts";
import type { ControlServices } from "../services.ts";
import { appMountFindings, savedAppDefinition } from "./host-mounts.ts";

/**
 * The first start after the update that asks for approvals on every server (spec 65.3): what was
 * deployed on other servers before counts as approved, so no push deploy stops because of the
 * update. It runs once, before any deploy does. A service it can't read asks for an approval
 * with its next deploy.
 */
export async function keepWhatRuns(services: ControlServices): Promise<number> {
  const { db, log } = services;
  let kept = 0;
  try {
    const install = await db
      .selectFrom("install_state")
      .select("server_options_kept_at")
      .executeTakeFirst();
    if (!install || install.server_options_kept_at !== null) return 0;
    const rows: ServiceRow[] = await db
      .selectFrom("service as s")
      .select(SERVICE_COLUMNS)
      .where("s.server_id", "is not", null)
      .where("s.kind", "in", ["application", "compose"])
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("deployment as d")
            .select("d.id")
            .whereRef("d.service_id", "=", "s.id")
            .where("d.status", "not in", ["queued", "building", "failed", "cancelled"]),
        ),
      )
      .execute();
    for (const row of rows) {
      try {
        if (await keep(services, row)) kept += 1;
      } catch (error) {
        log.warn("couldn't keep a service's approval; its next deploy asks for one", {
          serviceId: row.id,
          error,
        });
      }
    }
    await db.updateTable("install_state").set({ server_options_kept_at: new Date() }).execute();
    if (kept > 0) log.info("kept the approvals of what already runs", { services: kept });
  } catch (error) {
    log.warn("couldn't keep the approvals of what already runs; the next start tries again", {
      error,
    });
  }
  return kept;
}

async function keep(services: ControlServices, row: ServiceRow): Promise<boolean> {
  const { db } = services;
  const table = row.kind === "compose" ? "compose_stack" : "host_approval";
  const keys =
    row.kind === "compose"
      ? await runningOptionKeys(services, row)
      : appMountFindings(
          await savedAppDefinition(db, services.secrets, row.id, row.settings),
          false,
        ).map((finding) => finding.key);
  if (keys.length === 0) return false;
  const before = await db
    .selectFrom(table)
    .select("approved_keys")
    .where("service_id", "=", row.id)
    .executeTakeFirst();
  const all = [...new Set([...(before?.approved_keys ?? []), ...keys])].sort();
  await db
    .insertInto(table)
    .values({ service_id: row.id, approved_keys: all, approved_by: null, approved_at: new Date() })
    .onConflict((conflict) =>
      conflict.column("service_id").doUpdateSet({ approved_keys: all, approved_at: new Date() }),
    )
    .execute();
  return true;
}
