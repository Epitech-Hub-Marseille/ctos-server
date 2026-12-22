import { RTCPeerConnection, RtpHeader, RtpPacket } from "werift";
import { vp8, type VideoFeed, type VideoPacket } from "./videoFeed.js";
import { describe, expect, it } from "vitest";
import { RtcLink, type RtcSignalling } from "./rtcLink.js";

const until = async (check: () => boolean, ms = 6000) => {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 25));
  if (!check()) throw new Error("timed out");
};

/** A screen: answers an offer like the page of a Faculty screen does, and keeps what arrives on the channel. */
function screen() {
  const received: Buffer[] = [];
  const pc = new RTCPeerConnection({ iceServers: [], iceUseDefaultStunServer: false, iceUseIpv6: false });
  pc.onDataChannel.subscribe((channel) => channel.onMessage.subscribe((data) => received.push(Buffer.from(data as Buffer))));
  const answer = async (sdp: string) => {
    await pc.setRemoteDescription({ type: "offer", sdp });
    await pc.setLocalDescription(await pc.createAnswer());
    await new Promise<void>((resolve) => (pc.iceGatheringState === "complete" ? resolve() : pc.iceGatheringStateChange.subscribe((s) => s === "complete" && resolve())));
    return pc.localDescription!.sdp;
  };
  return { received, answer, close: () => pc.close() };
}

describe("RtcLink", () => {
  it("opens a direct channel to a screen over its own addresses and carries a picture", async () => {
    const screens = screen();
    const answers: Array<{ deviceId: string; castId: string; kind: "answer"; sdp: string }> = [];
    let offered = "";
    const signalling: RtcSignalling = {
      sendOffer: async (deviceId, castId, _screenId, sdp) => {
        offered = sdp;
        void screens.answer(sdp).then((answer) => answers.push({ deviceId, castId, kind: "answer", sdp: answer }));
        return true;
      },
      sendClose: async () => undefined,
      takeSignals: async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return answers.splice(0);
      },
    };
    const link = new RtcLink(signalling, { ports: [41000, 41100] });
    const peer = await link.open("cast-1", "sc:door", "screen-1");
    await until(() => peer.state === "open");
    // no STUN: the offer carries host candidates only
    expect(offered).not.toMatch(/typ srflx/);
    const jpeg = Buffer.alloc(30_000, 9);
    // A picture sent in the instant the channel opens may be lost (it is unreliable on purpose); the next one follows, as in a cast.
    expect(peer.send(jpeg)).toBe(true);
    const keepSending = setInterval(() => peer.send(jpeg), 100);
    await until(() => screens.received.length > 0).finally(() => clearInterval(keepSending));
    expect(screens.received[0]!.length).toBe(30_000);
    link.closeCast("cast-1");
    expect(peer.state).toBe("failed");
    screens.close();
  }, 15_000);

  it("gives up on a screen that is not connected, that refuses, or that never answers", async () => {
    const base = { sendClose: async () => undefined, takeSignals: async () => { await new Promise((resolve) => setTimeout(resolve, 20)); return []; } };
    const offline = new RtcLink({ ...base, sendOffer: async () => false });
    expect((await offline.open("c", "sc:a", "s")).state).toBe("failed");

    const refused = new RtcLink({ ...base, sendOffer: async () => true, takeSignals: (async () => [{ deviceId: "sc:a", castId: "c", kind: "failed" as const, reason: "no WebRTC here" }]) });
    const peer = await refused.open("c", "sc:a", "s");
    await until(() => peer.state === "failed");

    const silent = new RtcLink({ ...base, sendOffer: async () => true }, { connectMs: 200 });
    const quiet = await silent.open("c", "sc:a", "s");
    expect(quiet.state).toBe("connecting");
    await until(() => quiet.state === "failed");
  }, 15_000);

  it("sends the packets of a video feed to a screen as a video track, and passes on its request for a key picture", async () => {
    const listeners = new Set<(packet: VideoPacket) => void>();
    let keyframes = 0;
    const feed: VideoFeed = { subscribe: (listener) => (listeners.add(listener), () => listeners.delete(listener)), requestKeyframe: () => { keyframes++; } };
    const pc = new RTCPeerConnection({ iceServers: [], iceUseDefaultStunServer: false, iceUseIpv6: false, codecs: { video: [vp8()], audio: [] } });
    const seen: number[] = [];
    pc.onTrack.subscribe((track) => track.onReceiveRtp.subscribe((packet) => seen.push(packet.payload.length)));
    const answers: Array<{ deviceId: string; castId: string; kind: "answer"; sdp: string }> = [];
    const signalling: RtcSignalling = {
      sendOffer: async (deviceId, castId, _screen, sdp) => {
        void (async () => {
          await pc.setRemoteDescription({ type: "offer", sdp });
          await pc.setLocalDescription(await pc.createAnswer());
          await new Promise<void>((resolve) => (pc.iceGatheringState === "complete" ? resolve() : pc.iceGatheringStateChange.subscribe((s) => s === "complete" && resolve())));
          answers.push({ deviceId, castId, kind: "answer", sdp: pc.localDescription!.sdp });
        })();
        return true;
      },
      sendClose: async () => undefined,
      takeSignals: async () => { await new Promise((resolve) => setTimeout(resolve, 50)); return answers.splice(0); },
    };
    const link = new RtcLink(signalling, { ports: [41200, 41300] });
    const peer = await link.open("cast-v", "sc:fac", "L1", feed);
    expect(peer.hasVideo).toBe(true);
    await until(() => peer.state === "open");
    let sequence = 0;
    const timer = setInterval(() => {
      for (const listener of listeners) listener(new RtpPacket(new RtpHeader({ payloadType: 96, sequenceNumber: sequence++, timestamp: sequence * 3000, ssrc: 1234, marker: true }), Buffer.alloc(200, 1)));
    }, 40);
    await until(() => seen.length >= 5).finally(() => clearInterval(timer));
    expect(keyframes).toBeGreaterThan(0);
    link.closeCast("cast-v");
    expect(listeners.size).toBe(0);
    await pc.close();
  }, 20_000);
});
