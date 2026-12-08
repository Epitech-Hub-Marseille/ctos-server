import { randomBytes } from "node:crypto";
import type { Person, PersonClearance, PersonProfile, PersonRole, Role } from "@ctos/contract";
import { MAX_CARD_ENTRIES, MAX_CARD_ENTRY_CHARS, MAX_SYNCED_PEOPLE, type DeviceMessage } from "@ctos/contract/link";
import { HttpError } from "../auth/errors.js";
import type { Collection, Database } from "../db/database.js";
import type { FleetService } from "../fleet/fleet.js";
import type { FaceTemplates } from "../recognition/faceTemplates.js";
import { log } from "../log.js";
import type { AccountDirectory } from "./accountDirectory.js";

/** Consent runs out after this long, and the face is deleted. */
export const CONSENT_MONTHS = 12;
/**
 * The device waits two minutes for the person to answer, then takes several pictures, which can take
 * another minute and a half. An answer after this window is refused and the face removed again.
 */
const ENROLMENT_WINDOW_MS = 5 * 60_000;

const MAX_PROFILES = 2000;
const ROLE_OF_ACCOUNT: Record<Role, PersonRole> = { admin: "admin", operator: "operator", viewer: "normal" };
const NO_FACE = { consentedAt: undefined, expiresAt: undefined, askedAt: undefined, photo: undefined, coversCameras: undefined };

/** What profiles need to know about departments. */
export interface Departments {
  isDepartment(id: string): boolean;
  departmentLabel(id: string): string | undefined;
  /** Whether anyone may know of this department. */
  isOpenDepartment(id: string): boolean;
  ensureDepartment(name: string): Promise<string>;
}

/** A profile as stored: department names are worked out when read. */
type Stored = Omit<Person, "departments" | "managerName"> & {
  departments?: string[];
  /** Devices on which the person accepted that a card with their clearances is shown. */
  cardConsentDeviceIds?: string[];
};

type Enrolment = Extract<DeviceMessage, { type: "people.enrolment" }>["payload"];

/**
 * ctZNOS profiles, and the faces of those who consented to be recognised (decision 0013).
 * The list each device may keep is sent whole (people.sync), see ctos-api-contract decision 0010.
 */
export class PeopleService {
  /** The one request each device is showing right now. Lost on restart, the purge then drops the pending state. */
  private readonly asking = new Map<string, { personId: string; until: number }>();
  private readonly enrolledListeners: Array<(personId: string) => void> = [];
  private clearancesOf: (person: { id: string; departmentIds: string[] }, role: Role | undefined) => PersonClearance[] = () => [];

  private constructor(
    private readonly collection: Collection<Stored>,
    private people: Stored[],
    private readonly fleet: FleetService,
    private readonly faces: FaceTemplates,
    private readonly accounts: Pick<AccountDirectory, "find">,
    private readonly departments: Departments,
    private readonly now: () => number,
  ) {}

  static async load(
    database: Database,
    fleet: FleetService,
    faces: FaceTemplates,
    accounts: Pick<AccountDirectory, "find">,
    departments: Departments,
    now: () => number = Date.now,
  ): Promise<PeopleService> {
    const collection = database.collection<Stored>("people");
    const stored: Stored[] = [];
    for (const person of await collection.all()) stored.push(await migrate(person, collection, departments));
    const service = new PeopleService(collection, stored, fleet, faces, accounts, departments, now);
    fleet.onDeviceReady((deviceId) => service.sync(deviceId));
    await service.purge();
    return service;
  }

  /** Set once the clearance scheme is loaded, which itself needs the profiles. */
  describeClearancesWith(describe: PeopleService["clearancesOf"]): void {
    this.clearancesOf = describe;
  }

  /** Enough of a profile to apply clearance grants, without building the whole view. */
  clearedByEmail(email: string | undefined): { id: string; departmentIds: string[] } | undefined {
    const wanted = email?.toLowerCase();
    return wanted ? this.people.find((person) => person.email?.toLowerCase() === wanted) : undefined;
  }

