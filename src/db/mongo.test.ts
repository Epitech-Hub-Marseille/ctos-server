import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import type { Database } from "./database.js";
import { connectMongo } from "./mongo.js";

const url = process.env.MONGODB_TEST_URL;

/** Needs a real server: MONGODB_TEST_URL=mongodb://127.0.0.1:27017/ctos-test npm test */
describe.skipIf(!url)("MongoDB collection", () => {
  let database: Database;
  afterAll(() => database?.close());

  it("stores_replaces_and_deletes_records_without_exposing_the_mongo_id", async () => {
    database = await connectMongo({ url: url! });
    const records = database.collection<{ name: string; note?: string }>(`test-${randomBytes(4).toString("hex")}`);
    await records.put("a", { name: "first", note: undefined });
    await records.put("a", { name: "second" });
    expect(await records.all()).toStrictEqual([{ name: "second" }]);
    expect(await records.get("a")).toStrictEqual({ name: "second" });
    await records.delete("a");
    expect(await records.get("a")).toBeNull();
  });
});
