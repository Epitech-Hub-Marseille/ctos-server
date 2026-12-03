import { MAX_SCREEN_IMAGE_PART_CHARS } from "@ctos/contract/link";
import { describe, expect, it } from "vitest";
import { splitScreenImage } from "./screenImage.js";

const jpeg = (bytes: number) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(bytes - 3)]).toString("base64");

describe("splitScreenImage", () => {
  it("cuts_a_picture_into_parts_that_fit_a_frame_and_join_back", () => {
    const data = jpeg(100_000);
    const parts = splitScreenImage(data, 200_000);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((part) => part.length <= MAX_SCREEN_IMAGE_PART_CHARS)).toBe(true);
    expect(parts.join("")).toBe(data);
  });
  it("refuses_what_is_not_a_jpeg", () => {
    expect(() => splitScreenImage(Buffer.from("<svg/>").toString("base64"), 1000)).toThrow("JPEG");
  });
  it("refuses_a_picture_larger_than_the_device_takes", () => {
    expect(() => splitScreenImage(jpeg(2000), 1000)).toThrow("this device takes 1000");
  });
});
