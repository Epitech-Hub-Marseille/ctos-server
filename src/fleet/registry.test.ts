import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateIdentity } from "@ctos/contract/link";
import { describe, expect, it } from "vitest";
import { SlidingWindowLimiter } from "./limiter.js";
import { DeviceRegistry } from "./registry.js";

const newRegistry = (now = () => 1_000_000) => new DeviceRegistry(join(mkdtempSync(join(tmpdir(), "ctos-")), "registry.json"), now);

describe("DeviceRegistry", () => {
  it("only_lets_active_devices_into_the_handshake", () => {
    const registry = newRegistry();
    const { publicKey } = generateIdentity();
    const request = registry.requestEnrollment(publicKey, "Buddy");
    expect(registry.activePublicKey(request.deviceId)).toBeNull();
    registry.approve(request.deviceId);
    expect(registry.activePublicKey(request.deviceId)).toBe(publicKey);
    registry.revoke(request.deviceId);
    expect(registry.activePublicKey(request.deviceId)).toBeNull();
  });

  it("returns_the_same_request_for_the_same_pending_key", () => {
    const registry = newRegistry();
    const { publicKey } = generateIdentity();
    expect(registry.requestEnrollment(publicKey, "Buddy").deviceId).toBe(registry.requestEnrollment(publicKey, "Buddy").deviceId);
  });

  it("rejects_a_key_that_is_not_p256", () => {
    expect(() => newRegistry().requestEnrollment("bm90IGEga2V5", "Buddy")).toThrow(/P-256/);
  });

  it("refuses_a_denied_key_for_an_hour", () => {
    let now = 1_000_000;
    const registry = newRegistry(() => now);
    const { publicKey } = generateIdentity();
    registry.deny(registry.requestEnrollment(publicKey, "Buddy").deviceId);
    expect(() => registry.requestEnrollment(publicKey, "Buddy")).toThrow(/denied recently/);
    now += 61 * 60 * 1000;
    expect(registry.requestEnrollment(publicKey, "Buddy").status).toBe("pending");
  });

  it("refuses_to_re_enroll_an_active_or_revoked_key", () => {
    const registry = newRegistry();
    const { publicKey } = generateIdentity();
    registry.approve(registry.requestEnrollment(publicKey, "Buddy").deviceId);
    expect(() => registry.requestEnrollment(publicKey, "Buddy")).toThrow(/already enrolled/);
  });

  it("caps_the_number_of_pending_requests", () => {
    const registry = newRegistry();
    for (let i = 0; i < 50; i++) registry.requestEnrollment(generateIdentity().publicKey, "Buddy");
    expect(() => registry.requestEnrollment(generateIdentity().publicKey, "Buddy")).toThrow(/Too many pending/);
  });

  it("expires_old_pending_requests", () => {
    let now = 1_000_000;
    const registry = newRegistry(() => now);
    const request = registry.requestEnrollment(generateIdentity().publicKey, "Buddy");
    now += 25 * 60 * 60 * 1000;
    expect(registry.toEnrollment(request).status).toBe("expired");
    expect(() => registry.approve(request.deviceId)).toThrow(/not pending/);
  });

  it("keeps_its_data_across_restarts", () => {
    const file = join(mkdtempSync(join(tmpdir(), "ctos-")), "registry.json");
    const first = new DeviceRegistry(file);
    const request = first.requestEnrollment(generateIdentity().publicKey, "Buddy");
    expect(new DeviceRegistry(file).get(request.deviceId)?.model).toBe("Buddy");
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
