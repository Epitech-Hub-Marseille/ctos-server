import type { SessionUser } from "@ctos/contract";
import { describe, expect, it } from "vitest";
import { MemoryDatabase } from "../db/database.js";
import { EmergencyService, MAX_WRONG_KEYS, NOTICE_COOLDOWN_MS } from "./emergencyService.js";

const admin: SessionUser = { username: "camille", displayName: "Camille", role: "admin", provider: "local" };
const operator: SessionUser = { username: "noa", displayName: "Noa", role: "operator", provider: "local" };

async function setup(clock = { now: 1_000_000 }) {
  const database = new MemoryDatabase();
  const service = await EmergencyService.load(database, "secret", () => clock.now);
  return { database, service, clock };
}

describe("emergency service", () => {
  it("gives a key to admins only, and shows the same one until it is renewed", async () => {
    const { service } = await setup();
    const key = await service.keyOf(admin);
    expect(key.key).toMatch(/^[0-9]{12}$/);
    expect((await service.keyOf(admin)).key).toBe(key.key);
    expect((await service.renew(admin)).key).not.toBe(key.key);
    await expect(service.keyOf(operator)).rejects.toMatchObject({ status: 403 });
  });

  it("starts an emergency only with the key of the admin, and keeps it over a restart", async () => {
    const { service, database } = await setup();
    const { key } = await service.keyOf(admin);
    await expect(service.start(admin, "lockdown", "000000000000")).rejects.toMatchObject({ status: 403 });
    await expect(service.start(operator, "lockdown", key)).rejects.toMatchObject({ status: 403 });
    expect((await service.start(admin, "lockdown", key)).kind).toBe("lockdown");
    const restarted = await EmergencyService.load(database, "secret");
    expect(restarted.state().kind).toBe("lockdown");
    expect(restarted.state().by).toBe("Camille");
  });

  it("does not take the key of another admin", async () => {
    const { service } = await setup();
    const other: SessionUser = { ...admin, username: "lou", displayName: "Lou" };
    const { key } = await service.keyOf(admin);
    await service.keyOf(other);
    await expect(service.start(other, "ai-shutdown", key)).rejects.toMatchObject({ status: 403 });
  });

  it("locks an admin out after wrong keys, even for the right key", async () => {
    const { service } = await setup();
    const { key } = await service.keyOf(admin);
    for (let attempt = 0; attempt < MAX_WRONG_KEYS; attempt++) {
      await expect(service.start(admin, "ai-shutdown", "111111111111")).rejects.toBeDefined();
    }
    await expect(service.start(admin, "ai-shutdown", key)).rejects.toMatchObject({ status: 429 });
  });

  it("lifts with the key and refuses to start another emergency under lockdown", async () => {
    const { service } = await setup();
    const { key } = await service.keyOf(admin);
    await service.start(admin, "lockdown", key);
    await expect(service.start(admin, "ai-shutdown", key)).rejects.toMatchObject({ status: 409 });
    await expect(service.lift(admin, "123")).rejects.toBeDefined();
    expect((await service.lift(admin, key)).kind).toBe("none");
  });

  it("says when nobody has a window open any more, and when an emergency begins", async () => {
    const { service } = await setup();
    let calm = 0;
    service.onCalm(() => calm++);
    service.arm(admin, "lockdown");
    service.arm(admin, "ai-shutdown");
    service.disarm(admin, "lockdown");
    expect(calm).toBe(0);
    service.disarm(admin, "ai-shutdown");
    expect(calm).toBe(1);
    const { key } = await service.keyOf(admin);
    await service.start(admin, "ai-shutdown", key);
    expect(calm).toBe(2);
  });

  it("warns once per procedure, then not again within the cooldown, and never under lockdown", async () => {
    const { service, clock } = await setup();
    const kinds: string[] = [];
    service.onNotice((kind) => kinds.push(kind));
    service.arm(admin, "lockdown");
    service.arm(admin, "lockdown");
    expect(kinds).toEqual(["lockdown"]);
    service.arm(admin, "ai-shutdown");
    expect(kinds).toEqual(["lockdown", "ai-shutdown"]);
    clock.now += NOTICE_COOLDOWN_MS + 1;
    service.arm(admin, "lockdown");
    expect(kinds).toHaveLength(3);
    const { key } = await service.keyOf(admin);
    await service.start(admin, "lockdown", key);
    clock.now += NOTICE_COOLDOWN_MS + 1;
    service.arm(admin, "lockdown");
    expect(kinds).toHaveLength(3);
  });

  it("tells the listeners about every change", async () => {
    const { service } = await setup();
    const kinds: string[] = [];
    service.onChange((state) => kinds.push(state.kind));
    const { key } = await service.keyOf(admin);
    await service.start(admin, "ai-shutdown", key);
    await service.lift(admin, key);
    expect(kinds).toEqual(["ai-shutdown", "none"]);
  });
});
