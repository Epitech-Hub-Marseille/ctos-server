import { MediaStreamTrack, RTCPeerConnection, type RTCDataChannel } from "werift";
import { vp8, type VideoFeed } from "./videoFeed.js";
import { log } from "../log.js";

export type RtcState = "connecting" | "open" | "failed";

/** One direct link to one screen: a data channel whose every message is one JPEG. */
export interface RtcPeer {
  readonly state: RtcState;
  /** True when real video (a track) goes down this link, so pictures are not sent on it as well. */
  readonly hasVideo: boolean;
  /** False when the link is not open or too busy: the picture is dropped, the next one follows. */
  send(jpeg: Buffer): boolean;
  close(): void;
}

/** What the link needs of SmartCampus: carrying the offer to a screen and the answers back. */
export interface RtcSignalling {
  sendOffer(deviceId: string, castId: string, screenId: string, sdp: string): Promise<boolean>;
  sendClose(deviceId: string, castId: string): Promise<void>;
  takeSignals(waitSeconds: number): Promise<Array<{ deviceId: string; castId: string; kind: "answer" | "failed"; sdp?: string; reason?: string }>>;
}

export interface RtcOptions {
  /** The address screens reach this server at. Added to the candidates, because a container only knows its own. */
  address?: string;
  ports?: [number, number];
  /** How long a screen has to answer and connect before it is given up and gets frames instead. */
  connectMs?: number;
}

/** A busy link drops pictures instead of queueing them: a picture that waits is a picture that is late. */
const MAX_BUFFERED_BYTES = 512 * 1024;
const GATHER_MS = 1500;
const SIGNAL_WAIT_SECONDS = 5;

interface Pending {
  castId: string;
  deviceId: string;
  pc: RTCPeerConnection;
  peer: Peer;
  stopVideo?: () => void;
}

class Peer implements RtcPeer {
  state: RtcState = "connecting";
  hasVideo = false;
  channel: RTCDataChannel | null = null;
  constructor(private readonly onClose: () => void) {}
  send(jpeg: Buffer): boolean {
    if (this.state !== "open" || !this.channel || this.channel.bufferedAmount > MAX_BUFFERED_BYTES) return false;
    try {
      this.channel.send(jpeg);
      return true;
    } catch {
      return false;
    }
  }
  close(): void {
    this.onClose();
  }
}

/**
 * WebRTC from this server to the pop-up screens of the campus. There is no STUN or TURN server: the screens are on the
 * same network, so each side uses its own addresses and the UDP link is direct. What makes it private is the DTLS
 * fingerprint in the offer and the answer, which only ever travel over the authenticated links (ctOS to SmartCampus, SmartCampus to
 * the screen), so nobody else on the network can take the channel. The pictures are JPEGs on an unordered channel without
 * retransmission: a lost picture is replaced by the next one rather than awaited.
 */
export class RtcLink {
  private readonly pending = new Map<string, Pending>();
  private polling = false;

  constructor(private readonly signalling: RtcSignalling, private readonly options: RtcOptions = {}) {}