  /** Told when a person gives consent on a device. */
  onEnrolled(listener: (personId: string) => void): void {
    this.enrolledListeners.push(listener);
  }

  findByEmail(email: string | undefined): Person | undefined {
    const wanted = email?.toLowerCase();
    const found = wanted ? this.people.find((person) => person.email?.toLowerCase() === wanted) : undefined;
    return found && this.view(found);
  }

  find(personId: string): Person | undefined {
    const found = this.people.find((person) => person.id === personId);
    return found && this.view(found);
  }

  list(): Person[] {
    return this.people.map((person) => this.view(person)).sort((a, b) => a.name.localeCompare(b.name));
  }

  /** The people a device may recognise. */
  enrolledOn(deviceId: string): string[] {
    return this.people.filter((person) => this.isKnownBy(person, deviceId)).map((person) => person.id);
  }

  /** Whether this device is showing the question about this person right now. */
  isAsking(deviceId: string, personId: string): boolean {
    const asked = this.asking.get(deviceId);
    return asked?.personId === personId && this.now() <= asked.until;
  }

  /** The people fixed cameras may recognise: those who accepted a consent text that says so. */
  enrolledForCameras(): string[] {
    return this.people.filter((person) => person.coversCameras && person.status === "enrolled" && !this.isOver(person)).map((person) => person.id);
  }

  async create(profile: PersonProfile, actor: string): Promise<Person> {
    if (this.people.length >= MAX_PROFILES) throw new HttpError(400, "invalid_command", `No more than ${MAX_PROFILES} profiles can be kept`);
    this.requireFreeAddress(profile.email);
    this.requireReferences(profile);
    const person: Stored = {
      ...profile,
      id: `ppl-${randomBytes(6).toString("hex")}`,
      status: "profile",
      createdBy: actor,
      createdAt: new Date(this.now()).toISOString(),
      deviceIds: [],
    };
    this.people.push(person);
    await this.collection.put(person.id, person);
    log("people.created", { actor, personId: person.id });
    return this.view(person);
  }

  async update(personId: string, profile: PersonProfile, actor: string): Promise<Person> {
    const person = this.require(personId);
    this.requireFreeAddress(profile.email, personId);
    this.requireReferences(profile, personId);
    // Fields left out of the profile were emptied.
    Object.assign(person, { title: undefined, phone: undefined, managerId: undefined, startDate: undefined, endDate: undefined, notes: undefined }, profile);
    await this.collection.put(person.id, person);
    log("people.updated", { actor, personId });
    this.syncAll(person.deviceIds); // the name or role on the devices may have changed
    return this.view(person);
  }

  /** Follows a project being renamed or, without a new name, deleted. */
  async renameProject(oldName: string, newName: string | undefined): Promise<void> {
    const wanted = oldName.toLowerCase();
    for (const person of this.people.filter((candidate) => candidate.projects.some((name) => name.toLowerCase() === wanted))) {
      person.projects = [...new Set(person.projects.flatMap((name) => (name.toLowerCase() !== wanted ? [name] : newName ? [newName] : [])))];
      await this.collection.put(person.id, person);
    }
  }

  async leaveDepartment(departmentId: string): Promise<void> {
    for (const person of this.people.filter((candidate) => candidate.departmentIds.includes(departmentId))) {
      person.departmentIds = person.departmentIds.filter((id) => id !== departmentId);
      await this.collection.put(person.id, person);
    }
  }

  /** Asks the person for consent on a device. Throws HttpError. */
  async enrol(personId: string, deviceId: string, actor: { username: string; displayName: string }): Promise<void> {
    const person = this.require(personId);
    this.requireFreeDevice(deviceId);
    if (person.status !== "enrolled" && this.people.filter((candidate) => candidate.status !== "profile").length >= MAX_SYNCED_PEOPLE) {
      throw new HttpError(400, "invalid_command", `No more than ${MAX_SYNCED_PEOPLE} faces can be enrolled`);
    }
    this.ask(deviceId, person, actor.displayName);
    person.askedAt = new Date(this.now()).toISOString();
    if (person.status === "profile") person.status = "pending";
    await this.collection.put(person.id, person);
    log("people.asked", { actor: actor.username, deviceId, personId });
  }

