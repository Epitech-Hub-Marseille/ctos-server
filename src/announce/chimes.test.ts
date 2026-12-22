import { describe, expect, it } from "vitest";
import { ChimeSettings } from "./chimeSettings.js";
import { CHIMES, chimeSound, isChime } from "./chimes.js";
import { loudness } from "./dsp.js";
import { onAir } from "./radio.js";

const speech = Buffer.alloc(16_000 * 2);

describe("chimes", () => {
  it("has the campus chimes, the old sound and none, and renders each campus chime louder than the voice", () => {
    expect(CHIMES.map((chime) => chime.id)).toContain("campus-critical");
    for (const chime of CHIMES.filter((entry) => entry.group === "campus")) {
      const sound = chimeSound(chime.id)!;
      expect(sound.samples.length).toBeGreaterThan(8_000);
      expect(loudness(sound.samples)).toBeGreaterThan(0.2);
    }
    expect(chimeSound("ctos")).toBeNull();
    expect(isChime("nope")).toBe(false);
  });

  it("opens an announcement with the chosen chime, the old sound or nothing", () => {
    const chime = chimeSound("campus-critical")!;
    const withChime = onAir(speech, true, chime);
    const withoutChime = onAir(speech, true, "none");
    const legacy = onAir(speech, true);
    expect(withChime.length).toBeGreaterThan(withoutChime.length + chime.samples.length);
    expect(legacy.equals(withChime)).toBe(false);
  });

  it("defaults to the campus chimes, never to the ctOS sound, and ignores unknown ones", async () => {
    const settings = ChimeSettings.inMemory();
    expect(Object.values(settings.get())).not.toContain("ctos");
    await settings.set({ normal: "ctos", critical: "gone" });
    expect(settings.get()).toMatchObject({ normal: "ctos", critical: "campus-warning" });
  });
});
