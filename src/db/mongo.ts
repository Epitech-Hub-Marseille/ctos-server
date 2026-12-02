import { readFileSync } from "node:fs";
import { MongoClient, type Document } from "mongodb";
import type { MongoConfig } from "../config.js";
import type { Collection, Database } from "./database.js";

type Stored = Document & { _id: string };

/** Connects to MongoDB and fails if it cannot be reached, so a wrong setting shows at startup. */
export async function connectMongo({ url, user, passwordFile }: MongoConfig): Promise<Database> {
  const auth = user && passwordFile ? { username: user, password: readFileSync(passwordFile, "utf8").trim() } : undefined;
  const client = new MongoClient(url, { ignoreUndefined: true, ...(auth ? { auth, authSource: "admin" } : {}) });
  await client.connect();
  const database = client.db();

  return {
    collection<T extends object>(name: string): Collection<T> {
      const documents = database.collection<Stored>(name);
      const toRecord = ({ _id, ...record }: Stored) => record as T;
      return {
        all: async () => (await documents.find().toArray()).map((document) => toRecord(document as Stored)),
        get: async (key) => {
          const found = await documents.findOne({ _id: key });
          return found ? toRecord(found as Stored) : null;
        },
        put: async (key, record) => void (await documents.replaceOne({ _id: key }, { ...record }, { upsert: true })),
        delete: async (key) => void (await documents.deleteOne({ _id: key })),
      };
    },
    close: () => client.close(),
  };
}
