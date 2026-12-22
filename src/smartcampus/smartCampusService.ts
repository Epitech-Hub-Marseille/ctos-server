import type {
  CampusBuilding, CampusBuildingTie, CampusDevice, CampusDrawRequest, CampusEmergency, CampusEmergencyKind, CampusRestartRequest,
  CampusRoom, CampusScreenRequest, CampusSnapshot, CampusStatus, SessionUser,
} from "@ctos/contract";
import { HttpError } from "../auth/errors.js";
import type { Collection, Database } from "../db/database.js";
import type { EmergencyService } from "../emergency/emergencyService.js";
import { log } from "../log.js";
import { SmartCampusClient } from "./smartCampusClient.js";

/** Marks a campus device, so its id cannot be taken for the id of a ctOS device. */
export const CAMPUS_ID_PREFIX = "sc:";

interface TieRecord extends CampusBuildingTie {
  buildingId: string;
}

/** The link made from the console. Like the other secrets of the server it lives in its database and is never sent back out. */
interface StoredLink {
  url: string;
  token: string;
}

/** What SmartCampus answers to `GET /api/ctos/state`, as far as it is used here. */
interface RemoteState {
  buildings: Array<{ id: string; code: string; name: string; address: string }>;
  rooms: Array<{ id: string; buildingId: string; code: string; name: string; floor: number; type: string; status: string }>;
  roomStatuses: Array<{ key: string; label: string }>;
  devices: Array<{
    id: string; type: CampusDevice["type"]; typeLabel: string; name: string; mode: string; groups: string[]; roomId: string | null;
    buildingId: string | null; online: boolean; lastSeenAt: number | null; canShowScreens: boolean; telemetry: Record<string, unknown>;
    ctosScreen: { screenId: string; tab: string; kind: CampusDevice["screen"] extends infer S ? (S extends { kind: infer K } ? K : never) : never } | null;
    emergency: boolean;
  }>;
  emergencies: Array<{ id: string; kind: CampusEmergencyKind; title: string; testMode: boolean; startedBy: string; startedAt: number; deviceCount: number }>;
}

/**
 * The campus as ctOS knows it (decision 0030). SmartCampus is read on a timer and never the other way round, so nothing has to
 * reach into ctOS. What ctOS asks of a device goes out through the link and is done by SmartCampus, which keeps its own log of
 * it. The buildings can be tied to ctOS sites and departments, which is what puts the campus devices into the ctZNOS network
 * under the place they belong to.
 */
export class SmartCampusService {
  private remote: RemoteState | null = null;
  private lastSyncAt: number | undefined;
  private error: string | undefined;
  private timer: NodeJS.Timeout | undefined;
  private readonly changeListeners: Array<() => void> = [];

  private constructor(
    private client: SmartCampusClient | null,
    private readonly fromEnvironment: boolean,
    private readonly links: Collection<StoredLink>,
    private readonly ties: Collection<TieRecord>,
    private tieList: TieRecord[],
    private readonly emergency: Pick<EmergencyService, "verifyKey">,
    private readonly pollMs: number,
    private readonly now: () => number,
  ) {}

  static async load(
    database: Database,
    client: SmartCampusClient | null,
    emergency: Pick<EmergencyService, "verifyKey">,
    pollSeconds = 10,
    now: () => number = Date.now,
  ): Promise<SmartCampusService> {
    const ties = database.collection<TieRecord>("campus-ties");
    const links = database.collection<StoredLink>("campus-link");
    // The environment wins: a link set there is the one the administrators of the server chose, and the console cannot undo it.
    const stored = client ? null : await links.get("link");
    const used = client ?? (stored ? new SmartCampusClient(stored.url, stored.token) : null);
    return new SmartCampusService(used, client !== null, links, ties, await ties.all(), emergency, pollSeconds * 1000, now);
  }

  isConfigured(): boolean {
    return this.client !== null;
  }

