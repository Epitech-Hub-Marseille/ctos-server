import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateIdentity } from "@ctos/contract/link";
import { describe, expect, it } from "vitest";
import { MemoryDatabase } from "../db/database.js";
import { importRegistryFile } from "../db/importRegistry.js";
import { SlidingWindowLimiter } from "./limiter.js";
import { DeviceRegistry } from "./registry.js";

const newRegistry = (now = () => 1_000_000) => DeviceRegistry.load(new MemoryDatabase(), now);

describe("DeviceRegistry", async () => {
  it("only_lets_active_devices_into_the_handshake", async () => {
    const registry = await newRegistry();
    const { publicKey } = generateIdentity();
    const request = await registry.requestEnrollment(publicKey, "Buddy");
    expect(registry.activePublicKey(request.deviceId)).toBeNull();
    await registry.approve(request.deviceId);
    expect(registry.activePublicKey(request.deviceId)).toBe(publicKey);
    await registry.revoke(request.deviceId);
    expect(registry.activePublicKey(request.deviceId)).toBeNull();
  });

  it("returns_the_same_request_for_the_same_pending_key", async () => {
    const registry = await newRegistry();
    const { publicKey } = generateIdentity();
    expect((await registry.requestEnrollment(publicKey, "Buddy")).deviceId).toBe((await registry.requestEnrollment(publicKey, "Buddy")).deviceId);
  });

  it("rejects_a_key_that_is_not_p256", async () => {
    await expect((await newRegistry()).requestEnrollment("bm90IGEga2V5", "Buddy")).rejects.toThrow(/P-256/);
  });

  it("refuses_a_denied_key_for_an_hour", async () => {
    let now = 1_000_000;
    const registry = await newRegistry(() => now);
    const { publicKey } = generateIdentity();
    await registry.deny((await registry.requestEnrollment(publicKey, "Buddy")).deviceId);
    await expect(registry.requestEnrollment(publicKey, "Buddy")).rejects.toThrow(/denied recently/);
    now += 61 * 60 * 1000;
    expect((await registry.requestEnrollment(publicKey, "Buddy")).status).toBe("pending");
  });

  it("refuses_to_re_enroll_an_active_or_revoked_key", async () => {
    const registry = await newRegistry();
    const { publicKey } = generateIdentity();
    await registry.approve((await registry.requestEnrollment(publicKey, "Buddy")).deviceId);
    await expect(registry.requestEnrollment(publicKey, "Buddy")).rejects.toThrow(/already enrolled/);
  });

  it("caps_the_number_of_pending_requests", async () => {
    const registry = await newRegistry();
    for (let i = 0; i < 50; i++) await registry.requestEnrollment(generateIdentity().publicKey, "Buddy");
    await expect(registry.requestEnrollment(generateIdentity().publicKey, "Buddy")).rejects.toThrow(/Too many pending/);
  });

  it("expires_old_pending_requests", async () => {
    let now = 1_000_000;
    const registry = await newRegistry(() => now);
    const request = await registry.requestEnrollment(generateIdentity().publicKey, "Buddy");
    now += 25 * 60 * 60 * 1000;
    expect(registry.toEnrollment(request).status).toBe("expired");
    await expect(registry.approve(request.deviceId)).rejects.toThrow(/not pending/);
  });

  it("keeps_its_data_across_restarts", async () => {
    const database = new MemoryDatabase();
    const first = await DeviceRegistry.load(database);
    const request = await first.requestEnrollment(generateIdentity().publicKey, "Buddy");
    expect((await DeviceRegistry.load(database)).get(request.deviceId)?.model).toBe("Buddy");
  });

  it("imports_the_devices_of_the_former_json_file_once", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "ctos-"));
    writeFileSync(join(dataDir, "registry.json"), JSON.stringify([{ deviceId: "dev-1", name: "Old", model: "Buddy", publicKey: "k", status: "active", requestedAt: "2026-01-01T00:00:00.000Z" }]));
    const database = new MemoryDatabase();
    expect(await importRegistryFile(dataDir, database)).toBe(1);
    expect(await importRegistryFile(dataDir, database)).toBe(0);
    expect((await DeviceRegistry.load(database)).activePublicKey("dev-1")).toBe("k");
  });
});

describe("SlidingWindowLimiter", () => {
  it("blocks_after_the_limit_and_recovers", () => {
    const limiter = new SlidingWindowLimiter(2, 1000);
    expect([limiter.allow("a", 0), limiter.allow("a", 1), limiter.allow("a", 2)]).toEqual([true, true, false]);
    expect(limiter.allow("a", 5000)).toBe(true);
  });
  it("counts_each_key_separately", () => {
    const limiter = new SlidingWindowLimiter(1, 1000);
    limiter.allow("a", 0);
    expect(limiter.allow("b", 0)).toBe(true);
  });
});

describe("clientAddress", () => {
  const request = (forwarded: string | undefined) =>
    ({ socket: { remoteAddress: "10.0.0.2" }, headers: forwarded ? { "x-forwarded-for": forwarded } : {} }) as never;

  it("ignores_forwarded_headers_without_a_trusted_proxy", async () => {
    const { clientAddress } = await import("./gateway.js");
    expect(clientAddress(request("1.2.3.4"), 0)).toBe("10.0.0.2");
  });
  it("takes_the_entry_added_by_the_trusted_proxy_not_the_one_the_client_wrote", async () => {
    const { clientAddress } = await import("./gateway.js");
    expect(clientAddress(request("6.6.6.6, 203.0.113.9"), 1)).toBe("203.0.113.9");
  });
});
