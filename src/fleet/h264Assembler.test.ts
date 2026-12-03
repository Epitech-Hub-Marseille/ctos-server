import { describe, expect, it } from "vitest";
import { H264Assembler, MAX_PICTURE_BYTES } from "./h264Assembler.js";

const bytes = (...values: number[]) => Buffer.from(values).toString("base64");
const start = bytes(0, 0, 0, 1, 0x65, 7);
const rest = bytes(8, 9);

describe("H264Assembler", () => {
  it("joins_the_parts_of_a_picture", () => {
    const assembler = new H264Assembler(30, 0);
    expect(assembler.push({ data: start, key: true, end: false }, 0)).toBeNull();
    const picture = assembler.push({ data: rest, key: true, end: true }, 0);
    expect(Buffer.from(picture!.data, "base64")).toEqual(Buffer.from([0, 0, 0, 1, 0x65, 7, 8, 9]));
  });

  it("starts_at_a_key_picture", () => {
    const assembler = new H264Assembler(30, 0);
    expect(assembler.push({ data: start, key: false, end: true }, 0)).toBeNull();
    expect(assembler.push({ data: start, key: true, end: true }, 0)).not.toBeNull();
    expect(assembler.push({ data: start, key: false, end: true }, 0)).not.toBeNull();
  });

  it("refuses_data_without_a_start_code_and_waits_for_a_key_picture", () => {
    const assembler = new H264Assembler(30, 0);
    assembler.push({ data: start, key: true, end: true }, 0);
    expect(assembler.push({ data: bytes(60, 115, 118, 103, 62), key: true, end: true }, 0)).toBeNull();
    expect(assembler.push({ data: start, key: false, end: true }, 0)).toBeNull();
  });

  it("refuses_a_picture_over_the_size_limit", () => {
    const assembler = new H264Assembler(30, 0);
    assembler.push({ data: start, key: true, end: false }, 0);
    const huge = Buffer.alloc(MAX_PICTURE_BYTES).toString("base64");
    expect(assembler.push({ data: huge, key: true, end: true }, 0)).toBeNull();
    expect(assembler.push({ data: start, key: true, end: true }, 0)).not.toBeNull();
  });

  it("drops_pictures_sent_far_faster_than_agreed", () => {
    const assembler = new H264Assembler(10, 0);
    const accepted = Array.from({ length: 100 }, () => assembler.push({ data: start, key: true, end: true }, 0));
    expect(accepted.filter(Boolean)).toHaveLength(20);
  });
});
