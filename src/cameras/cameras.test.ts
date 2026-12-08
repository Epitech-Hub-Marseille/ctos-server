import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { OnvifPtz, securityHeader } from "./onvif.js";
import { RtspConnection, streamUrl } from "./rtspConnection.js";

const source = { deviceId: "d1", url: "rtsp://10.0.0.9:554/stream", username: "admin", password: "p@ss word" };

describe("streamUrl", () => {
  it("puts_the_escaped_credentials_into_the_address", () => {
    expect(streamUrl(source)).toBe("rtsp://admin:p%40ss%20word@10.0.0.9:554/stream");
  });
});

describe("RtspConnection", () => {
  const fakeProcess = () => Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });

  it("reads_the_stream_only_while_watched_and_restarts_it_cropped_to_zoom", async () => {
    const launched: string[][] = [];
    const frames: string[] = [];
    const process = fakeProcess();
    const connection = new RtspConnection(source, { onJpeg: (data) => frames.push(data) }, undefined, (_command, args) => { launched.push(args); return process as never; });
    expect(launched).toHaveLength(0);

    connection.setVideo(true);
    process.stdout.write(Buffer.from([0xff, 0xd8, 1, 0xff, 0xd9]));
    connection.sendCommand({ action: "zoom", params: { level: 2 } });
    connection.close();

    await new Promise((resolve) => setImmediate(resolve));
    expect(frames).toEqual([Buffer.from([0xff, 0xd8, 1, 0xff, 0xd9]).toString("base64")]);
    expect(launched).toHaveLength(2);
    expect(launched[1]!.join(" ")).toContain("crop=iw/2:ih/2");
  });
});

describe("RtspConnection recognition and sound", () => {
  const fakeProcess = () => Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
  const jpeg = Buffer.from([0xff, 0xd8, 1, 0xff, 0xd9]);

  it("gives_pictures_to_the_recogniser_only_while_recognition_is_on", async () => {
    const faceFrames: string[] = [];
    const process = fakeProcess();
    const connection = new RtspConnection(source, { onJpeg: () => undefined, onFaceFrame: (data) => faceFrames.push(data) }, undefined, () => process as never);
    connection.setVideo(true);
    for (const mode of ["off", "on", "off"]) {
      connection.sendCommand({ action: "recognition_view", params: { mode } });
      process.stdout.write(jpeg);
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(faceFrames).toHaveLength(1);
    connection.close();
  });

  it("reads_the_sound_in_pieces_of_a_tenth_of_a_second_while_somebody_listens", async () => {
    const pieces: string[] = [];
    const launched: string[][] = [];
    const process = fakeProcess();
    const connection = new RtspConnection(source, { onJpeg: () => undefined, onAudio: (data) => pieces.push(data) }, undefined,
      (_command, args) => { launched.push(args); return process as never; });
    connection.setListening(true);
    process.stdout.write(Buffer.alloc(7000));
    await new Promise((resolve) => setImmediate(resolve));
    connection.setListening(false);
    expect(launched[0]).toContain("-vn");
    expect(pieces.map((piece) => Buffer.from(piece, "base64").length)).toEqual([3200, 3200]);
  });
});

describe("ONVIF", () => {
  let server: Server | undefined;
  afterEach(() => server?.close());

  it("signs_with_the_digest_of_nonce_time_and_password", () => {
    const nonce = Buffer.from("nonce");
    const digest = createHash("sha1").update("nonce2026-01-01T00:00:00Zsecret").digest("base64");
    expect(securityHeader("admin", "secret", nonce, "2026-01-01T00:00:00Z")).toContain(`>${digest}</Password>`);
  });

  it("finds_the_services_and_moves_the_first_profile", async () => {
    const requests: string[] = [];
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        requests.push(body);
        const url = `http://127.0.0.1:${(server!.address() as { port: number }).port}`;
        if (body.includes("GetCapabilities")) res.end(`<tt:Media><tt:XAddr>${url}/media</tt:XAddr></tt:Media><tt:PTZ><tt:XAddr>${url}/ptz</tt:XAddr></tt:PTZ>`);
        else if (body.includes("GetProfiles")) res.end('<trt:Profiles fixed="true" token="main">');
        else res.end("<ok/>");
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/onvif/device_service`;

    await new OnvifPtz({ url }).move(0.5, -0.25);

    expect(requests.at(-1)).toContain("<ProfileToken>main</ProfileToken>");
    expect(requests.at(-1)).toContain('x="0.5" y="-0.25"');
  });
});
