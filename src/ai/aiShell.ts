import type { Alert, ApiKey, CommandRecord, Device, Person, Role, SessionUser, Sound } from "@ctos/contract";
import { HttpError } from "../auth/errors.js";
import { canSeeDevice, keyPrincipal, requireAction, requireScope } from "../auth/keyAccess.js";
import type { FleetService } from "../fleet/fleet.js";
import { faceLines, describeFaces } from "./aiFaces.js";
import { MAX_CAMERAS_PER_AI, aiIdOf, type AiSessions } from "./aiSessions.js";
import { ShellMenus } from "./shellMenus.js";
import { readParams, splitWords } from "./shellWords.js";
import type { HearingService } from "../hearing/hearingService.js";
import type { DoorService } from "../doors/doorService.js";
import type { StillGrabber } from "./stillGrabber.js";
import type { AnnouncementService } from "../announce/announcementService.js";

const RECOGNITION_ACTION = "recognition_view";
const RESULT_WAIT_MS = 8000;
const RESULT_POLL_MS = 150;
const DEFAULT_LOG_LINES = 20;
const MAX_LIST_LINES = 40;
/** What an AI says comes out in this voice, so people can tell it from the announcements of ctOS. */
const AI_SPEAKER = "monika";
/** Verbs that act on a device or look and listen through it. Ordered for a person, they need that person to be an operator. */
const OPERATOR_VERBS = new Set(["camera", "faces", "focus", "listen", "transcript", "scan", "zoom", "do", "say", "talk", "play", "silence", "stop", "hangup", "release", "log", "people", "commands", "screen"]);

export interface ShellDependencies {
  fleet: Pick<FleetService, "listDevices" | "getDevice" | "capabilities" | "submit" | "commandsFor" | "clearImage" | "playClip" | "stopAudio" | "releaseControl" | "watchVideo" | "unwatchVideo">;
  announcements: Pick<AnnouncementService, "speak" | "soundboardClip">;
  sounds: { list(): Sound[]; load(id: string): Promise<{ id: string; data: string; durationMs: number }> };
  /** The profiles as this reader may know them. */
  people: (user: ReturnType<typeof keyPrincipal>) => Person[];
  alerts: (role: Role) => Alert[];
  doors: Pick<DoorService, "list" | "canOverride" | "override">;
  sessions: AiSessions;
  grabber: StillGrabber;
  hearing: HearingService;
  waitMs?: number;
  pollMs?: number;
}

export interface ShellResult {
  ok: boolean;
  lines: string[];
  /** Devices whose camera this AI has open, their pictures are in the visual shell. */
  cameras: string[];
  opened: string[];
  current: string | null;
}

type Verb = (words: string[]) => Promise<string[]> | string[];

const HELP = [
  "Control shell of ctOS. Devices act in the real world near people.",
  "  devices                      list the devices you may use",
  "  open <device>                open a device by id or name, it becomes the current one",
  "  close [device]               close a device and its camera",
  "  status [device]              what the device reports",
  "  actions [device]             the actions it accepts, with their parameters",
  "  camera on|off [device]       watch the camera and recognise faces, pictures appear in the visual shell",
  "  listen on|off [device]       hear what is said near the device, as text",
  "  transcript [n]               the last things heard",
  "  faces [device]               who is in view, restricted when your access level does not allow the profile",
  "  menu [name]                  open a menu: main, devices, cameras, doors, actions",
  "  list                         the open menu again",
  "  select <number or name>      choose an item of the open menu",
  "  back | exit                  one menu up, or close the menu",
  "  doors                        the doors, their state and whether your clearance reaches them",
  "  door open|lock <name>        override a door",
  "  scan                         query the surroundings: devices, doors, people in view, readings",
  "  zoom <level> [device]        zoom a camera",
  "  focus <device>               choose which open camera the visual shell shows",
  "  do <action> [name=value ...] send an action, for example: do move_to forwardM=0.5",
  "  say <text>                   have the device say a text aloud",
  "  sounds                       list the sound clips",
  "  play <soundId>               play a clip on the device",
  "  silence                      stop what the device plays",
  "  stop                         stop the wheels, the head, speech and a call",
  "  hangup                       end the phone call",
  "  release                      give the device back to itself",
  "  commands [n]                 the last commands sent to the device and how they went",
  "  screen clear                 take the picture off the screen of the device",
  "  people                       list the ctZNOS profiles you may know",
  "  alerts                       list the alerts",
  "  log [n]                      the last lines of this shell",
  "  help                         this text",
];

