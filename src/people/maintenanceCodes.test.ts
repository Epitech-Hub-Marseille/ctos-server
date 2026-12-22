import type { SessionUser } from "@ctos/contract";
import { describe, expect, it } from "vitest";
import { MemoryDatabase } from "../db/database.js";
import { CODE_LIFETIME_MS, LOCKOUT_MS, MAX_WRONG_CODES, MaintenanceCodes } from "./maintenanceCodes.js";

const camille: SessionUser = { username: "camille", displayName: "Camille Martin", role: "operator", provider: "local" };
const alex: SessionUser = { username: "alex", displayName: "Alex Roy", role: "admin", provider: "local" };

async function setup() {
  let now = Date.parse("2026-01-01T00:00:00Z");
  const codes = await MaintenanceCodes.load(new MemoryDatabase(), "secret", () => now);
  return { codes, advance: (ms: number) => void (now += ms) };
}

describe("maintenance codes", () => {
  it("gives_an_operator_the_same_eight_digits_every_time", async () => {
    const { codes } = await setup();
    const first = await codes.codeOf(camille);
    expect(first.code).toMatch(/^[0-9]{8}$/);
    expect((await codes.codeOf(camille)).code).toBe(first.code);
  });

  it("gives_viewers_none", async () => {
    const { codes } = await setup();
    await expect(codes.codeOf({ ...camille, role: "viewer" })).rejects.toThrow(/Only operators and admins/);
  });

  it("gives_different_people_different_codes_and_tells_whose_it_is", async () => {
    const { codes } = await setup();
    const mine = (await codes.codeOf(camille)).code;
    const theirs = (await codes.codeOf(alex)).code;
    expect(mine).not.toBe(theirs);
    expect(await codes.check("buddy", theirs)).toEqual({ ok: true, name: "Alex Roy" });
    expect(await codes.check("buddy", mine)).toEqual({ ok: true, name: "Camille Martin" });
  });

  it("stops_the_old_code_when_a_new_one_is_made", async () => {
    const { codes } = await setup();
    const old = (await codes.codeOf(camille)).code;
    const renewed = (await codes.renew(camille)).code;
    expect(renewed).not.toBe(old);
    expect(await codes.check("buddy", old)).toEqual({ ok: false });
    expect(await codes.check("buddy", renewed)).toMatchObject({ ok: true });
  });

  it("locks_a_robot_out_after_too_many_wrong_codes_even_for_a_right_one", async () => {
    const { codes, advance } = await setup();
    const code = (await codes.codeOf(camille)).code;
    for (let wrong = 1; wrong < MAX_WRONG_CODES; wrong++) expect(await codes.check("buddy", "00000000")).toEqual({ ok: false });
    expect(await codes.check("buddy", "00000000")).toEqual({ ok: false, waitSeconds: LOCKOUT_MS / 1000 });
    expect(await codes.check("buddy", code)).toMatchObject({ ok: false, waitSeconds: expect.any(Number) });
    expect(await codes.check("other-robot", code)).toMatchObject({ ok: true });
    advance(LOCKOUT_MS + 1000);
    expect(await codes.check("buddy", code)).toMatchObject({ ok: true });
  });

  it("forgives_wrong_codes_once_a_right_one_was_typed", async () => {
    const { codes } = await setup();
    const code = (await codes.codeOf(camille)).code;
    for (let wrong = 1; wrong < MAX_WRONG_CODES; wrong++) await codes.check("buddy", "00000000");
    expect(await codes.check("buddy", code)).toMatchObject({ ok: true });
    for (let wrong = 1; wrong < MAX_WRONG_CODES; wrong++) expect(await codes.check("buddy", "00000000")).toEqual({ ok: false });
  });

  it("stops_working_when_the_owner_has_not_been_seen_for_a_long_time", async () => {
    const { codes, advance } = await setup();
    const code = (await codes.codeOf(camille)).code;
    advance(CODE_LIFETIME_MS + 1000);
    expect(await codes.check("buddy", code)).toEqual({ ok: false });
    await codes.codeOf(camille); // opening the profile page again
    expect(await codes.check("buddy", code)).toMatchObject({ ok: true });
  });

  it("depends_on_the_secret_of_the_server", async () => {
    const database = new MemoryDatabase();
    const one = await MaintenanceCodes.load(database, "secret-one");
    const two = await MaintenanceCodes.load(new MemoryDatabase(), "secret-two");
    expect((await one.codeOf(camille)).code).not.toBe((await two.codeOf(camille)).code);
  });
});