  /** The answer of a device. Only the request it is showing is accepted, a device cannot invent people. */
  async onEnrolment(deviceId: string, answer: Enrolment): Promise<void> {
    const asked = this.asking.get(deviceId);
    if (asked?.personId !== answer.personId || this.now() > asked.until) {
      log("people.unexpected_answer", { deviceId, personId: answer.personId });
      return this.sync(deviceId); // so a face taken without a matching request is forgotten again
    }
    this.asking.delete(deviceId);
    const person = this.people.find((candidate) => candidate.id === answer.personId);
    if (answer.outcome !== "accepted" || !person) this.faces.discard(deviceId);
    if (!person) return this.sync(deviceId); // deleted while the question was on the screen
    if (answer.outcome === "accepted") await this.accept(person, deviceId, answer);
    else if (person.status === "pending") await this.clearFace(person); // nothing of the face is kept without consent
    log(`people.${answer.outcome}`, { deviceId, personId: person.id });
    this.fleet.announce({ type: "people.update", deviceId, personId: person.id, outcome: answer.outcome, message: answer.message });
    this.sync(deviceId);
  }

  /** Deletes the profile and the face here and tells every device. Offline devices catch up when they reconnect. */
  async remove(personId: string, actor: string): Promise<void> {
    const person = this.require(personId);
    const knownBy = person.deviceIds;
    this.people = this.people.filter((candidate) => candidate !== person);
    await this.collection.delete(person.id);
    await this.faces.forget(person.id);
    for (const report of this.people.filter((candidate) => candidate.managerId === personId)) {
      report.managerId = undefined;
      await this.collection.put(report.id, report);
    }
    log("people.removed", { actor, personId });
    this.syncAll(knownBy);
  }

  /** The person's own choice to have devices show their card, see profile requests. */
  async setCardOnRobots(personId: string, showsCardOnRobots: boolean): Promise<void> {
    const person = this.require(personId);
    if (showsCardOnRobots && person.status !== "enrolled") {
      throw new HttpError(400, "invalid_command", "Robots only show people whose face they know");
    }
    person.showsCardOnRobots = showsCardOnRobots;
    await this.collection.put(person.id, person);
    log("people.card_on_robots", { personId, showsCardOnRobots });
    this.syncAll(person.deviceIds);
  }

  /** The person's own choice to be recognised by fixed cameras, see profile requests. */
  async setCameraRecognition(personId: string, allow: boolean): Promise<void> {
    const person = this.require(personId);
    if (allow && (person.status !== "enrolled" || !this.faces.of(personId))) {
      throw new HttpError(400, "invalid_command", "Cameras recognise with the face kept by the server: enrol on a robot first");
    }
    person.coversCameras = allow;
    await this.collection.put(person.id, person);
    log("people.camera_recognition", { personId, allow });
  }

  /**
   * The picture a person chose to be shown by, null to remove it. It is not tied to the face: the
   * pictures the face was learned from are never shown, and this one stays when the face is removed.
   */
  async setDisplayPhoto(personId: string, photo: string | null): Promise<void> {
    const person = this.require(personId);
    person.displayPhoto = photo ?? undefined;
    await this.collection.put(person.id, person);
    log("people.display_photo", { personId, isSet: photo !== null });
    this.syncAll(person.deviceIds);
  }

  /** Removes the face everywhere and keeps the profile. */
  async forgetFace(personId: string, actor: string): Promise<void> {
    await this.clearFace(this.require(personId));
    log("people.face_removed", { actor, personId });
  }

  /** Deletes faces whose consent ran out, and ends requests that were never answered. */
  async purge(): Promise<void> {
    for (const person of this.people.filter((candidate) => this.isOver(candidate))) {
      log("people.expired", { personId: person.id, status: person.status });
      await this.clearFace(person);
    }
  }