/** The text shell an AI types into: each line is a verb and its words, answered in plain lines (decision 0020). */
export class AiShell {
  private readonly verbs: Record<string, Verb>;
  private readonly menus: ShellMenus;

  private readonly deps: ShellDependencies;

  /** With a requester the line is somebody's order: it may do what both the key and that person may (decision 0024). */
  constructor(private readonly key: ApiKey, deps: ShellDependencies, private readonly requester?: SessionUser) {
    this.deps = requester ? limitedTo(requester, deps) : deps;
    deps = this.deps;
    this.menus = new ShellMenus(key, deps, (line) => this.dispatch(line));
    this.verbs = {
      menu: (words) => this.menus.open(words[0]),
      list: () => this.menus.list(),
      select: (words) => this.menus.select(words.join(" ")),
      back: () => this.menus.back(),
      exit: () => this.menus.close(),
      doors: () => this.menus.open("doors"),
      door: (words) => this.menus.door(words[0], words.slice(1).join(" ")),
      scan: () => this.menus.scan(this.session.current),
      zoom: (words) => this.zoom(words),
      focus: (words) => this.focus(words),
      help: () => HELP,
      devices: () => this.devices(),
      open: (words) => this.open(words),
      close: (words) => this.close(words),
      status: (words) => this.status(words),
      actions: (words) => this.actions(words),
      camera: (words) => this.camera(words),
      faces: (words) => this.faces(words),
      listen: (words) => this.listen(words),
      transcript: (words) => this.transcript(words),
      do: (words) => this.act(words),
      say: (words) => this.say(words),
      talk: (words) => this.say(words),
      sounds: () => this.sounds(),
      play: (words) => this.play(words),
      silence: () => this.silence(),
      stop: () => this.act(["stop"]),
      hangup: () => this.act(["hang_up"]),
      release: () => this.release(),
      commands: (words) => this.commands(words),
      screen: (words) => this.screen(words),
      people: () => this.people(),
      alerts: () => this.alerts(),
      log: (words) => this.logLines(words),
    };
  }

  private get aiId(): string {
    return aiIdOf(this.key);
  }

  private get session() {
    return this.deps.sessions.session(this.aiId);
  }

  /** Runs one line. Everything that is typed and answered is kept for the humans who watch. */
  async run(line: string): Promise<ShellResult> {
    this.deps.sessions.record(this.aiId, "in", line);
    this.deps.hearing.touch(this.aiId);
    let lines: string[];
    let ok = true;
    try {
      lines = await this.dispatch(line);
    } catch (error) {
      ok = false;
      lines = [error instanceof HttpError || error instanceof Error ? error.message : String(error)];
      const isRefusal = error instanceof HttpError && error.status === 403;
      this.deps.sessions.warn(this.aiId, isRefusal ? "Access denied" : "Command failed", lines[0]!);
    }
    this.deps.sessions.record(this.aiId, ok ? "out" : "error", lines.join("\n"));
    return { ok, lines, cameras: [...this.session.cameras], opened: [...this.session.opened], current: this.session.current ?? null };
  }

