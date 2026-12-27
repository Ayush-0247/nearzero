/**
 * What Nearzero itself is doing to a service's containers (spec 5.2). Its server reports them a
 * second or so after they change, so right after a Start, a Stop or a deploy the last report still
 * shows how it was: without this, a service that was just started said Down for a moment.
 */

/** How long after Nearzero started or stopped a service its server's next report may take. */
const SETTLE_MS = 10_000;

/** The services Nearzero is starting or stopping right now, and those it did a moment ago. */
const handled = new Map<string, { going: number; at: number }>();

/** Nearzero just changed what runs of a service: a report from before that says nothing of it. */
export function justChanged(serviceId: string): void {
  const now = Date.now();
  for (const [id, item] of handled) {
    if (item.going === 0 && now - item.at > SETTLE_MS) handled.delete(id);
  }
  handled.set(serviceId, { going: handled.get(serviceId)?.going ?? 0, at: now });
}

/**
 * "going" while somebody starts or stops it, "settling" until its server has reported since, null
 * otherwise. `reportedAt`: when the server's last report arrived.
 */
export function handledNow(serviceId: string, reportedAt: number): "going" | "settling" | null {
  const item = handled.get(serviceId);
  if (!item) return null;
  if (item.going > 0) return "going";
  return reportedAt <= item.at && Date.now() - item.at < SETTLE_MS ? "settling" : null;
}

/** Starts or stops a service. Its containers coming and going meanwhile are no news. */
export async function whileHandled<T>(serviceId: string, run: () => Promise<T>): Promise<T> {
  const count = (by: number) => {
    justChanged(serviceId);
    const item = handled.get(serviceId);
    if (item) item.going += by;
  };
  count(1);
  try {
    return await run();
  } finally {
    count(-1);
  }
}
