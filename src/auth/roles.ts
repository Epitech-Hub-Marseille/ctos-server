import type { Role } from "@ctos/contract";
import type { RoleGroups } from "../config.js";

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