  private async dispatch(line: string): Promise<string[]> {
    const [verb, ...words] = splitWords(line);
    if (!verb) throw new HttpError(400, "invalid_command", "Type a command, help lists them");
    const run = this.verbs[verb.toLowerCase()];
    if (!run) throw new HttpError(400, "invalid_command", `Unknown command "${verb}", help lists them`);
    if (this.requester?.role === "viewer" && OPERATOR_VERBS.has(verb.toLowerCase())) {
      throw new HttpError(403, "forbidden", `Access denied: ${this.requester.displayName} may not order "${verb.toLowerCase()}", that needs the operator role`);
    }
    return run(words);
  }

  /** Zooms a camera through the action of its device, so the same limits of the key apply. */
  private async zoom([level, name]: string[]): Promise<string[]> {
    requireScope(this.key, "devices:command");
    requireAction(this.key, "zoom");
    const wanted = Number(level);
    if (!Number.isFinite(wanted)) throw new HttpError(400, "invalid_command", "zoom <level> [device], 1 is the whole picture");
    const device = this.deviceOf(name);
    this.deps.fleet.submit(device.id, { action: "zoom", params: { level: wanted } }, keyPrincipal(this.key));
    this.session.ui.zoom = { deviceId: device.id, level: wanted, at: this.deps.sessions.timestamp() };
    this.deps.sessions.act(this.aiId, "zoom", "Camera zoom", `${device.name} x${wanted}`);
    return [`${device.name} zoomed to x${wanted}`];
  }

  /** Chooses which of the open cameras the visual shell shows. */
  private focus([name]: string[]): string[] {
    requireScope(this.key, "devices:read");
    const device = this.deviceOf(name);
    if (!this.session.cameras.has(device.id)) throw new HttpError(400, "invalid_command", `Turn the camera on first: camera on ${device.id}`);
    this.session.ui.focus = device.id;
    this.session.current = device.id;
    this.deps.sessions.act(this.aiId, "camera", "Camera select", device.name);
    return [`Looking through ${device.name}`];
  }

  private visibleDevices(): Device[] {
    return this.deps.fleet.listDevices().filter((device) => canSeeDevice(this.key, device.id));
  }

  /** An id or a name. Without one, the current device. */
  private deviceOf(word: string | undefined): Device {
    const wanted = word ?? this.session.current;
    if (!wanted) throw new HttpError(400, "invalid_command", "Name a device, or open one first");
    const found = this.visibleDevices().find((device) => device.id === wanted || device.name.toLowerCase() === wanted.toLowerCase());
    if (!found) throw new HttpError(404, "not_found", `Unknown device "${wanted}", devices lists them`);
    return found;
  }

  private devices(): string[] {
    requireScope(this.key, "devices:read");
    const devices = this.visibleDevices();
    return devices.length === 0 ? ["No device"] : devices.map((device) => `${device.id}  ${device.name}  ${device.status}`);
  }

  private open([name]: string[]): string[] {
    requireScope(this.key, "devices:read");
    const device = this.deviceOf(name);
    this.session.opened.add(device.id);
    this.session.current = device.id;
    return [`Opened ${device.name} (${device.id}), status ${device.status}. It is the current device`];
  }

  private close([name]: string[]): string[] {
    const device = this.deviceOf(name);
    this.closeCamera(device.id);
    this.deps.hearing.stop(device.id, this.aiId);
    this.session.opened.delete(device.id);
    if (this.session.current === device.id) this.session.current = [...this.session.opened].at(-1);
    return [`Closed ${device.name}`];
  }

  private status([name]: string[]): string[] {
    requireScope(this.key, "devices:read");
    return JSON.stringify(this.deviceOf(name), null, 2).split("\n");
  }

  private actions([name]: string[]): string[] {
    requireScope(this.key, "devices:read");
    const device = this.deviceOf(name);
    const capabilities = this.deps.fleet.capabilities(device.id);
    if (!capabilities) return ["The device has not reported what it can do yet"];
    return capabilities.actions
      .filter((action) => !this.key.actions || this.key.actions.includes(action.name))
      .map((action) => {
        const params = action.params.map((param) => `${param.name}${param.required ? "" : "?"}:${param.type}`).join(" ");
        return `${action.name} [${action.mode}] ${params}  ${action.description}`;
      });
  }

