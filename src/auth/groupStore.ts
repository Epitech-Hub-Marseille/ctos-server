import { randomBytes } from "node:crypto";
import type { DirectoryProviderId, GroupGrant, GroupGrantRequest, Role } from "@ctos/contract";
import type { RoleGroups } from "../config.js";
import type { Collection, Database } from "../db/database.js";
import { settingsCollection } from "../db/settings.js";
import { HttpError } from "./errors.js";
import { ENTRA_GROUP_ID } from "./roles.js";

export type DefaultGroups = Record<DirectoryProviderId, RoleGroups>;

const ROLES: Role[] = ["admin", "operator", "viewer"];
const PROVIDERS: DirectoryProviderId[] = ["ldap", "entra"];
const SEEDED_SETTING = "groupsSeeded";

const grantCollection = (database: Database) => database.collection<GroupGrant>("groups");

/**
 * Directory groups allowed to sign in, and the role each one grants.
 * The environment only provides the defaults written on the very first startup. After that the database
 * is the reference, so a group removed by an admin does not come back at the next restart.
 */
export class GroupStore {
  private constructor(
    private readonly collection: Collection<GroupGrant>,
    private grants: GroupGrant[],
  ) {}

  static async load(database: Database, defaults: DefaultGroups): Promise<GroupStore> {
    const collection = grantCollection(database);
    const store = new GroupStore(collection, await collection.all());
    // A marker rather than "the collection is empty": an admin may have removed every group on purpose.
    const settings = settingsCollection(database);
    if (!(await settings.get(SEEDED_SETTING))) {
      for (const { provider, group, role } of flatten(defaults)) {
        // Listed twice: the first entry wins, and roles are read from the highest down.
        if (!store.find(provider, group)) await store.add({ provider, group, role });
      }
      await settings.put(SEEDED_SETTING, { value: new Date().toISOString() });
    }
    return store;
  }

  list(): GroupGrant[] {
    return [...this.grants];
  }

  /** The groups of one provider sorted by role, in the shape the authenticators match against. */
  roleGroups(provider: DirectoryProviderId): RoleGroups {
    const groupsWith = (role: Role) =>
      this.grants.filter((grant) => grant.provider === provider && grant.role === role).map((grant) => grant.group);
    return { admin: groupsWith("admin"), operator: groupsWith("operator"), viewer: groupsWith("viewer") };
  }

  async add({ provider, group, role, label }: GroupGrantRequest): Promise<GroupGrant> {
    if (provider === "entra" && !ENTRA_GROUP_ID.test(group)) {
      throw new HttpError(400, "invalid_command", "An Entra ID group is given by its object id");
    }
    if (this.find(provider, group)) {
      throw new HttpError(400, "invalid_command", "This group is already authorized, remove it first to change its role");
    }
    const grant: GroupGrant = { id: newId(), provider, group, role, ...(label ? { label } : {}) };
    this.grants.push(grant);
    await this.collection.put(grant.id, grant);
    return grant;
  }

  async remove(id: string): Promise<GroupGrant> {
    const grant = this.grants.find((candidate) => candidate.id === id);
    if (!grant) throw new HttpError(404, "not_found", `Unknown group entry "${id}"`);
    this.grants = this.grants.filter((candidate) => candidate !== grant);
    await this.collection.delete(id);
    return grant;
  }

  /** Environment entries that are not in the store. They are ignored, which is worth telling the operator. */
  missingDefaults(defaults: DefaultGroups): string[] {
    return flatten(defaults)
      .filter(({ provider, group }) => !this.find(provider, group))
      .map(({ provider, group }) => `${provider}:${group}`);
  }

  private find(provider: DirectoryProviderId, group: string): GroupGrant | undefined {
    const wanted = group.toLowerCase();
    return this.grants.find((grant) => grant.provider === provider && grant.group.toLowerCase() === wanted);
  }
}

/** Forgets the stored groups, so the next startup writes the environment defaults again. */
export async function resetGroups(database: Database): Promise<void> {
  const collection = grantCollection(database);
  for (const grant of await collection.all()) await collection.delete(grant.id);
  await settingsCollection(database).delete(SEEDED_SETTING);
}

function flatten(defaults: DefaultGroups) {
  return PROVIDERS.flatMap((provider) =>
    ROLES.flatMap((role) => defaults[provider][role].map((group) => ({ provider, group, role }))),
  );
}

function newId(): string {
  return `grp-${randomBytes(6).toString("hex")}`;
}
