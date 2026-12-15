import type { AiSessionSummary, ApiKey } from "@ctos/contract";
import { FACES_FRESH_MS, type FaceMark } from "./aiFaces.js";

/** The most lines of communication kept for an AI, the oldest go first. */
const MAX_LOG_ENTRIES = 500;
export const MAX_CAMERAS_PER_AI = 4;

/** in: what the AI typed. out: what the shell answered. api: another call made with its key. */
export type AiLogKind = "in" | "out" | "error" | "api";

export interface AiLogEntry {
  seq: number;
  at: string;
  kind: AiLogKind;
  text: string;
}

export interface AiFrame {
  deviceId: string;
  /** JPEG, base64. */
  jpeg: string;
  capturedAt: string;
}

export interface MenuItem {
  /** What choosing it does, understood by the shell. */
  value: string;
  label: string;
  tag?: string;
  /** The tag is a refusal or a warning. */
  isAlert?: boolean;
}

export interface AiMenu {
  /** Which menu it is: main, devices, cameras, doors, door or actions. */
  name: string;
  title: string;
  items: MenuItem[];
  /** Index of the item chosen last, to light it up for the people watching. */
  chosen?: number;
  /** The door of a door menu. */
  target?: string;
}

/** What the visual shell shows of what the AI does, besides pictures and faces. Times are ISO 8601. */
export interface AiUiState {
  menu?: AiMenu;
  /** The thing being done now, shown in the status block. */
  activity?: { kind: string; title: string; detail: string; at: string };
  /** When each kind of activity was last used, so the view shows only those used lately. */
  used?: Record<string, string>;
  warning?: { title: string; text: string; at: string };
  scan?: { rows: { label: string; value: string }[]; at: string };
  zoom?: { deviceId: string; level: number; at: string };
  doors?: { name: string; state: string; hasAccess: boolean; at: string }[];
  /** Camera the view should show. */
  focus?: string;
  /** The minimap of the building, on when the AI or a person turned it on. The level is the one asked for, else the one of the robot. */
  map?: { on: boolean; levelId?: string };
}

/** An AI that did nothing for this long is shown as idle. */
export const ONLINE_WITHIN_MS = 2 * 60_000;

interface Session {
  lastActivityAt?: number;
  opened: Set<string>;
  current?: string;
  cameras: Set<string>;
  ui: AiUiState;
  log: AiLogEntry[];
  seq: number;
}

/**
 * What each AI has open and has said, by the id of its key (decision 0020). Kept in memory: the shell
 * is a live view, and what happened is also in the server log of every call.
 */
export class AiSessions {
  private readonly sessions = new Map<string, Session>();
  private readonly frames = new Map<string, AiFrame>();
  private readonly marks = new Map<string, { at: number; faces: FaceMark[] }>();
  private readonly listeners = new Set<(aiId: string, entry: AiLogEntry) => void>();

  constructor(private readonly now: () => number = Date.now) {}

  session(aiId: string): Session {
    let found = this.sessions.get(aiId);
    if (!found) {
      found = { opened: new Set(), cameras: new Set(), log: [], seq: 0, ui: {} };
      this.sessions.set(aiId, found);
    }
    return found;
  }

  /** Everyone that has a camera open somewhere, to know which devices to decode. */
  devicesWithCamera(): Set<string> {
    return new Set([...this.sessions.values()].flatMap((session) => [...session.cameras]));
  }

  hasCamera(deviceId: string): boolean {
    return [...this.sessions.values()].some((session) => session.cameras.has(deviceId));
  }

  record(aiId: string, kind: AiLogKind, text: string): AiLogEntry {
    const session = this.session(aiId);
    const entry = { seq: ++session.seq, at: new Date(this.now()).toISOString(), kind, text };
    session.log.push(entry);
    session.lastActivityAt = this.now();
    if (session.log.length > MAX_LOG_ENTRIES) session.log.shift();
    this.listeners.forEach((listener) => listener(aiId, entry));
    return entry;
  }

  /** Sets what the AI is doing now. */
  act(aiId: string, kind: string, title: string, detail: string): void {
    const at = new Date(this.now()).toISOString();
    const ui = this.session(aiId).ui;
    ui.activity = { kind, title, detail, at };
    ui.used = { ...ui.used, [kind]: at };
  }

  warn(aiId: string, title: string, text: string): void {
    this.session(aiId).ui.warning = { title, text, at: new Date(this.now()).toISOString() };
  }

  timestamp(): string {
    return new Date(this.now()).toISOString();
  }

  /** What the admins see of an AI: whether it acted lately, and what it has open. */
  summary(aiId: string, deviceName: (id: string) => string | undefined): Pick<AiSessionSummary, "isOnline" | "lastActivityAt" | "openedDevices" | "cameras" | "lastCommand" | "lines"> {
    const session = this.session(aiId);
    const lastCommand = [...session.log].reverse().find((entry) => entry.kind === "in")?.text;
    return {
      isOnline: session.lastActivityAt !== undefined && this.now() - session.lastActivityAt < ONLINE_WITHIN_MS,
      ...(session.lastActivityAt ? { lastActivityAt: new Date(session.lastActivityAt).toISOString() } : {}),
      openedDevices: [...session.opened].map((id) => ({ id, name: deviceName(id) ?? id })),
      cameras: [...session.cameras],
      ...(lastCommand ? { lastCommand } : {}),
      lines: session.log.length,
    };
  }

  /** Entries after one already seen, oldest first. */
  logAfter(aiId: string, afterSeq = 0, limit = MAX_LOG_ENTRIES): AiLogEntry[] {
    return this.session(aiId).log.filter((entry) => entry.seq > afterSeq).slice(-limit);
  }

  putFrame(deviceId: string, jpeg: string): void {
    this.frames.set(deviceId, { deviceId, jpeg, capturedAt: new Date(this.now()).toISOString() });
  }

  /** The latest picture of each camera this AI has open, those that have none yet are left out. */
  framesOf(aiId: string): AiFrame[] {
    return [...this.session(aiId).cameras].flatMap((deviceId) => this.frames.get(deviceId) ?? []);
  }

  dropFrameIfUnused(deviceId: string): void {
    if (this.hasCamera(deviceId)) return;
    this.frames.delete(deviceId);
    this.marks.delete(deviceId);
  }

  /** Where the faces of the last recognised picture of a device are, kept for the devices an AI watches. */
  putMarks(deviceId: string, faces: FaceMark[]): void {
    if (this.hasCamera(deviceId)) this.marks.set(deviceId, { at: this.now(), faces });
  }

  /** The faces in view now: older answers are dropped, since the person has left the picture. */
  marksOf(deviceId: string): FaceMark[] {
    const found = this.marks.get(deviceId);
    return found && this.now() - found.at < FACES_FRESH_MS ? found.faces : [];
  }

  /** For the humanified view: told of each new entry. */
  onEntry(listener: (aiId: string, entry: AiLogEntry) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

/** The id an AI goes by is the id of its key. */
export const aiIdOf = (key: Pick<ApiKey, "id">): string => key.id;