  private camera([mode, name]: string[]): string[] {
    requireScope(this.key, "devices:read");
    if (mode !== "on" && mode !== "off") throw new HttpError(400, "invalid_command", "camera on|off [device]");
    const device = this.deviceOf(name);
    if (mode === "off") {
      this.closeCamera(device.id);
      return [`Camera of ${device.name} off`];
    }
    if (!this.session.cameras.has(device.id) && this.session.cameras.size >= MAX_CAMERAS_PER_AI) {
      throw new HttpError(400, "invalid_command", `At most ${MAX_CAMERAS_PER_AI} cameras at once, turn one off first`);
    }
    this.deps.fleet.watchVideo(device.id, `ai:${this.aiId}`, this.key.name, `AI ${this.key.name}`);
    this.session.cameras.add(device.id);
    this.session.opened.add(device.id);
    this.deps.grabber.want(device.id);
    this.session.ui.focus = device.id;
    this.deps.sessions.act(this.aiId, "camera", "Scanning", device.name);
    const isRecognising = this.setRecognition(device.id, "on");
    return [`Camera of ${device.name} on, pictures follow in the visual shell${isRecognising ? ", faces are recognised" : ""}`];
  }

  /**
   * Starts or stops the recognition view of the device so the faces in the picture are looked up. Only when the
   * device offers it and the key may send it, otherwise the camera still works and shows no faces.
   */
  private setRecognition(deviceId: string, mode: "on" | "off"): boolean {
    const mayDo = this.key.scopes.includes("devices:command") && (!this.key.actions || this.key.actions.includes(RECOGNITION_ACTION));
    const hasAction = (this.deps.fleet.capabilities(deviceId)?.actions ?? []).some((action) => action.name === RECOGNITION_ACTION);
    if (!mayDo || !hasAction) return false;
    try {
      this.deps.fleet.submit(deviceId, { action: RECOGNITION_ACTION, params: { mode } }, keyPrincipal(this.key));
      return true;
    } catch {
      return false; // the device went away, the camera view works without faces
    }
  }

  /** Words of people near a device are more than its picture, so listening has a scope of its own. */
  private listen([mode, name]: string[]): string[] {
    requireScope(this.key, "devices:listen");
    if (mode !== "on" && mode !== "off") throw new HttpError(400, "invalid_command", "listen on|off [device]");
    const device = this.deviceOf(name);
    if (mode === "off") {
      this.deps.hearing.stop(device.id, this.aiId);
      return [`Stopped listening to ${device.name}`];
    }
    if (!this.deps.hearing.canTranscribe) throw new HttpError(503, "invalid_command", "Transcription is not set up on this server");
    const capabilities = this.deps.fleet.capabilities(device.id);
    if (!capabilities?.audio && capabilities?.protocol !== "rtsp") throw new HttpError(400, "invalid_command", `${device.name} has no microphone`);
    this.deps.hearing.listen(device.id, this.aiId);
    this.deps.sessions.act(this.aiId, "listen", "Listening", device.name);
    return [`Listening to ${device.name}, transcript shows what is said`];
  }

  private transcript([count]: string[]): string[] {
    requireScope(this.key, "devices:listen");
    if (this.deps.hearing.listenedBy(this.aiId).length === 0) throw new HttpError(400, "invalid_command", "Start listening first: listen on");
    const lines = this.deps.hearing.heardBy(this.aiId).slice(-(Number(count) || DEFAULT_LOG_LINES));
    if (lines.length === 0) return ["Nothing heard yet"];
    return lines.map((line) => `${line.at}  ${this.deps.fleet.getDevice(line.deviceId)?.name ?? line.deviceId}: ${line.text}`);
  }

