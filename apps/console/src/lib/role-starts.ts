import { EVERYDAY_RIGHT_KEYS, type RolePermission } from "./vocabulary.ts";

/** What a new role can start from (spec 60.5): the ticks it sets, all of them changeable. */
export interface RoleStart {
  id: "member" | "deploys" | "read-only";
  label: string;
  permissions: readonly RolePermission[];
}

export const ROLE_STARTS: readonly RoleStart[] = [
  { id: "member", label: "Like a member", permissions: EVERYDAY_RIGHT_KEYS },
  { id: "deploys", label: "Deploys only", permissions: ["services.deploy"] },
  { id: "read-only", label: "Read only", permissions: [] },
];

/** The starting point whose ticks these are, or null once they were changed. */
export function roleStart(permissions: readonly string[]): RoleStart["id"] | null {
  const set = new Set(permissions);
  const start = ROLE_STARTS.find(
    (one) => one.permissions.length === set.size && one.permissions.every((key) => set.has(key)),
  );
  return start?.id ?? null;
}
