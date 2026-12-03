import { MAX_SCREEN_IMAGE_PART_CHARS } from "@ctos/contract/link";
import { describe, expect, it } from "vitest";
import { splitScreenImage } from "./screenImage.js";

const jpeg = (bytes: number) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(bytes - 3)]).toString("base64");

const gif = (bytes: number) => Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(bytes - 6)]).toString("base64");

describe("splitScreenImage", () => {
  it("cuts_a_picture_into_parts_that_fit_a_frame_and_join_back", () => {
    const data = jpeg(100_000);
    const parts = splitScreenImage(data, { maxImageBytes: 200_000 });
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((part) => part.length <= MAX_SCREEN_IMAGE_PART_CHARS)).toBe(true);
    expect(parts.join("")).toBe(data);
  });
  it("refuses_what_is_not_a_jpeg", () => {
    expect(() => splitScreenImage(Buffer.from("<svg/>").toString("base64"), { maxImageBytes: 1000 })).toThrow("JPEG or a GIF");
  });
  it("refuses_a_picture_larger_than_the_device_takes", () => {
    expect(() => splitScreenImage(jpeg(2000), { maxImageBytes: 1000 })).toThrow("this device takes 1000");
  });
  it("takes_a_gif_for_a_device_that_plays_animations", () => {
    const data = gif(300_000);
    expect(splitScreenImage(data, { maxImageBytes: 1000, maxAnimationBytes: 400_000 }).join("")).toBe(data);
  });
  it("refuses_a_gif_the_device_cannot_play_or_hold", () => {
    expect(() => splitScreenImage(gif(100), { maxImageBytes: 1000 })).toThrow("cannot play animations");
    expect(() => splitScreenImage(gif(2000), { maxImageBytes: 1000, maxAnimationBytes: 1500 })).toThrow("this device takes 1500");
  });
});