  /** Who is in view, as this key may know them. */
  private faces([name]: string[]): string[] {
    requireScope(this.key, "devices:read");
    const device = this.deviceOf(name);
    if (!this.session.cameras.has(device.id)) throw new HttpError(400, "invalid_command", "Turn the camera on first: camera on");
    return faceLines(describeFaces(this.deps.sessions.marksOf(device.id), this.deps.people(keyPrincipal(this.key))));
  }

  /** Turns the stream off for this AI, the device keeps sending while somebody else watches. */
  private closeCamera(deviceId: string): void {
    if (!this.session.cameras.delete(deviceId)) return;
    this.deps.fleet.unwatchVideo(deviceId, `ai:${this.aiId}`);
    if (!this.deps.sessions.hasCamera(deviceId)) this.setRecognition(deviceId, "off");
    if (!this.deps.sessions.hasCamera(deviceId)) this.deps.grabber.release(deviceId);
    this.deps.sessions.dropFrameIfUnused(deviceId);
  }

  private async act([action, ...rest]: string[]): Promise<string[]> {
    requireScope(this.key, "devices:command");
    if (!action) throw new HttpError(400, "invalid_command", "do <action> [name=value ...]");
    requireAction(this.key, action);
    const device = this.deviceOf(undefined);
    const record = this.deps.fleet.submit(device.id, { action, params: readParams(rest) }, keyPrincipal(this.key));
    this.deps.sessions.act(this.aiId, "command", "Device command", `${action} on ${device.name}`);
    return [await this.describeResult(device, record)];
  }

  /** Waits for the device to say how an order went, which a direct control does not. */
  private async describeResult(device: Device, sent: CommandRecord): Promise<string> {
    const deadline = Date.now() + (this.deps.waitMs ?? RESULT_WAIT_MS);
    let record = sent;
    // "running" is not an end either: answering then hid the failures a robot reports a moment later.
    while ((record.status === "accepted" || record.status === "running") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, this.deps.pollMs ?? RESULT_POLL_MS));
      record = this.deps.fleet.commandsFor(device.id).find((command) => command.id === sent.id) ?? record;
    }
    const detail = record.message ? `: ${record.message}` : "";
    return `${record.action} on ${device.name}: ${record.status}${detail}`;
  }

  private say(words: string[]): string[] {
    requireScope(this.key, "devices:announce");
    const text = words.join(" ").trim();
    if (!text) throw new HttpError(400, "invalid_command", "say <text>");
    const device = this.deviceOf(undefined);
    this.deps.announcements.speak(device.id, text, keyPrincipal(this.key), AI_SPEAKER);
    this.deps.sessions.act(this.aiId, "voice", "Speaking", text);
    return [`${device.name} says: ${text}`];
  }

  private sounds(): string[] {
    requireScope(this.key, "sounds:read");
    const sounds = this.deps.sounds.list();
    return sounds.length === 0 ? ["No sound clip"] : sounds.map((sound) => `${sound.id}  ${sound.name}  ${Math.round(sound.durationMs / 1000)} s`);
  }

  private async play([soundId]: string[]): Promise<string[]> {
    requireScope(this.key, "sounds:play");
    if (!soundId) throw new HttpError(400, "invalid_command", "play <soundId>");
    const device = this.deviceOf(undefined);
    const clip = this.deps.announcements.soundboardClip(device.id, await this.deps.sounds.load(soundId));
    this.deps.fleet.playClip(device.id, clip, keyPrincipal(this.key));
    this.deps.sessions.act(this.aiId, "voice", "Playing sound", device.name);
    return [`Playing ${soundId} on ${device.name}`];
  }

  private silence(): string[] {
    requireScope(this.key, "sounds:play");
    const device = this.deviceOf(undefined);
    this.deps.fleet.stopAudio(device.id, keyPrincipal(this.key));
    return [`Sound of ${device.name} stopped`];
  }

  private release(): string[] {
    requireScope(this.key, "devices:command");
    const device = this.deviceOf(undefined);
    this.deps.fleet.releaseControl(device.id, keyPrincipal(this.key));
    return [`${device.name} is its own again`];
  }

  private commands([count]: string[]): string[] {
    requireScope(this.key, "devices:read");
    const records = this.deps.fleet.commandsFor(this.deviceOf(undefined).id).slice(0, Math.min(Number(count) || 5, MAX_LIST_LINES));
    if (records.length === 0) return ["No command yet"];
    return records.map((record) => `${record.action}  ${record.status}${record.message ? `: ${record.message}` : ""}`);
  }

  private screen([verb]: string[]): string[] {
    requireScope(this.key, "devices:screen");
    if (verb !== "clear") throw new HttpError(400, "invalid_command", "screen clear");
    const device = this.deviceOf(undefined);
    this.deps.fleet.clearImage(device.id, keyPrincipal(this.key));
    return [`Screen of ${device.name} cleared`];
  }

  private people(): string[] {
    requireScope(this.key, "people:read");
    return this.deps.people(keyPrincipal(this.key)).slice(0, MAX_LIST_LINES).map((person) => {
      const title = person.title ? `, ${person.title}` : "";
      return person.restricted ? `${person.id}  Restricted` : `${person.id}  ${person.name}${title}  ${person.role}`;
    });
  }

  private alerts(): string[] {
    requireScope(this.key, "alerts:read");
    return this.deps.alerts(keyPrincipal(this.key).role).slice(0, MAX_LIST_LINES).map((alert) => `${alert.at}  ${alert.severity}  ${alert.text}`);
  }

  private logLines([count]: string[]): string[] {
    const wanted = Math.min(Number(count) || DEFAULT_LOG_LINES, this.session.log.length);
    return this.deps.sessions.logAfter(this.aiId, 0, wanted).map((entry) => `${entry.kind}  ${entry.text.split("\n")[0]}`);
  }
}