  /** Sends a device the list of faces it may keep. */
  sync(deviceId: string): void {
    if (!this.fleet.capabilities(deviceId)?.people) return;
    const people = this.people
      .filter((person) => this.isKnownBy(person, deviceId))
      .map((person) => this.view(person))
      .map(({ id, name, role, expiresAt }) => ({ personId: id, name, role, expiresAt: expiresAt! }));
    this.fleet.sendToDevice(deviceId, { type: "people.sync", payload: { people, recognises: this.faces.isRecognising } });
    this.sendCards(deviceId);
  }

  /** Sends the cards again: a department or clearance may have been renamed, closed or taken away. */
  syncEveryDevice(): void {
    this.syncAll([...new Set(this.people.flatMap((person) => person.deviceIds))]);
  }

  private sendCards(deviceId: string): void {
    const shown = this.people.filter(
      (person) => this.isKnownBy(person, deviceId) && (person.showsCardOnRobots || person.cardConsentDeviceIds?.includes(deviceId)),
    );
    for (const person of shown) {
      const openDepartments = person.departmentIds.filter((id) => this.departments.isOpenDepartment(id));
      this.fleet.sendToDevice(deviceId, {
        type: "people.card",
        payload: {
          personId: person.id,
          photo: person.displayPhoto ?? person.photo, // the face picture is only the default
          title: person.title?.slice(0, 64) || undefined,
          departments: openDepartments.flatMap((id) => this.departments.departmentLabel(id) ?? []).slice(0, MAX_CARD_ENTRIES).map(cardText),
          clearances: (this.view(person).clearances ?? []).slice(0, MAX_CARD_ENTRIES).map(({ code, name, color, site }) => ({
            code: cardText(code),
            name: cardText(name),
            color,
            ...(site ? { site: cardText(site) } : {}),
          })),
        },
      });
    }
  }

  private syncAll(deviceIds: string[]): void {
    deviceIds.forEach((deviceId) => this.sync(deviceId));
  }

  private async accept(person: Stored, deviceId: string, { photo, showsCard, coversCameras }: Enrolment): Promise<void> {
    const consentedAt = new Date(this.now());
    const expiresAt = new Date(consentedAt);
    expiresAt.setUTCMonth(expiresAt.getUTCMonth() + CONSENT_MONTHS);
    person.status = "enrolled";
    person.consentedAt = consentedAt.toISOString();
    person.expiresAt = expiresAt.toISOString();
    person.photo = photo ?? person.photo;
    // A device with an older consent text leaves the question open, the console then asks it.
    person.coversCameras = coversCameras ? true : undefined;
    if (!person.deviceIds.includes(deviceId)) person.deviceIds.push(deviceId);
    const otherCardDevices = (person.cardConsentDeviceIds ?? []).filter((id) => id !== deviceId);
    person.cardConsentDeviceIds = showsCard ? [...otherCardDevices, deviceId] : otherCardDevices;
    await this.collection.put(person.id, person);
    await this.faces.keep(deviceId, person.id);
    this.enrolledListeners.forEach((listener) => listener(person.id));
  }

  private ask(deviceId: string, person: Stored, requestedBy: string): void {
    const sent = this.fleet.sendToDevice(deviceId, {
      type: "people.enrol",
      payload: { personId: person.id, name: person.name, role: person.role, requestedBy: requestedBy.slice(0, 64) },
    });
    if (!sent) throw new HttpError(409, "device_offline", `Device "${deviceId}" is not reachable`);
    this.asking.set(deviceId, { personId: person.id, until: this.now() + ENROLMENT_WINDOW_MS });
    this.fleet.reportActivity({ kind: "enrolment", deviceId, actor: requestedBy, subject: person.name });
  }

