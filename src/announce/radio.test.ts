import { describe, expect, it } from "vitest";
import { buzz } from "./buzz.js";
import { atLevel, fromPcm, loudness, RATE, samplesIn, toPcm } from "./dsp.js";
import { crushed, onAir, overRadio } from "./radio.js";

const tone = (hertz: number) => atLevel(Float64Array.from({ length: RATE }, (_, index) => Math.sin((2 * Math.PI * hertz * index) / RATE)), -20);
const decibels = (samples: Float64Array) => 20 * Math.log10(loudness(samples));

describe("overRadio", () => {
  it("cuts_what_lies_outside_the_band_and_keeps_the_loudness", () => {
    const low = tone(60);
    const inside = tone(1_000);
    const mixed = low.map((sample, index) => sample + inside[index]!);
    expect(decibels(overRadio(mixed))).toBeCloseTo(decibels(mixed), 1);
    const strengthAt = (samples: Float64Array, hertz: number) =>
      Math.abs(samples.reduce((sum, sample, index) => sum + sample * Math.sin((2 * Math.PI * hertz * index) / RATE), 0));
    expect(strengthAt(overRadio(mixed), 60)).toBeLessThan(strengthAt(overRadio(mixed), 1_000) / 10);
  });
  it("leaves_silence_silent", () => {
    expect(loudness(overRadio(new Float64Array(800)))).toBe(0);
  });
});

describe("crushed", () => {
  it("holds_every_second_sample_on_a_coarse_step", () => {
    expect(Array.from(crushed(Float64Array.of(0.51, 0.9, -0.26, 0)))).toEqual([0.5, 0.5, -0.25, -0.25]);
  });
});

describe("onAir", () => {
  const speech = toPcm(tone(800));

  it("sends_the_voice_louder_than_it_came_without_reaching_full_scale", () => {
    const sent = fromPcm(onAir(speech, false));
    expect(decibels(sent.subarray(samplesIn(200), samplesIn(900)))).toBeGreaterThan(-19);
    expect(Math.max(...sent.map(Math.abs))).toBeLessThan(1);
  });

  it("opens_only_an_important_announcement_with_the_buzz", () => {
    const important = fromPcm(onAir(speech, true));
    const ordinary = fromPcm(onAir(speech, false));
    expect(important.length - ordinary.length).toBe(buzz().length - samplesIn(45));
    expect(decibels(important.subarray(0, samplesIn(100)))).toBeGreaterThan(-18);
    expect(decibels(ordinary.subarray(0, samplesIn(40)))).toBeLessThan(-24);
  });
});
