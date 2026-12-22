import type { CampusDevice, CampusMap, CastInfo, CastRefusal, CastRequest, CastSource, CampusScreenHeader, NavigationNoteRequest, OrgUnit, SessionUser } from "@ctos/contract";
import { randomBytes } from "node:crypto";
import { HttpError } from "../auth/errors.js";
import { log } from "../log.js";
import type { SmartCampusService } from "../smartcampus/smartCampusService.js";
import { navigationNote } from "./navigationNote.js";
import type { RtcLink, RtcPeer } from "./rtcLink.js";
import type { ScreenShareFeed, VideoFeed } from "./videoFeed.js";
import { NoRouteError } from "./routePlanner.js";

/** A picture goes to the screens at most this often. A screen of a campus is read, not played, and the channel to it is small. */
const MIN_GAP_MS = 250;
/** Over a direct link the same picture can come about ten times a second. */
const MIN_GAP_RTC_MS = 100;
/** The largest picture sent on a direct link. */
const MAX_RTC_BYTES = 400_000;
/** What a frame of the channel may carry (the same as the protocol states). Bigger pictures are made smaller first. */
const MAX_BASE64 = 44_000;
const DEFAULT_SECONDS = 3600;
const MAX_TARGETS = 40;
const STROKES_PER_MESSAGE = 40;

interface Cast {
  info: Omit<CastInfo, "fps" | "links">;
  /** The screen that was opened on each target, which the pictures are addressed to. */
  screens: Map<string, string>;
  lastSentAt: number;
  lastRtcAt: number;
  /** The direct links, by screen. A screen without one (or whose link failed) is fed with frames. */
  peers: Map<string, RtcPeer>;
  /** Real video for the direct links: the feed of a robot or a camera, or the screen share the console sends. */
  feed?: VideoFeed;
  share?: ScreenShareFeed;
  /** The feed is flowing. A screen share that did not connect leaves its links to carry pictures. */
  videoLive: boolean;
  sentInWindow: number[];
  shrinking: boolean;
  timer: NodeJS.Timeout;
  /** The robot or camera whose pictures it is, and whether it was this cast that asked the fleet for its video. */
  deviceId?: string;
}

/** What the cast needs from the rest of the server, as small as it can be so it is easy to replace in a test. */
export interface CastDependencies {
  campus: Pick<SmartCampusService, "snapshot" | "openScreen" | "closeScreen" | "draw" | "sendFrames" | "placeOf">;
  canView: (user: SessionUser, unit: OrgUnit) => boolean;
  units: () => OrgUnit[];
  map: () => CampusMap;
  /** Asks for the pictures of a robot or a camera, and gives them back when the cast ends. */
  watch: (deviceId: string, watcherId: string, user: SessionUser) => { name: string; info: string; location?: string } | undefined;
  unwatch: (deviceId: string, watcherId: string) => void;
  /** Makes a JPEG smaller until it fits. Null when it cannot. */
  shrink: (jpegBase64: string) => Promise<string | null>;
  /** Direct WebRTC links to screens. Without it every cast uses frames. */
  rtc?: Pick<RtcLink, "open" | "closeCast">;
  /** The video of a robot or a camera, shared by every cast that shows it. */
  feeds?: { take(deviceId: string): VideoFeed; release(deviceId: string): void };
  /** A new receiver for the screen share of a console. */
  screenShare?: () => ScreenShareFeed;
  now?: () => number;
}

/**
 * Shows pictures on the pop-up screens of the campus: a robot, a camera, somebody's screen, or a file. Everything is checked
 * here, before SmartCampus is asked: who the person is (operator at least), and that every screen they aim at stands in
 * a building tied to a site or a department they are cleared for. A screen the person may not use is named in the answer and
 * left alone, the others are used.
 */
export class CastService {
  private readonly casts = new Map<string, Cast>();
  private readonly now: () => number;

  constructor(private readonly deps: CastDependencies) {
    this.now = deps.now ?? Date.now;
  }

