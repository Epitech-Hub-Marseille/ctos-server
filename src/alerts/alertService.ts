import { randomUUID } from "node:crypto";
import type { Alert, AnnouncementKind, AnnouncementRequest, Role } from "@ctos/contract";
import type { Collection, Database } from "../db/database.js";
import type { DeviceActivity, FleetService } from "../fleet/fleet.js";
import { log } from "../log.js";

const MAX_ALERTS = 200;
const LOW_BATTERY_PERCENT = 20;
/** A system repeating the same override within this time is written once. */
const REPEAT_QUIET_MS = 20_000;

const OVERRIDES: Record<AnnouncementKind, { label: string; severity: Alert["severity"] }> = {
  door_override: { label: "Door override", severity: "warning" },
  system_override: { label: "System override", severity: "warning" },
  lockdown: { label: "Lockdown", severity: "critical" },
  security_alert: { label: "Security alert", severity: "critical" },
};

type NewAlert = Omit<Alert, "id" | "at">;

/** Writes down what is worth a look on the dashboard, and tells open consoles. */
export class AlertService {
  private readonly lowBattery = new Set<string>();

  private constructor(
    private readonly collection: Collection<Alert>,
    /** Oldest first. */
    private alerts: Alert[],
    private readonly fleet: FleetService,
    private readonly now: () => number,
  ) {}

  static async load(database: Database, fleet: FleetService, now: () => number = Date.now): Promise<AlertService> {
    const collection = database.collection<Alert>("alerts");
    const alerts = (await collection.all()).sort((a, b) => a.at.localeCompare(b.at));
    const service = new AlertService(collection, alerts, fleet, now);
    fleet.onActivity((activity) => service.onActivity(activity));
    fleet.onConnectionChange((deviceId, isConnected) => service.onConnection(deviceId, isConnected));
    fleet.subscribe((message) => {
      if (message.type === "telemetry") service.onBattery(message.sample.deviceId, message.sample.batteryPercent);
    });
    return service;
  }

  /** Newest first. Viewers do not see people. */
  list(role: Role): Alert[] {
    return this.alerts.filter((alert) => role !== "viewer" || alert.category !== "people").reverse();
  }

  /** An override of another system, such as a door, whether or not a device could announce it. */
  recordOverride({ kind, subject, deviceId }: AnnouncementRequest, actor: string): void {
    const { label, severity } = OVERRIDES[kind];
    const text = `${label}${subject ? `: ${subject}` : ""}, by ${actor}`;
    const isRepeat = this.alerts.some((alert) => alert.text === text && this.now() - Date.parse(alert.at) < REPEAT_QUIET_MS);
    if (!isRepeat) this.add({ category: "override", severity, text, deviceId });
  }

  /** Something about a person's own profile. Viewers do not see it. */
  recordPeople(text: string, severity: Alert["severity"]): void {
    this.add({ category: "people", severity, text });
  }

  private onActivity(activity: DeviceActivity): void {
    const { deviceId } = activity;
    const device = this.nameOf(deviceId);
    const robot = (severity: Alert["severity"], text: string) => this.add({ category: "robot", severity, text, deviceId });
    switch (activity.kind) {
      case "override":
        return this.add({ category: "override", severity: "warning", text: `${activity.actor} took control of ${device}`, deviceId });
      case "released":
        return robot("info", `${activity.actor} released ${device}`);
      case "observation":
        return robot("info", `${activity.actor} is watching the camera of ${device}`);
      case "enrolment":
        return this.add({ category: "people", severity: "info", text: `${activity.actor} asked ${activity.subject} to enrol on ${device}`, deviceId });
      case "failure":
        return robot("warning", `${device} could not ${activity.label.toLowerCase()}${activity.reason ? `: ${activity.reason}` : ""}`);
      case "command":
        if (activity.action === "return_to_base") robot("info", `${device} is returning to its base`);
        if (activity.action === "follow_person") robot("warning", `${device} started following a person`);
        return;
      case "movement":
        return; // covered by the take over of control
    }
  }

  private onConnection(deviceId: string, isConnected: boolean): void {
    const device = this.nameOf(deviceId);
    this.add({ category: "robot", severity: isConnected ? "info" : "warning", text: `${device} ${isConnected ? "connected" : "lost its connection"}`, deviceId });
  }

  private onBattery(deviceId: string, percent: number): void {
    if (percent >= LOW_BATTERY_PERCENT) return void this.lowBattery.delete(deviceId);
    if (this.lowBattery.has(deviceId)) return;
    this.lowBattery.add(deviceId);
    this.add({ category: "robot", severity: "warning", text: `${this.nameOf(deviceId)} battery is at ${percent}%`, deviceId });
  }

  private nameOf(deviceId: string): string {
    return this.fleet.getDevice(deviceId)?.name ?? deviceId;
  }

  private add(fields: NewAlert): void {
    const alert: Alert = { id: randomUUID(), at: new Date(this.now()).toISOString(), ...fields };
    this.alerts.push(alert);
    const dropped = this.alerts.splice(0, Math.max(0, this.alerts.length - MAX_ALERTS));
    this.fleet.announce({ type: "alert", alert });
    // The dashboard must not stop what it reports on, so a failing write is only logged.
    Promise.all([this.collection.put(alert.id, alert), ...dropped.map((old) => this.collection.delete(old.id))])
      .catch((error: unknown) => log("database.error", { cause: error instanceof Error ? error.message : String(error) }));
  }
}
