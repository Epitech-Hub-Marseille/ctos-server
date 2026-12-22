import type { AnnouncementRequest, SessionUser } from "@ctos/contract";
import { HttpError } from "../auth/errors.js";
import type { DeviceActivity, FleetService } from "../fleet/fleet.js";
import { log } from "../log.js";
import { Announcer, type Announcement } from "./announcer.js";
import { cameraSound, type CameraSound } from "./cameraSounds.js";
import { toPcm } from "./dsp.js";
import { atVolume, onAir } from "./radio.js";
import { ChimeSettings, type ChimeChoice } from "./chimeSettings.js";
import { CHIMES, chimeSound, isChime, LEGACY_CHIME, NO_CHIME, type ChimeSlot } from "./chimes.js";
import { sentences, typed } from "./sentences.js";
import { DeviceVolumes, type VolumeChannel, type Volumes } from "./deviceVolumes.js";
import type { Voice } from "./voice.js";

/** Overrides of the same thing within this time are said once. */
const EXTERNAL_QUIET_MS = 20_000;
/** An agent flicking a camera on and off is signalled once in this time. */
const CAMERA_BEEP_QUIET_MS = 3_000;

/** Has devices announce aloud what overrides them. */
/** 16 kHz, 16 bit, mono PCM in the header of a WAV file. */
export function wavOf(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16_000, 24);
  header.writeUInt32LE(32_000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export class AnnouncementService {
  private readonly announcer: Announcer;
  /** The last announcement on its way to each device, so that they arrive in order. */
  private readonly queues = new Map<string, Promise<void>>();
  private readonly external = new Map<string, number>();
  private readonly lastCameraBeep = new Map<string, number>();

  /**
   * @param voice null when no speech service is set up, then nothing is announced
   * @param deviceVolumes how loud each kind of sound is on each device
   * @param cameraSoundName which sound tells that an AI agent opened a camera
   */
  constructor(
    private readonly fleet: FleetService,
    nameOfPerson: (personId: string) => string | undefined,
    private readonly voice: Voice | null,
    private readonly now: () => number = Date.now,
    private readonly deviceVolumes = DeviceVolumes.inMemory(),
    private readonly cameraSoundName: CameraSound = "blip-tone",
    private readonly chimeSettings = ChimeSettings.inMemory(),
  ) {
    this.announcer = new Announcer(now, nameOfPerson);
    fleet.onActivity((activity) => this.onActivity(activity));
  }

  /** Announces an override of another system. Returns how many devices it was sent to. Throws HttpError. */
  /** Says a sentence on every robot that can, as an important announcement. For the emergencies. */
  announceToAll(sentence: string, slot: "notice" | "emergency" = "emergency"): void {
    if (!this.voice) return;
    this.fleet.listDevices().filter((device) => this.fleet.canAnnounce(device.id))
      .forEach((device) => this.say(device.id, { sentence, isImportant: true }, undefined, slot));
  }

  /**
   * A sentence as it is put on air for a robot, with the chime of its slot, as a 16 kHz mono WAV file. Null without a voice. For what
   * is said on the campus, where the speakers are not robots (decision 0030).
   */
  async spokenWav(sentence: string, isImportant: boolean, slot: "notice" | "emergency"): Promise<Buffer | null> {
    if (!this.voice) return null;
    const speech = await this.voice(sentence);
    const id = this.chimeSettings.get()[slot];
    const chime = id === LEGACY_CHIME ? undefined : id === NO_CHIME ? "none" : chimeSound(id) ?? undefined;
    return wavOf(onAir(speech, isImportant, chime));
  }

  /** The chimes to choose from and the choice for each kind of announcement. */
  chimes(): { chimes: typeof CHIMES; chosen: ChimeChoice } {
    return { chimes: CHIMES, chosen: this.chimeSettings.get() };
  }

  /** Throws HttpError for a chime that does not exist. */
  async setChimes(changes: Partial<ChimeChoice>, actor: string): Promise<void> {
    for (const id of Object.values(changes)) {
      if (!isChime(id)) throw new HttpError(404, "not_found", `There is no chime "${id}"`);
    }
    await this.chimeSettings.set(changes);
    log("announcement.chimes", { actor, ...changes });
  }

  /** A chime at the level it is played, for the console to preview. Null for no chime and for the old sound. */
  previewChime(id: string): Buffer | null {
    if (!isChime(id)) throw new HttpError(404, "not_found", `There is no chime "${id}"`);
    const chime = chimeSound(id);
    return chime ? toPcm(chime.samples) : null;
  }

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

  private asPlayed(deviceId: string, speech: Buffer, isImportant: boolean, speaker: string | undefined, slot: ChimeSlot): Buffer {
    const channel: VolumeChannel = speaker ? "monika" : isImportant ? "critical" : "normal";
    const id = this.chimeSettings.get()[slot];
    const chime = id === LEGACY_CHIME ? undefined : id === NO_CHIME ? "none" : chimeSound(id) ?? undefined;
    return atVolume(onAir(speech, isImportant, chime), this.deviceVolumes.get(deviceId)[channel]);
  }

  /**
   * Agents are trusted with the site, so what they do is not announced aloud: the device shows a
   * pin for their control, and a camera they open gets a short sound. A person gets the full announcement.
   */
  private onActivity(activity: DeviceActivity): void {
    if (!this.fleet.canAnnounce(activity.deviceId)) return;
    const isAgentActivity = (activity.kind === "override" || activity.kind === "observation" || activity.kind === "movement") && activity.isAgent;
    if (isAgentActivity) {
      if (activity.kind === "observation") this.signalCamera(activity.deviceId);
      return;
    }
    if (!this.voice) return;
    const announcement = this.announcer.announcementFor(activity);
    if (announcement) this.say(activity.deviceId, announcement);
  }

  private signalCamera(deviceId: string): void {
    const isRepeat = this.now() - (this.lastCameraBeep.get(deviceId) ?? -Infinity) < CAMERA_BEEP_QUIET_MS;
    if (isRepeat) return;
    this.lastCameraBeep.set(deviceId, this.now());
    const sound = atVolume(toPcm(cameraSound(this.cameraSoundName)), this.deviceVolumes.get(deviceId).normal);
    this.enqueue(deviceId, Promise.resolve(sound));
  }

  private say(deviceId: string, { sentence, isImportant }: Announcement, speaker?: string, kind?: "notice" | "emergency"): void {
    const slot: ChimeSlot = kind ?? (isImportant ? "critical" : "normal");
    // Named speakers get the radio effect too: sent unprocessed, they are suspected of upsetting the audio of the Buddy.
    const synthesis = this.voice!(sentence, speaker).then((speech) => this.asPlayed(deviceId, speech, isImportant, speaker, slot));
    this.enqueue(deviceId, synthesis);
  }

  private enqueue(deviceId: string, synthesis: Promise<Buffer>): void {
    const previous = this.queues.get(deviceId) ?? Promise.resolve();
    const sent = Promise.all([synthesis, previous])
      .then(([sound]) => this.fleet.sendAnnouncement(deviceId, sound.toString("base64")))
      // An announcement that cannot be made must not stop what it announces.
      .catch((error: unknown) => log("announcement.failed", { deviceId, cause: error instanceof Error ? error.message : String(error) }));
    this.queues.set(deviceId, sent);
  }
}