  private requireFreeDevice(deviceId: string): void {
    if (!this.fleet.getDevice(deviceId)) throw new HttpError(404, "not_found", `Unknown device "${deviceId}"`);
    if (!this.fleet.capabilities(deviceId)?.people) throw new HttpError(400, "invalid_command", "This device cannot enrol people");
    const asked = this.asking.get(deviceId);
    if (asked && this.now() <= asked.until) {
      throw new HttpError(409, "invalid_command", "This device is already asking somebody, wait for the answer");
    }
  }

  private isOver(person: Stored): boolean {
    if (person.status === "pending") return this.now() - Date.parse(person.askedAt ?? person.createdAt) > ENROLMENT_WINDOW_MS;
    return person.status === "enrolled" && this.now() >= Date.parse(person.expiresAt!);
  }

  private isKnownBy(person: Stored, deviceId: string): boolean {
    return person.status === "enrolled" && !this.isOver(person) && person.deviceIds.includes(deviceId);
  }

  /** A profile as read: with department names, the manager and the linked account, whose role then counts. */
  private view(person: Stored): Person {
    const account = this.accounts.find(person.email);
    const hasServerFace = this.faces.isRecognising && person.status === "enrolled" ? this.faces.of(person.id) !== undefined : undefined;
    const managerName = this.people.find((candidate) => candidate.id === person.managerId)?.name;
    const clearances = this.clearancesOf(person, account?.role);
    const { cardConsentDeviceIds: _cardDevices, ...profile } = person;
    return {
      ...profile,
      ...(clearances.length ? { clearances } : {}),
      ...(account?.role === "admin" ? { isAdminAccount: true } : {}),
      departments: person.departmentIds.flatMap((id) => this.departments.departmentLabel(id) ?? []),
      ...(managerName ? { managerName } : {}),
      ...(account ? { account, role: ROLE_OF_ACCOUNT[account.role] } : {}),
      ...(hasServerFace === undefined ? {} : { hasServerFace }),
    };
  }

  private requireReferences({ departmentIds, managerId }: PersonProfile, ownId?: string): void {
    if (!departmentIds.every((id) => this.departments.isDepartment(id))) {
      throw new HttpError(400, "invalid_command", "One of the departments does not exist");
    }
    if (managerId && (managerId === ownId || !this.people.some((person) => person.id === managerId))) {
      throw new HttpError(400, "invalid_command", "The manager must be another existing profile");
    }
  }

  private require(personId: string): Stored {
    const person = this.people.find((candidate) => candidate.id === personId);
    if (!person) throw new HttpError(404, "not_found", `Unknown person "${personId}"`);
    return person;
  }

  private requireFreeAddress(email: string, ownerId?: string): void {
    const taken = this.people.some((person) => person.id !== ownerId && person.email?.toLowerCase() === email.toLowerCase());
    if (taken) throw new HttpError(400, "invalid_command", "Another profile already has this email address");
  }

  private async clearFace(person: Stored): Promise<void> {
    const knownBy = person.deviceIds;
    Object.assign(person, NO_FACE, { status: "profile", deviceIds: [], cardConsentDeviceIds: [], showsCardOnRobots: false });
    await this.collection.put(person.id, person);
    await this.faces.forget(person.id);
    this.syncAll(knownBy);
  }
}

/** As long as a card takes. */
function cardText(text: string): string {
  return text.slice(0, MAX_CARD_ENTRY_CHARS);
}

/** Brings an entry written by an earlier version to the present shape. Department names become departments. */
async function migrate(person: Stored, collection: Collection<Stored>, departments: Departments): Promise<Stored> {
  const lists = { projects: person.projects ?? [], systems: person.systems ?? [], details: person.details ?? [], links: person.links ?? [] };
  if (person.departmentIds && !person.departments) return { ...person, ...lists };
  const departmentIds = [...(person.departmentIds ?? [])];
  for (const name of person.departments ?? []) departmentIds.push(await departments.ensureDepartment(name));
  const { departments: _names, ...rest } = person;
  const migrated = { ...rest, ...lists, departmentIds };
  await collection.put(migrated.id, migrated);
  return migrated;
}