  /** Offers a channel to a screen. The peer is `connecting` until the screen answers and the channel opens, or `failed`. */
  async open(castId: string, deviceId: string, screenId: string, feed?: VideoFeed): Promise<RtcPeer> {
    const key = `${castId}|${deviceId}`;
    this.release(key);
    const pc = new RTCPeerConnection({
      iceServers: [],
      // werift asks a public STUN server by default: a link that stays on the campus network must not.
      iceUseDefaultStunServer: false,
      iceUseIpv6: false,
      ...(feed ? { codecs: { video: [vp8()], audio: [] } } : {}),
      ...(this.options.ports ? { icePortRange: this.options.ports } : {}),
      ...(this.options.address ? { iceAdditionalHostAddresses: [this.options.address] } : {}),
    });
    const peer = new Peer(() => this.release(key, true));
    this.pending.set(key, { castId, deviceId, pc, peer });
    const fail = (reason: string) => {
      if (peer.state === "failed") return;
      peer.state = "failed";
      log("campus.rtc_failed", { castId, deviceId, reason });
      this.release(key);
    };
    try {
      const channel = pc.createDataChannel("frames", { ordered: false, maxRetransmits: 0 });
      peer.channel = channel;
      channel.stateChanged.subscribe((state) => {
        if (state === "open") peer.state = "open";
        else if (state === "closed" && peer.state !== "failed") fail("the channel closed");
      });
      pc.connectionStateChange.subscribe((state) => {
        log("campus.rtc_state", { castId, deviceId, state });
        if (state === "failed" || state === "closed") fail(`the connection ${state}`);
      });
      if (feed) {
        // Real video: the packets of the feed are written to a track as they come, and a screen that asks for a key picture gets one.
        const track = new MediaStreamTrack({ kind: "video" });
        const transceiver = pc.addTransceiver(track, { direction: "sendonly" });
        let sent = 0;
        const stop = feed.subscribe((packet) => {
          track.writeRtp(packet);
          // A line for the first packet and then one in a few hundred: enough to see that video flows, not enough to fill the log.
          if (sent++ % 500 === 0) log("campus.rtc_video", { castId, deviceId, packets: sent });
        });
        const entry = this.pending.get(key);
        if (entry) entry.stopVideo = stop;
        transceiver.sender.onPictureLossIndication.subscribe(() => feed.requestKeyframe());
        peer.hasVideo = true;
        pc.connectionStateChange.subscribe((state) => state === "connected" && feed.requestKeyframe());
      }
      await pc.setLocalDescription(await pc.createOffer());
      await Promise.race([
        new Promise<void>((resolve) => (pc.iceGatheringState === "complete" ? resolve() : pc.iceGatheringStateChange.subscribe((s) => s === "complete" && resolve()))),
        new Promise<void>((resolve) => setTimeout(resolve, GATHER_MS)),
      ]);
      if (!(await this.signalling.sendOffer(deviceId, castId, screenId, pc.localDescription!.sdp))) return (fail("the screen is not connected"), peer);
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
      return peer;
    }
    setTimeout(() => peer.state === "connecting" && fail("no answer in time"), this.options.connectMs ?? 8000).unref();
    void this.poll();
    return peer;
  }

  /** Ends every link of a cast. */
  closeCast(castId: string): void {
    for (const [key, entry] of this.pending) if (entry.castId === castId) this.release(key, true);
  }

  private release(key: string, tellScreen = false): void {
    const entry = this.pending.get(key);
    if (!entry) return;
    this.pending.delete(key);
    entry.stopVideo?.();
    if (entry.peer.state !== "failed") entry.peer.state = "failed";
    void entry.pc.close().catch(() => undefined);
    if (tellScreen) void this.signalling.sendClose(entry.deviceId, entry.castId).catch(() => undefined);
  }

  /** Collects the answers while there are links waiting for one. SmartCampus holds each call a few seconds, so an answer comes within a moment. */
  private async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      while ([...this.pending.values()].some((entry) => entry.peer.state === "connecting")) {
        let signals;
        try {
          signals = await this.signalling.takeSignals(SIGNAL_WAIT_SECONDS);
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          continue;
        }
        for (const signal of signals) {
          const key = `${signal.castId}|${signal.deviceId}`;
          const entry = this.pending.get(key);
          if (!entry) continue;
          if (signal.kind === "failed") {
            log("campus.rtc_refused", { castId: signal.castId, deviceId: signal.deviceId, reason: signal.reason });
            entry.peer.state = "failed";
            this.release(key);
          } else if (signal.sdp) {
            await entry.pc.setRemoteDescription({ type: "answer", sdp: signal.sdp }).catch((error: unknown) => {
              log("campus.rtc_failed", { castId: signal.castId, deviceId: signal.deviceId, reason: error instanceof Error ? error.message : String(error) });
              entry.peer.state = "failed";
              this.release(key);
            });
          }
        }
      }
    } finally {
      this.polling = false;
    }
  }
}
