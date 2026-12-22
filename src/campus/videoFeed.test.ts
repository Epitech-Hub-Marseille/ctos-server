import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { DeviceFeeds, DeviceVideoFeed, ScreenShareFeed } from "./videoFeed.js";

function fakeFfmpeg() {
  const launched: string[][] = [];
  const written: Buffer[] = [];
  const launch = vi.fn((_cmd: string, args: string[]) => {
    launched.push(args);
    const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill: () => void };
    child.stdin = new PassThrough();
    child.stdin.on("data", (chunk: Buffer) => written.push(chunk));
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => undefined;
    return child;
  });
  return { launch: launch as never, launched, written };
}

const h264 = (key: boolean) => ({ type: "video.frame" as const, deviceId: "buddy", at: "", data: Buffer.from("nal").toString("base64"), key });

describe("DeviceVideoFeed", () => {
  it("starts only at a key picture, makes VP8 with a key picture every second, and passes the bytes on", async () => {
    const { launch, launched, written } = fakeFfmpeg();
    const feed = new DeviceVideoFeed("buddy", launch);
    feed.onMessage(h264(false));
    expect(launched).toHaveLength(0);
    feed.onMessage(h264(true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    feed.onMessage(h264(false));
    expect(launched).toHaveLength(1);
    expect(launched[0]).toEqual(expect.arrayContaining(["libvpx", "h264", "-use_wallclock_as_timestamps", "rtp"]));
    expect(launched[0]!.join(" ")).toContain("n_forced*1");
    expect(Buffer.concat(written).toString()).toContain("nal");
    feed.stop();
  });

  it("is shared by every cast of a device and stopped when the last one ends", () => {
    const feeds = new DeviceFeeds();
    const first = feeds.take("buddy");
    expect(feeds.take("buddy")).toBe(first);
    feeds.release("buddy");
    feeds.release("buddy");
    expect(feeds.take("buddy")).not.toBe(first);
    feeds.release("buddy");
  });
});

describe("ScreenShareFeed", () => {
  const header = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3]);
  const piece = Buffer.from("cluster");

  it("starts the encoder on the header of a recording, reads it as WebM and passes the pieces on", async () => {
    const { launch, launched, written } = fakeFfmpeg();
    const feed = new ScreenShareFeed(launch);
    feed.push(piece);
    expect(launched).toHaveLength(0); // the start of the recording was missed: nothing to decode yet
    feed.push(header);
    await new Promise((resolve) => setTimeout(resolve, 50));
    feed.push(piece);
    expect(launched).toHaveLength(1);
    expect(launched[0]).toEqual(expect.arrayContaining(["matroska", "libvpx", "rtp"]));
    expect(launched[0]).not.toContain("-use_wallclock_as_timestamps");
    expect(Buffer.concat(written)).toEqual(Buffer.concat([header, piece]));
    feed.close();
  });

  it("starts the encoder again for a new recording, and claims video only while packets come", async () => {
    const { launch, launched } = fakeFfmpeg();
    const feed = new ScreenShareFeed(launch);
    expect(feed.flowing()).toBe(false);
    feed.push(header);
    await new Promise((resolve) => setTimeout(resolve, 50));
    feed.push(header);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(launched).toHaveLength(2);
    feed.close();
  });
});
