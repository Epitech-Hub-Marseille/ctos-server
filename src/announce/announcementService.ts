import type { AnnouncementRequest, SessionUser } from "@ctos/contract";
import { HttpError } from "../auth/errors.js";
import type { DeviceActivity, FleetService } from "../fleet/fleet.js";
import { log } from "../log.js";
import { Announcer, type Announcement } from "./announcer.js";
import { atVolume, onAir } from "./radio.js";
import { sentences, typed } from "./sentences.js";
import { DeviceVolumes, type VolumeChannel, type Volumes } from "./deviceVolumes.js";
import type { Voice } from "./voice.js";

/** Overrides of the same thing within this time are said once. */
const EXTERNAL_QUIET_MS = 20_000;

/** Has devices announce aloud what overrides them. */
export class AnnouncementService {
  private readonly announcer: Announcer;
  /** The last announcement on its way to each device, so that they arrive in order. */
  private readonly queues = new Map<string, Promise<void>>();
  private readonly external = new Map<string, number>();

  /**
   * @param voice null when no speech service is set up, then nothing is announced
   * @param deviceVolumes how loud each kind of sound is on each device
   */
  constructor(
    private readonly fleet: FleetService,
    nameOfPerson: (personId: string) => string | undefined,
    private readonly voice: Voice | null,
    private readonly now: () => number = Date.now,
    private readonly deviceVolumes = DeviceVolumes.inMemory(),
  ) {
    this.announcer = new Announcer(now, nameOfPerson);
    fleet.onActivity((activity) => this.onActivity(activity));
  }

  /** Announces an override of another system. Returns how many devices it was sent to. Throws HttpError. */
  announce(request: AnnouncementRequest, user: Pick<SessionUser, "username" | "displayName">): number {
    if (!this.voice) throw new HttpError(503, "invalid_command", "Announcements are not set up on this server");
    const targets = request.deviceId ? [request.deviceId] : this.fleet.listDevices().map((device) => device.id);
    const devices = targets.filter((deviceId) => this.fleet.canAnnounce(deviceId));
    if (request.deviceId && devices.length === 0) {
      throw new HttpError(409, "device_offline", `Device "${request.deviceId}" is offline or cannot announce`);
    }
    const sentence = sentences.external(request.kind, user.displayName, request.subject);
    log("announcement.requested", { actor: user.username, kind: request.kind, deviceId: request.deviceId ?? "all" });
    const isRepeat = this.now() - (this.external.get(`${request.deviceId} ${sentence}`) ?? -Infinity) < EXTERNAL_QUIET_MS;
    if (isRepeat) return 0;
    this.external.set(`${request.deviceId} ${sentence}`, this.now());
    devices.forEach((deviceId) => this.say(deviceId, { sentence, isImportant: true }));
    return devices.length;
  }

  /**
   * Says a typed text on one device, in the announcer voice unless another speaker is named. Takes control.
   * Throws HttpError.
   */
  speak(deviceId: string, text: string, user: Pick<SessionUser, "username" | "displayName" | "role">, speaker?: string): void {
    if (!this.voice) throw new HttpError(503, "invalid_command", "Announcements are not set up on this server");
    if (!this.fleet.canAnnounce(deviceId)) throw new HttpError(409, "device_offline", `Device "${deviceId}" is offline or cannot announce`);
    const sentence = typed(text);
    if (!sentence) throw new HttpError(400, "invalid_command", "There is nothing to say in this text");
    this.fleet.takeControl(deviceId, user); // first, so that taking control is announced before the text
    log("announcement.typed", { actor: user.username, deviceId }); // never the text
    this.say(deviceId, { sentence, isImportant: false }, speaker);
  }

  /** What a typed text would sound like on a device, without sending it to any. Throws HttpError. */
  async preview(text: string, speaker?: string): Promise<Buffer> {
    if (!this.voice) throw new HttpError(503, "invalid_command", "Announcements are not set up on this server");
    const sentence = typed(text);
    if (!sentence) throw new HttpError(400, "invalid_command", "There is nothing to say in this text");
    return onAir(await this.voice(sentence, speaker), false);
  }

  /** Resolves once everything asked for so far was sent. */
  async settled(): Promise<void> {
    await Promise.all(this.queues.values());
  }

  volumes(deviceId: string): Volumes {
    return this.deviceVolumes.get(deviceId);
  }

  /** Throws HttpError for a device that does not exist. */
  async setVolumes(deviceId: string, changes: Partial<Volumes>, actor: string): Promise<void> {
    if (!this.fleet.listDevices().some((device) => device.id === deviceId)) {
      throw new HttpError(404, "not_found", `There is no device "${deviceId}"`);
    }
    await this.deviceVolumes.set(deviceId, changes);
    log("announcement.volume", { actor, deviceId, ...changes });
  }

  /** A sound of the soundboard, at the volume the device has for those. */
  soundboardClip<T extends { data: string }>(deviceId: string, clip: T): T {
    const sound = atVolume(Buffer.from(clip.data, "base64"), this.deviceVolumes.get(deviceId).soundboard);
    return { ...clip, data: sound.toString("base64") };
  }

  private asPlayed(deviceId: string, speech: Buffer, isImportant: boolean, speaker: string | undefined): Buffer {
    const channel: VolumeChannel = speaker ? "monika" : isImportant ? "critical" : "normal";
    return atVolume(onAir(speech, isImportant), this.deviceVolumes.get(deviceId)[channel]);
  }

  private onActivity(activity: DeviceActivity): void {
    if (!this.voice || !this.fleet.canAnnounce(activity.deviceId)) return;
    const announcement = this.announcer.announcementFor(activity);
    if (announcement) this.say(activity.deviceId, announcement);
  }

  private say(deviceId: string, { sentence, isImportant }: Announcement, speaker?: string): void {
    // Named speakers get the radio effect too: sent unprocessed, they are suspected of upsetting the audio of the Buddy.
    const synthesis = this.voice!(sentence, speaker).then((speech) => this.asPlayed(deviceId, speech, isImportant, speaker));
    const previous = this.queues.get(deviceId) ?? Promise.resolve();
    const sent = Promise.all([synthesis, previous])
      .then(([sound]) => this.fleet.sendAnnouncement(deviceId, sound.toString("base64")))
      // An announcement that cannot be made must not stop what it announces.
      .catch((error: unknown) => log("announcement.failed", { deviceId, cause: error instanceof Error ? error.message : String(error) }));
    this.queues.set(deviceId, sent);
  }
}