  list(user: SessionUser): CastInfo[] {
    const t = this.now();
    return [...this.casts.values()]
      .filter((cast) => user.role === "admin" || cast.info.by === user.username)
      .map((cast) => ({ ...cast.info, fps: cast.sentInWindow.filter((at) => t - at < 1000).length, links: this.linksOf(cast) }));
  }

  /** Whether the person may put something on this campus screen: the building it stands in is tied to units they may open. */
  mayUse(user: SessionUser, device: CampusDevice): string | null {
    if (!device.canShowScreens) return "This device has no screen";
    if (user.role === "admin") return null;
    const building = this.deps.campus.snapshot().buildings.find((candidate) => candidate.id === device.buildingId);
    const ids = [...(building?.siteId ? [building.siteId] : []), ...(building?.departmentIds ?? [])];
    if (ids.length === 0) return "Its building is not tied to a site or a department, so only an admin may use it";
    const units = this.deps.units();
    for (const id of ids) {
      const unit = units.find((candidate) => candidate.id === id);
      if (!unit || !this.deps.canView(user, unit)) return "Restricted: your clearance does not open the site or department of this screen";
    }
    return null;
  }

  async start(user: SessionUser, request: CastRequest): Promise<{ cast: CastInfo; refused: CastRefusal[] }> {
    if (user.role === "viewer") throw new HttpError(403, "forbidden", "Casting needs an operator");
    const { allowed, refused } = this.split(user, request.targets);
    if (allowed.length === 0) throw new HttpError(403, "forbidden", refused[0]?.reason ?? "Choose at least one screen");

    const id = `cast-${randomBytes(6).toString("hex")}`;
    const source = request.source;
    let header: CampusScreenHeader;
    let deviceId: string | undefined;
    if (source.kind === "device") {
      const found = this.deps.watch(source.deviceId, id, user);
      if (!found) throw new HttpError(404, "not_found", "Unknown device, or it has no camera");
      deviceId = source.deviceId;
      header = { name: found.name, info: found.info, ...(found.location ? { location: found.location } : {}) };
    } else if (source.kind === "screenshare") {
      header = { name: user.displayName ?? user.username, info: "Screen share" };
    } else {
      header = { name: request.title ?? "ctOS", info: source.type === "video" ? "Video" : "Picture" };
    }
    const title = (request.title ?? header.name).slice(0, 40);
    const seconds = Math.min(request.expiresInSeconds ?? DEFAULT_SECONDS, 86_400);
    const screens = new Map<string, string>();
    const failed: CastRefusal[] = [...refused];
    for (const target of allowed) {
      try {
        const opened = await this.deps.campus.openScreen(target, {
          tab: title,
          kind: source.kind === "media" ? source.type : "live",
          header,
          ...(request.fullscreen ? { fullscreen: true } : {}),
          ...(source.kind === "media" ? { media: source.media } : {}),
          expiresInSeconds: seconds,
        }, user.username);
        screens.set(target, opened.screenId);
      } catch (error) {
        failed.push({ deviceId: target, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    if (screens.size === 0) {
      if (deviceId) this.deps.unwatch(deviceId, id);
      throw new HttpError(502, "invalid_command", failed[0]?.reason ?? "No screen opened");
    }
    const timer = setTimeout(() => void this.stop(id).catch(() => undefined), seconds * 1000);
    timer.unref();
    const cast: Cast = {
      info: { id, source, title, by: user.username, targets: [...screens.keys()], transport: request.transport ?? "frames", startedAt: new Date(this.now()).toISOString() },
      screens, lastSentAt: 0, lastRtcAt: 0, peers: new Map(), videoLive: false, sentInWindow: [], shrinking: false, timer, ...(deviceId ? { deviceId } : {}),
    };
    this.casts.set(id, cast);
    // A direct link is only tried for a Faculty screen; every other screen, and every screen whose link fails, gets frames.
    if (request.transport === "webrtc" && this.deps.rtc && source.kind !== "media") {
      const devices = this.deps.campus.snapshot().devices;
      if (source.kind === "device" && this.deps.feeds) {
        cast.feed = this.deps.feeds.take(source.deviceId);
        cast.videoLive = true;
      } else if (source.kind === "screenshare" && this.deps.screenShare) {
        cast.share = this.deps.screenShare();
        cast.feed = cast.share;
      }
      for (const [target, screenId] of screens) {
        if (devices.find((candidate) => candidate.id === target)?.type !== "display") continue;
        void this.deps.rtc.open(id, target, screenId, cast.feed).then((peer) => {
          if (this.casts.has(id)) cast.peers.set(target, peer);
          else peer.close();
        });
      }
    }
    log("campus.cast_started", { id, by: user.username, source: source.kind, screens: screens.size });
    return { cast: { ...cast.info, fps: 0, links: this.linksOf(cast) }, refused: failed };
  }

  /** Ends a cast: the screens it opened are closed and the robot or camera is let go of. */
  async stop(id: string, user?: SessionUser): Promise<void> {
    const cast = this.casts.get(id);
    if (!cast) return;
    if (user && user.role !== "admin" && cast.info.by !== user.username) throw new HttpError(403, "forbidden", "This cast is somebody else's");
    this.casts.delete(id);
    clearTimeout(cast.timer);
    if (cast.deviceId) this.deps.unwatch(cast.deviceId, id);
    this.deps.rtc?.closeCast(id);
    cast.share?.close();
    if (cast.feed && cast.info.source.kind === "device") this.deps.feeds?.release(cast.info.source.deviceId);
    await Promise.allSettled([...cast.screens.keys()].map((target) => this.deps.campus.closeScreen(target, cast.info.by)));
    log("campus.cast_stopped", { id });
  }

  /** The picture of a robot or a camera, for every cast that shows it. */
  onDeviceFrame(deviceId: string, jpegBase64: string): void {
    for (const cast of this.casts.values()) if (cast.deviceId === deviceId) void this.fanOut(cast, jpegBase64);
  }

  /** A picture of somebody's screen, sent by their console. Only the person who started the cast may feed it. */
  async onScreenshare(id: string, user: SessionUser, jpegBase64: string): Promise<void> {
    const cast = this.casts.get(id);
    if (!cast || cast.info.source.kind !== "screenshare") throw new HttpError(404, "not_found", "No such screen share");
    if (cast.info.by !== user.username) throw new HttpError(403, "forbidden", "This screen share is somebody else's");
    await this.fanOut(cast, jpegBase64);
  }

  /** A piece of the recording of a screen share, sent by the console of the person who started it. */
  onScreenshareVideo(id: string, user: SessionUser, piece: Buffer): void {
    const cast = this.casts.get(id);
    if (!cast?.share) throw new HttpError(404, "not_found", "No such screen share, or it does not use WebRTC");
    if (cast.info.by !== user.username) throw new HttpError(403, "forbidden", "This screen share is somebody else's");
    cast.share.push(piece);
  }

  /**
   * Draws the way to a place on every screen, from where that screen hangs. A screen that is not marked on the map, or has no way to
   * the place, is named in the answer with the reason and skipped.
   */
  async navigate(user: SessionUser, request: NavigationNoteRequest): Promise<{ opened: number; refused: CastRefusal[] }> {
    if (user.role === "viewer") throw new HttpError(403, "forbidden", "A navigation note needs an operator");
    const { allowed, refused } = this.split(user, request.targets);
    const map = this.deps.map();
    let opened = 0;
    for (const target of allowed) {
      const placeId = this.deps.campus.placeOf(target);
      try {
        if (!placeId) throw new NoRouteError("This screen is not marked on the map: mark where it hangs first");
        const note = navigationNote(map, placeId, request.destination);
        const header = this.headerOf(target, placeId, map);
        const { screenId } = await this.deps.campus.openScreen(target, {
          tab: note.tab, kind: "navigation", title: note.title, lines: note.lines, header, expiresInSeconds: Math.min(request.expiresInSeconds ?? 600, 3600),
        }, user.username);
        for (let i = 0; i < note.strokes.length; i += STROKES_PER_MESSAGE) {
          await this.deps.campus.draw(target, screenId, { strokes: note.strokes.slice(i, i + STROKES_PER_MESSAGE), clear: false });
        }
        opened++;
      } catch (error) {
        refused.push({ deviceId: target, reason: error instanceof NoRouteError || error instanceof HttpError || error instanceof Error ? error.message : String(error) });
      }
    }
    if (opened === 0) throw new HttpError(409, "invalid_command", refused[0]?.reason ?? "Nothing was opened");
    return { opened, refused };
  }

  private headerOf(target: string, placeId: string, map: CampusMap): CampusScreenHeader {
    const device = this.deps.campus.snapshot().devices.find((candidate) => candidate.id === target);
    const place = map.places.find((candidate) => candidate.id === placeId);
    const level = map.levels.find((candidate) => candidate.id === place?.levelId);
    return { name: device?.name ?? "Screen", info: "Navigation", ...(place ? { location: `${place.name}${level ? `, ${level.name}` : ""}` } : {}) };
  }

  private split(user: SessionUser, targets: string[]): { allowed: string[]; refused: CastRefusal[] } {
    const wanted = [...new Set(targets)].slice(0, MAX_TARGETS);
    const devices = this.deps.campus.snapshot().devices;
    const allowed: string[] = [];
    const refused: CastRefusal[] = [];
    for (const target of wanted) {
      const device = devices.find((candidate) => candidate.id === target);
      const reason = device ? this.mayUse(user, device) : "Unknown campus device";
      if (reason) refused.push({ deviceId: target, reason });
      else allowed.push(target);
    }
    return { allowed, refused };
  }

  /** Real video is on the links only while it actually arrives: a device feed is taken as live from the start, a screen share when its packets come. */
  private videoLive(cast: Cast): boolean {
    return cast.videoLive || (cast.share?.flowing() ?? false);
  }

  private linksOf(cast: Cast): CastInfo["links"] {
    const links: CastInfo["links"] = {};
    for (const target of cast.screens.keys()) {
      const peer = cast.peers.get(target);
      links[target] = peer?.state === "open" ? (peer.hasVideo && this.videoLive(cast) ? "video" : "webrtc") : peer?.state === "connecting" ? "connecting" : "frames";
    }
    return links;
  }

  /**
   * One picture to every screen of the cast: straight down the direct link to the screens that have one (about ten a second, as big
   * as it comes), and as a frame through SmartCampus to the others (about four a second, made small enough for the channel).
   */
  private async fanOut(cast: Cast, jpegBase64: string): Promise<void> {
    const t = this.now();
    // A link that carries real video needs no pictures; a link that does not (no video, or a share that never connected) gets them.
    const direct = [...cast.peers].filter(([, peer]) => peer.state === "open" && !(peer.hasVideo && this.videoLive(cast)));
    if (direct.length > 0 && t - cast.lastRtcAt >= MIN_GAP_RTC_MS) {
      const bytes = Buffer.from(jpegBase64, "base64");
      if (bytes.length <= MAX_RTC_BYTES) {
        cast.lastRtcAt = t;
        let sent = 0;
        for (const [, peer] of direct) if (peer.send(bytes)) sent++;
        if (sent > 0) cast.sentInWindow = [...cast.sentInWindow.filter((at) => t - at < 5000), t];
      }
    }
    const viaFrames = [...cast.screens].filter(([target]) => cast.peers.get(target)?.state !== "open");
    if (viaFrames.length === 0 || t - cast.lastSentAt < MIN_GAP_MS || cast.shrinking) return;
    cast.lastSentAt = t;
    let data: string | null = jpegBase64;
    if (data.length > MAX_BASE64) {
      cast.shrinking = true;
      try {
        data = await this.deps.shrink(data);
      } finally {
        cast.shrinking = false;
      }
    }
    if (!data || data.length > MAX_BASE64) return;
    try {
      const sent = await this.deps.campus.sendFrames(viaFrames.map(([deviceId, screenId]) => ({ deviceId, screenId, data: data! })));
      if (sent > 0) cast.sentInWindow = [...cast.sentInWindow.filter((at) => t - at < 5000), t];
    } catch (error) {
      log("campus.cast_frame_failed", { id: cast.info.id, error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** The source of a cast, for the console. */
  static sourceName(source: CastSource): string {
    return source.kind === "device" ? "device" : source.kind === "screenshare" ? "screenshare" : source.type;
  }
}
