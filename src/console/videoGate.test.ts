import { describe, expect, it } from "vitest";
import { MAX_BUFFERED_VIDEO_BYTES, VideoGate } from "./videoGate.js";

describe("VideoGate", () => {
  it("holds_back_a_new_watcher_until_a_key_picture", () => {
    const gate = new VideoGate();
    gate.join("a");
    expect(gate.allows("a", false, 0)).toBe(false);
    expect(gate.allows("a", true, 0)).toBe(true);
    expect(gate.allows("a", false, 0)).toBe(true);
  });

  it("resumes_at_a_key_picture_after_a_slow_console_missed_one", () => {
    const gate = new VideoGate();
    expect(gate.allows("a", false, MAX_BUFFERED_VIDEO_BYTES)).toBe(false);
    expect(gate.allows("a", false, 0)).toBe(false);
    expect(gate.allows("a", true, 0)).toBe(true);
  });

  it("drops_only_the_jpeg_that_found_the_console_behind", () => {
    const gate = new VideoGate();
    gate.join("a");
    expect(gate.allows("a", undefined, MAX_BUFFERED_VIDEO_BYTES)).toBe(false);
    expect(gate.allows("a", undefined, 0)).toBe(true);
  });
});