  /** Starts reading. A failed read keeps the last good copy and says what went wrong in the status. */
  start(): void {
    if (!this.client || this.timer) return;
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), this.pollMs);
    this.timer.unref();
  }

  /**
   * Links ctOS to a campus from the console. The link is tried before it is kept, so a wrong address or token is told at once
   * and nothing half-set is left behind.
   */
  async connect(url: string, token: string): Promise<void> {
    if (this.fromEnvironment) throw new HttpError(409, "invalid_command", "The link is set in the environment of the server, change it there");
    let address: URL;
    try {
      address = new URL(url);
    } catch {
      throw new HttpError(400, "invalid_command", "That is not an address, write it like https://smartcampus.example.org");
    }
    if (address.protocol !== "http:" && address.protocol !== "https:") throw new HttpError(400, "invalid_command", "The address must start with http:// or https://");
    const client = new SmartCampusClient(address.origin + address.pathname.replace(/\/+$/, ""), token.trim());
    const remote = await client.request<RemoteState>("GET", "/state");
    await this.links.put("link", { url: client.url, token: token.trim() });
    this.stop();
    this.client = client;
    this.remote = remote;
    this.lastSyncAt = this.now();
    this.error = undefined;
    log("smartcampus.linked", { url: client.url });
    this.start();
    this.changeListeners.forEach((listener) => listener());
  }

  /** Ends a link made from the console. The ties of the buildings stay, so linking the same campus again finds them. */
  async disconnect(): Promise<void> {
    if (this.fromEnvironment) throw new HttpError(409, "invalid_command", "The link is set in the environment of the server, change it there");
    await this.links.delete("link");
    this.stop();
    this.client = null;
    this.remote = null;
    this.lastSyncAt = undefined;
    this.error = undefined;
    log("smartcampus.unlinked", {});
    this.changeListeners.forEach((listener) => listener());
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  onChange(listener: () => void): void {
    this.changeListeners.push(listener);
  }

  async refresh(): Promise<void> {
    if (!this.client) return;
    try {
      this.remote = await this.client.request<RemoteState>("GET", "/state");
      this.lastSyncAt = this.now();
      if (this.error) log("smartcampus.recovered", {});
      this.error = undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== this.error) log("smartcampus.read_failed", { error: message });
      this.error = message;
    }
    this.changeListeners.forEach((listener) => listener());
  }

  status(mayStartEmergencies = true): CampusStatus {
    return {
      configured: this.client !== null,
      ...(this.client ? { source: this.fromEnvironment ? ("environment" as const) : ("console" as const) } : {}),
      connected: this.client !== null && this.error === undefined && this.lastSyncAt !== undefined,
      ...(this.client ? { url: this.client.url } : {}),
      ...(this.lastSyncAt ? { lastSyncAt: new Date(this.lastSyncAt).toISOString() } : {}),
      ...(this.error ? { error: this.error } : {}),
      mayStartEmergencies,
    };
  }

  snapshot(): CampusSnapshot {
    const remote = this.remote;
    const tieOf = (buildingId: string) => this.tieList.find((tie) => tie.buildingId === buildingId);
    const buildings: CampusBuilding[] = (remote?.buildings ?? []).map((building) => ({
      ...building,
      departmentIds: tieOf(building.id)?.departmentIds ?? [],
      ...(tieOf(building.id)?.siteId ? { siteId: tieOf(building.id)!.siteId } : {}),
    }));
    const rooms: CampusRoom[] = remote?.rooms ?? [];
    const devices: CampusDevice[] = (remote?.devices ?? []).map((device) => ({
      id: `${CAMPUS_ID_PREFIX}${device.id}`,
      campusId: device.id,
      type: device.type,
      typeLabel: device.typeLabel,
      name: device.name || device.typeLabel,
      mode: device.mode,
      ...(device.roomId ? { roomId: device.roomId } : {}),
      ...(device.buildingId ? { buildingId: device.buildingId } : {}),
      groups: device.groups,
      online: device.online,
      ...(device.lastSeenAt ? { lastSeenAt: new Date(device.lastSeenAt).toISOString() } : {}),
      canShowScreens: device.canShowScreens,
      ...(device.ctosScreen ? { screen: device.ctosScreen } : {}),
      emergency: device.emergency,
      telemetry: device.telemetry,
    }));
    const emergencies: CampusEmergency[] = (remote?.emergencies ?? []).map((emergency) => ({ ...emergency, startedAt: new Date(emergency.startedAt).toISOString() }));
    return { status: this.status(), buildings, rooms, roomStatuses: remote?.roomStatuses ?? [], devices, emergencies };
  }

  /** Ties a building to a ctOS site and the departments that use it, or clears the tie. */
  async tie(buildingId: string, tie: CampusBuildingTie): Promise<void> {
    if (!this.remote?.buildings.some((building) => building.id === buildingId)) throw new HttpError(404, "not_found", "Unknown building");
    const record: TieRecord = { buildingId, departmentIds: [...new Set(tie.departmentIds)], ...(tie.siteId ? { siteId: tie.siteId } : {}) };
    this.tieList = [...this.tieList.filter((entry) => entry.buildingId !== buildingId), record];
    if (!record.siteId && record.departmentIds.length === 0) {
      this.tieList = this.tieList.filter((entry) => entry.buildingId !== buildingId);
      await this.ties.delete(buildingId);
    } else {
      await this.ties.put(buildingId, record);
    }
    this.changeListeners.forEach((listener) => listener());
  }

  // ---- What ctOS asks of a device -------------------------------------------------------------------

  private deviceOf(id: string): CampusDevice {
    const device = this.snapshot().devices.find((candidate) => candidate.id === id);
    if (!device) throw new HttpError(404, "not_found", "Unknown campus device");
    return device;
  }

  private link(): SmartCampusClient {
    if (!this.client) throw new HttpError(409, "invalid_command", "ctOS is not linked to a campus");
    return this.client;
  }

  async restart(id: string, request: CampusRestartRequest, actor: string): Promise<void> {
    const device = this.deviceOf(id);
    await this.link().request("POST", `/devices/${device.campusId}/restart`, { mode: request.mode, person: actor });
    log("smartcampus.restart", { actor, device: device.campusId, mode: request.mode });
  }

  async setRoomStatus(id: string, status: string, actor: string): Promise<void> {
    const device = this.deviceOf(id);
    await this.link().request("PUT", `/devices/${device.campusId}/room-status`, { status, person: actor });
    await this.refresh();
  }

  async setDoorMode(id: string, mode: "display" | "access", actor: string): Promise<void> {
    const device = this.deviceOf(id);
    await this.link().request("PUT", `/devices/${device.campusId}/door-mode`, { mode, person: actor });
    await this.refresh();
  }

  /** Opens a ctOS screen on one device and gives its id, which the strokes of an AI are sent to. */
  async openScreen(id: string, request: CampusScreenRequest, actor: string): Promise<{ screenId: string }> {
    const device = this.deviceOf(id);
    if (!device.canShowScreens) throw new HttpError(409, "invalid_command", "This device has no screen");
    const answer = await this.link().request<{ screenId: string }>("PUT", `/devices/${device.campusId}/screen`, { ...request, person: actor });
    await this.refresh();
    return answer;
  }

  async draw(id: string, screenId: string, request: CampusDrawRequest): Promise<void> {
    const device = this.deviceOf(id);
    await this.link().request("POST", `/devices/${device.campusId}/screen/draw`, { screenId, strokes: request.strokes, clear: request.clear ?? false });
  }

  async closeScreen(id: string, actor: string): Promise<void> {
    const device = this.deviceOf(id);
    await this.link().request("DELETE", `/devices/${device.campusId}/screen?person=${encodeURIComponent(actor)}`);
    await this.refresh();
  }

  /** Opens the same screen on every campus device that has a display. Used to show the emergencies of ctOS. */
  async openScreenEverywhere(request: CampusScreenRequest, actor: string): Promise<number> {
    const targets = this.snapshot().devices.filter((device) => device.canShowScreens && device.online);
    const results = await Promise.allSettled(targets.map((device) => this.openScreen(device.id, request, actor)));
    return results.filter((result) => result.status === "fulfilled").length;
  }

  /** Closes the ctOS screens with this tab name on every device, and leaves other screens as they are. */
  async closeScreensEverywhere(actor: string, tab: string): Promise<void> {
    const targets = this.snapshot().devices.filter((device) => device.screen?.tab === tab);
    await Promise.allSettled(targets.map((device) => this.closeScreen(device.id, actor)));
  }

  // ---- Emergencies of the campus --------------------------------------------------------------------

  /**
   * Starts an emergency of SmartCampus. It needs the Security Execution Key of an admin, the same one as for the emergencies
   * of ctOS: SmartCampus takes the key as given and trusts ctOS to have checked it, so the check is here and not skippable.
   */
  async startEmergency(user: SessionUser, kind: CampusEmergencyKind, key: string, options: { instructions?: string; testMode?: boolean }): Promise<void> {
    await this.emergency.verifyKey(user, key);
    await this.link().request("POST", "/emergencies", { kind, person: user.displayName, ...options });
    log("smartcampus.emergency_started", { actor: user.username, kind, testMode: Boolean(options.testMode) });
    await this.refresh();
  }

  async liftEmergency(user: SessionUser, emergencyId: string, key: string, message?: string): Promise<void> {
    await this.emergency.verifyKey(user, key);
    await this.link().request("POST", `/emergencies/${encodeURIComponent(emergencyId)}/clear`, { person: user.displayName, ...(message ? { message } : {}) });
    log("smartcampus.emergency_lifted", { actor: user.username, emergencyId });
    await this.refresh();
  }
}