/**
 * The dependencies as far as one person reaches: a door opens only when the clearance of the key and of the
 * person both cover it, and profiles and alerts are the ones both may read.
 */
function limitedTo(requester: SessionUser, deps: ShellDependencies): ShellDependencies {
  const { doors, people, alerts } = deps;
  return {
    ...deps,
    doors: {
      list: () => doors.list(),
      canOverride: (user, door) => doors.canOverride(user, door) && doors.canOverride(requester, door),
      override: async (doorId, state, user) => {
        const door = doors.list().find((candidate) => candidate.id === doorId);
        if (door && !doors.canOverride(requester, door)) {
          throw new HttpError(403, "forbidden", `Access denied: the clearance of ${requester.displayName} does not reach ${door.name}`);
        }
        return doors.override(doorId, state, user);
      },
    },
    people: (user) => {
      const known = new Map(people(requester).map((person) => [person.id, person]));
      return people(user).flatMap((person) => {
        const theirs = known.get(person.id);
        if (!theirs) return [];
        return [theirs.restricted ? theirs : person];
      });
    },
    alerts: (role) => (requester.role === "viewer" ? [] : alerts(role)),
  };
}

/** For a key that was revoked: its cameras stop at once, whatever it had open. */
export function closeAllCameras(aiId: string, deps: Pick<ShellDependencies, "fleet" | "sessions" | "grabber" | "hearing">): void {
  deps.hearing.stopAll(aiId);
  const session = deps.sessions.session(aiId);
  for (const deviceId of [...session.cameras]) {
    session.cameras.delete(deviceId);
    deps.fleet.unwatchVideo(deviceId, `ai:${aiId}`);
    if (!deps.sessions.hasCamera(deviceId)) deps.grabber.release(deviceId);
    deps.sessions.dropFrameIfUnused(deviceId);
  }
}
