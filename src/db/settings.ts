import { randomBytes } from "node:crypto";
import type { Database } from "./database.js";

export interface Setting {
  value: string;
}

export const settingsCollection = (database: Database) => database.collection<Setting>("settings");

/** The key that signs session tokens. Generated on first startup so nobody has to choose or store one. */
export async function loadOrCreateSessionSecret(database: Database): Promise<string> {
  const settings = settingsCollection(database);
  const stored = await settings.get("sessionSecret");
  if (stored) return stored.value;
  const value = randomBytes(48).toString("base64url");
  await settings.put("sessionSecret", { value });
  return value;
}
