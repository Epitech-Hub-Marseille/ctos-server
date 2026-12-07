import type { AuthProviderId, LinkedAccount, Role } from "@ctos/contract";
import type { GroupStore } from "../auth/groupStore.js";
import { commonName } from "../auth/roles.js";
import type { Collection, Database } from "../db/database.js";

/** What a sign-in tells about who signed in. */
export interface SeenAccount {
  email: string | undefined;
  username: string;
  provider: AuthProviderId;
  role: Role;
  /** Group ids or names as the directory gave them. */
  memberOf: string[];
}

type Entry = LinkedAccount & { email: string };

/**
 * The accounts that signed in, by address, so that a ctZNOS profile can show which kind of account
 * a person has. Only the labels of authorized groups are kept, not the full membership.
 */
export class AccountDirectory {
  private constructor(
    private readonly collection: Collection<Entry>,
    private readonly entries: Map<string, Entry>,
    private readonly groups: Pick<GroupStore, "list">,
  ) {}

  static async load(database: Database, groups: Pick<GroupStore, "list">): Promise<AccountDirectory> {
    const collection = database.collection<Entry>("directory");
    const entries = new Map((await collection.all()).map((entry) => [entry.email, entry]));
    return new AccountDirectory(collection, entries, groups);
  }

  async record({ email, username, provider, role, memberOf }: SeenAccount): Promise<void> {
    if (!email?.includes("@")) return;
    const member = new Set(memberOf.flatMap((group) => [group.toLowerCase(), commonName(group).toLowerCase()]));
    const labels = this.groups
      .list()
      .filter((grant) => grant.provider === provider && member.has(grant.group.toLowerCase()))
      .map((grant) => grant.label ?? grant.group);
    const entry: Entry = { email: email.toLowerCase(), username, provider, role, groups: labels, lastSeenAt: new Date().toISOString() };
    this.entries.set(entry.email, entry);
    await this.collection.put(entry.email, entry);
  }

  find(email: string | undefined): LinkedAccount | undefined {
    const entry = email ? this.entries.get(email.toLowerCase()) : undefined;
    if (!entry) return undefined;
    const { email: _address, ...account } = entry;
    return account;
  }
}
