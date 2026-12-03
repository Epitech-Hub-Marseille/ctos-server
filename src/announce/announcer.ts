import type { DeviceActivity } from "../fleet/fleet.js";
import { sentences } from "./sentences.js";

/** The same person controlling or watching again within this time is not news. */
export const SAME_PERSON_QUIET_MS = 10 * 60_000;
/** Repeats of the other lines, for example a switch pressed twice. */
export const REPEAT_QUIET_MS = 60_000;
export const ENROLMENT_QUIET_MS = 30_000;
/** Driving again after standing still this long is announced again. */
export const MOVEMENT_QUIET_MS = 30_000;
/** A drive that takes control is already covered by the line saying so. */
const OVERRIDE_COVERS_MS = 10_000;

export interface Announcement {
  sentence: string;
  /** Opens with the buzz: somebody takes control, or something went wrong. */
  isImportant: boolean;
}

const ordinary = (sentence: string): Announcement => ({ sentence, isImportant: false });
const important = (sentence: string): Announcement => ({ sentence, isImportant: true });

/** Decides what a device says about what happens to it, holding back repeats. */
export class Announcer {
  /** When each thing was last said or seen again, by key. */
  private readonly heard = new Map<string, number>();

  constructor(
    private readonly now: () => number,
    private readonly nameOfPerson: (personId: string) => string | undefined,
  ) {}

  /** What to say, or null to stay silent. */
  announcementFor(activity: DeviceActivity): Announcement | null {
    const { deviceId } = activity;
    switch (activity.kind) {
      case "override":
        return this.announcementForOverride(activity);
      case "movement":
        return this.announcementForMovement(activity);
      case "released":
        // Control is released after half a minute of silence and taken again by the next command.
        this.heard.set(`control ${deviceId} ${activity.actor}`, this.now());
        return null;
      case "observation":
        if (this.isRecent(`control ${deviceId} ${activity.actor}`, SAME_PERSON_QUIET_MS)) return null;
        return this.unlessRecent(`watch ${deviceId} ${activity.actor}`, SAME_PERSON_QUIET_MS, ordinary(sentences.observation(activity.actor)));
      case "enrolment":
        return this.unlessRecent(`enrol ${deviceId} ${activity.subject}`, ENROLMENT_QUIET_MS, ordinary(sentences.enrolment(activity.actor, activity.subject)));
      case "command":
        return this.announcementForCommand(activity);
      case "failure":
        return this.unlessRecent(`failure ${deviceId} ${activity.label}`, REPEAT_QUIET_MS, important(sentences.failure(activity.label, activity.reason)));
    }
  }

  private announcementForOverride({ deviceId, actor, role }: Extract<DeviceActivity, { kind: "override" }>): Announcement | null {
    const announcement = this.unlessRecent(`control ${deviceId} ${actor}`, SAME_PERSON_QUIET_MS, important(sentences.override(actor, role)));
    if (announcement) this.heard.set(`taken ${deviceId} ${actor}`, this.now());
    return announcement;
  }

  /** Asking refreshes the quiet time, so one long drive is announced once, at its start. */
  private announcementForMovement({ deviceId, actor }: Extract<DeviceActivity, { kind: "movement" }>): Announcement | null {
    const announcement = this.unlessRecent(`moving ${deviceId} ${actor}`, MOVEMENT_QUIET_MS, important(sentences.movement(actor)));
    return this.isRecent(`taken ${deviceId} ${actor}`, OVERRIDE_COVERS_MS) ? null : announcement;
  }

  private announcementForCommand({ deviceId, action, params }: Extract<DeviceActivity, { kind: "command" }>): Announcement | null {
    const sentence = this.commandLine(action, params);
    return sentence ? this.unlessRecent(`${deviceId} ${sentence}`, REPEAT_QUIET_MS, ordinary(sentence)) : null;
  }

  private commandLine(action: string, params: Record<string, string | number | boolean>): string | null {
    if (action === "follow_person") {
      const person = this.nameOfPerson(String(params.personId));
      return person ? sentences.following(person) : null;
    }
    if (action === "recognition_view" && params.mode === "on") return sentences.recognition();
    if (action === "return_to_base") return sentences.returning();
    return null;
  }

  private unlessRecent(key: string, quietMs: number, announcement: Announcement): Announcement | null {
    const isRepeat = this.isRecent(key, quietMs);
    this.heard.set(key, this.now());
    return isRepeat ? null : announcement;
  }

  private isRecent(key: string, quietMs: number): boolean {
    const at = this.heard.get(key);
    return at !== undefined && this.now() - at < quietMs;
  }
}
