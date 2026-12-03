import { describe, expect, it } from "vitest";
import { MemoryDatabase } from "../db/database.js";
import { splitClip } from "./pcm.js";
import { SoundStore } from "./soundStore.js";

const seconds = (count: number) => Buffer.alloc(count * 32_000).toString("base64");

describe("SoundStore", () => {
  it("keeps_a_clip_across_restarts_with_its_length", async () => {
    const database = new MemoryDatabase();
    const added = await (await SoundStore.load(database)).add({ name: "Chime", data: seconds(2) }, "alice");
    const reloaded = await SoundStore.load(database);
    expect(reloaded.list()).toEqual([added]);
    expect(added.durationMs).toBe(2000);
    expect((await reloaded.load(added.id)).data).toBe(seconds(2));
  });

  it("refuses_a_clip_over_thirty_seconds_or_with_half_a_sample", async () => {
    const store = await SoundStore.load(new MemoryDatabase());
    await expect(store.add({ name: "Long", data: seconds(31) }, "alice")).rejects.toThrow(/30 seconds/);
    await expect(store.add({ name: "Odd", data: Buffer.alloc(3).toString("base64") }, "alice")).rejects.toThrow(/PCM/);
  });
});

describe("splitClip", () => {
  it("cuts_a_clip_into_parts_that_rebuild_it", () => {
    const data = seconds(3);
    const parts = splitClip(data, { sampleRate: 16_000, maxClipSeconds: 30 });
    expect(parts.length).toBeGreaterThan(1);
    expect(Buffer.concat(parts.map((part) => Buffer.from(part, "base64"))).toString("base64")).toBe(data);
  });

  it("refuses_a_clip_longer_than_the_device_plays", () => {
    expect(() => splitClip(seconds(3), { sampleRate: 16_000, maxClipSeconds: 2 })).toThrow(/2 seconds/);
  });
});
