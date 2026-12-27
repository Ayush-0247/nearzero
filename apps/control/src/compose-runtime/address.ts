import { parseComposeFile, placeholderNames } from "./model.ts";

/**
 * The stack's public address as variables (spec 56.4). Many apps must be told where they are
 * reached, and only the deploy knows: it gives the hostname. So every stack gets NEARZERO_URL and
 * NEARZERO_HOST beside APP_NAME, worked out again at each deploy.
 */

export const STACK_ADDRESS_VARIABLES = ["NEARZERO_URL", "NEARZERO_HOST"] as const;

export interface StackAddress {
  /** "https://blog.example.com", without a slash at the end (with the path, when it has one). */
  url: string;
  /** "blog.example.com" */
  host: string;
}

interface AddressRoute {
  host: string;
  path: string;
  https: boolean;
  automatic?: boolean;
  composeService?: string;
}

export const NEEDS_ADDRESS =
  "The Compose file uses its public address (NEARZERO_URL or NEARZERO_HOST), and this service has no domain. Add one under Domains, then deploy.";

/** What Preview says instead: the next deploy may give it an automatic hostname. */
export const NEEDS_ADDRESS_NOTE =
  "The file uses its public address (NEARZERO_URL or NEARZERO_HOST), which the deploy fills in once this service has a domain.";

/** Whether the name is one of the address variables. */
export function isAddressVariable(name: string): boolean {
  return (STACK_ADDRESS_VARIABLES as readonly string[]).includes(name);
}

/**
 * The address of the web service: a domain a person added before an automatic one, one for the
 * whole hostname before one for a path, and the oldest of those (the routes come oldest first).
 * A stack whose web service has none takes another inner service's.
 */
export function stackAddress(
  routes: readonly AddressRoute[],
  web: string | null,
): StackAddress | null {
  const rank = (route: AddressRoute) =>
    ((route.composeService ?? web) === web ? 0 : 4) +
    (route.automatic ? 2 : 0) +
    ((route.path || "/") === "/" ? 0 : 1);
  let best: AddressRoute | null = null;
  for (const route of routes) if (!best || rank(route) < rank(best)) best = route;
  if (!best) return null;
  const path = (best.path || "/").replace(/\/+$/, "");
  return { url: `${best.https ? "https" : "http"}://${best.host}${path}`, host: best.host };
}

/** The variables of an address, for the stack's env file. */
export function addressVariables(address: StackAddress | null): { name: string; value: string }[] {
  if (!address) return [];
  return [
    { name: "NEARZERO_URL", value: address.url },
    { name: "NEARZERO_HOST", value: address.host },
  ];
}

/** The address variables a Compose file uses; none when the file can't be read. */
export function composeAddressNames(file: string): string[] {
  const parsed = parseComposeFile(file);
  return parsed.ok ? placeholderNames(parsed.model).filter(isAddressVariable) : [];
}
