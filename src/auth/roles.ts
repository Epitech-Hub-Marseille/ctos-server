import type { Role } from "@ctos/contract";
import type { RoleGroups } from "../config.js";

const ROLES_HIGHEST_FIRST: Role[] = ["admin", "operator", "viewer"];

/**
 * App role values an Entra registration can declare and assign. They are part of ctOS, so they need no
 * entry in the authorized groups, which only list directory groups.
 */
export const ENTRA_APP_ROLES: RoleGroups = { admin: ["ctos-admin"], operator: ["ctos-operator"], viewer: ["ctos-viewer"] };

/** Entra identifies groups by object id, for example "0f8fad5b-d9cb-469f-a165-70867728950e". */
export const ENTRA_GROUP_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function highestRole(...roles: Array<Role | null>): Role | null {
  return ROLES_HIGHEST_FIRST.find((role) => roles.includes(role)) ?? null;
}

/** Case-insensitive match on the full value or on the CN of a distinguished name. */
function matches(configured: string[], memberOf: string[]): boolean {
  const wanted = new Set(configured.map((entry) => entry.toLowerCase()));
  return memberOf.some((group) => wanted.has(group.toLowerCase()) || wanted.has(commonName(group).toLowerCase()));
}

/** "CN=ctos-admins,OU=Groups,DC=corp" gives "ctos-admins". Other values are returned unchanged. */
export function commonName(value: string): string {
  const match = /^cn=([^,]+)/i.exec(value);
  return match?.[1] ?? value;
}

/** Highest role the groups grant, or null when the user is in none of the configured groups. */
export function roleForGroups(groups: RoleGroups, memberOf: string[]): Role | null {
  if (matches(groups.admin, memberOf)) return "admin";
  if (matches(groups.operator, memberOf)) return "operator";
  if (matches(groups.viewer, memberOf)) return "viewer";
  return null;
}
