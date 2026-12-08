import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { ServerMessage } from "@ctos/contract";
import { describe, expect, it } from "vitest";
import { StillGrabber } from "./stillGrabber.js";

const jpeg = (marker: number) => Buffer.from([0xff, 0xd8, marker, marker, 0xff, 0xd9]);
const frame = (deviceId: string, key?: boolean, data = "AAAA"): ServerMessage => ({ type: "video.frame", deviceId, at: "", data, ...(key === undefined ? {} : { key }) });

function fakeDecoder() {
  const process = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true,
  }) as unknown as ChildProcessWithoutNullStreams;
  const written: Buffer[] = [];
  process.stdin.on("data", (chunk: Buffer) => written.push(chunk));
  return { process, written };
}

describe("still grabber", () => {
  it("ignores_video_of_devices_nobody_looks_at", () => {
    const stills: string[] = [];
    new StillGrabber((_id, still) => stills.push(still)).onMessage(frame("d1"));
    expect(stills).toEqual([]);
  });

  it("passes_jpeg_through_at_thirty_a_second", () => {
    const stills: string[] = [];
    let now = 1000;
    const grabber = new StillGrabber((_id, still) => stills.push(still), undefined, () => now);
    grabber.want("d1");
    grabber.onMessage(frame("d1", undefined, "one"));
    now += 10;
    grabber.onMessage(frame("d1", undefined, "too soon"));
    now += 30;
    grabber.onMessage(frame("d1", undefined, "two"));

    expect(stills).toEqual(["one", "two"]);
  });

  it("starts_the_decoder_at_a_key_picture_and_cuts_its_output_into_jpegs", async () => {
    const decoder = fakeDecoder();
    const stills: Buffer[] = [];
    let launches = 0;
    const grabber = new StillGrabber((_id, still) => stills.push(Buffer.from(still, "base64")), () => (launches++, decoder.process));
    grabber.want("d1");

    grabber.onMessage(frame("d1", false)); // not a key picture, no decoder yet
    expect(launches).toBe(0);
    grabber.onMessage(frame("d1", true, Buffer.from("key").toString("base64")));
    grabber.onMessage(frame("d1", false, Buffer.from("next").toString("base64")));
    expect(launches).toBe(1);
    expect(Buffer.concat(decoder.written).toString()).toBe("keynext");

    const both = Buffer.concat([jpeg(1), jpeg(2)]);
    decoder.process.stdout.write(both.subarray(0, 4)); // a JPEG cut in two
    decoder.process.stdout.write(both.subarray(4));
    await new Promise((resolve) => setImmediate(resolve));

    expect(stills).toEqual([jpeg(1), jpeg(2)]);
  });

  it("stops_the_decoder_when_the_last_look_ends", () => {
    const decoder = fakeDecoder();
    let killed = false;
    decoder.process.kill = () => (killed = true);
    const grabber = new StillGrabber(() => undefined, () => decoder.process);
    grabber.want("d1");
    grabber.onMessage(frame("d1", true));

    grabber.release("d1");

    expect(killed).toBe(true);
  });
});
