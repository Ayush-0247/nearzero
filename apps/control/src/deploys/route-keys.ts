import { createHash } from "node:crypto";

/** The route's file name on the server: stable for a service, hostname and path. */
export function routeKey(serviceId: string, host: string, path: string): string {
  const digest = createHash("sha256").update(`${host.toLowerCase()}${path}`).digest("hex");
  return `s-${serviceId}-${digest.slice(0, 8)}`;
}

export function routePrefix(serviceId: string): string {
  return `s-${serviceId}-`;
}
