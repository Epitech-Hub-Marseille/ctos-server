import { describe, expect, it } from "vitest";
import { MemoryDatabase } from "../db/database.js";
import { ApiKeyService } from "./apiKeys.js";

const request = { name: "assistant", scopes: ["devices:read" as const], expiresInDays: 30 };
const DAY_MS = 24 * 3600_000;

async function service(clock = { now: Date.parse("2026-12-01T00:00:00Z") }) {
  const database = new MemoryDatabase();
  return { keys: await ApiKeyService.load(database, () => clock.now), database, clock };
}

describe("API keys", () => {
  it("gives_the_secret_once_and_keeps_only_its_hash", async () => {
    const { keys, database } = await service();
    const created = await keys.create(request, "admin");

    expect(created.secret).toMatch(/^ctos_/);
    expect(created.prefix).toBe(created.secret.slice(0, 11));
    expect(JSON.stringify(keys.list())).not.toContain(created.secret);
    expect(JSON.stringify(await database.collection("apiKeys").all())).not.toContain(created.secret);
  });

  it("knows_a_key_by_its_secret_and_nothing_else", async () => {
    const { keys } = await service();
    const { secret } = await keys.create(request, "admin");

    expect((await keys.authenticate(secret))?.name).toBe("assistant");
    expect(await keys.authenticate(`${secret}x`)).toBeNull();
    expect(await keys.authenticate("ctos_nothing")).toBeNull();
    expect(await keys.authenticate("not-a-key")).toBeNull();
  });

  it("refuses_a_key_that_ended", async () => {
    const { keys, clock } = await service();
    const { secret } = await keys.create(request, "admin");
    clock.now += 31 * DAY_MS;

    expect(await keys.authenticate(secret)).toBeNull();
  });

  it("refuses_a_revoked_key_at_once_and_deletes_it_only_after", async () => {
    const { keys } = await service();
    const { secret, id } = await keys.create(request, "admin");
    await expect(keys.remove(id)).rejects.toThrow("Revoke the key");

    await keys.revoke(id);

    expect(await keys.authenticate(secret)).toBeNull();
    await keys.remove(id);
    expect(keys.list()).toEqual([]);
  });

  it("writes_the_last_use_down_only_now_and_then", async () => {
    const { keys, database, clock } = await service();
    const { secret, id } = await keys.create(request, "admin");
    await keys.authenticate(secret);
    const first = (await database.collection<{ lastUsedAt?: string }>("apiKeys").get(id))!.lastUsedAt;
    clock.now += 60_000;
    await keys.authenticate(secret);

    expect((await database.collection<{ lastUsedAt?: string }>("apiKeys").get(id))!.lastUsedAt).toBe(first);
  });
});
