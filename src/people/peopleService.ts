import { randomBytes } from "node:crypto";
import type { Person, PersonRequest } from "@ctos/contract";
import { MAX_SYNCED_PEOPLE, type DeviceMessage } from "@ctos/contract/link";
import { HttpError } from "../auth/errors.js";
import type { Collection, Database } from "../db/database.js";
import type { FleetService } from "../fleet/fleet.js";
import type { FaceTemplates } from "../recognition/faceTemplates.js";
import { log } from "../log.js";

/** Consent runs out after this long, and everything about the person is deleted. */
export const CONSENT_MONTHS = 12;
/**
 * The device waits two minutes for the person to answer, then takes several pictures, which can take
 * another minute and a half. An answer after this window is refused and the face removed again.
 */
const ENROLMENT_WINDOW_MS = 5 * 60_000;

type Enrolment = Extract<DeviceMessage, { type: "people.enrolment" }>["payload"];

/**
 * People who consented to be recognised. A person exists as pending until they accept on a device.
 * The list each device may keep is sent whole (people.sync), see ctos-api-contract decision 0010.
 */
export class PeopleService {
  /** The one request each device is showing right now. Lost on restart, the purge then drops the pending person. */
  private readonly asking = new Map<string, { personId: string; until: number }>();

  private constructor(
    private readonly collection: Collection<Person>,
    private people: Person[],
    private readonly fleet: FleetService,
    private readonly faces: FaceTemplates,
    private readonly now: () => number,
  ) {}

  static async load(database: Database, fleet: FleetService, faces: FaceTemplates, now: () => number = Date.now): Promise<PeopleService> {
    const collection = database.collection<Person>("people");
    const service = new PeopleService(collection, await collection.all(), fleet, faces, now);
    fleet.onDeviceReady((deviceId) => service.sync(deviceId));
    await service.purge();
    return service;
  }

  list(): Person[] {
    const current = this.people.filter((person) => !this.isOver(person)).sort((a, b) => a.name.localeCompare(b.name));
    if (!this.faces.isRecognising) return current;
    return current.map((person) => ({ ...person, hasServerFace: this.faces.of(person.id) !== undefined }));
  }

  /** The people a device may recognise. */
  enrolledOn(deviceId: string): string[] {
    return this.list().filter((person) => person.status === "enrolled" && person.deviceIds.includes(deviceId)).map((person) => person.id);
  }

  /** Whether this device is showing the question about this person right now. */
  isAsking(deviceId: string, personId: string): boolean {
    const asked = this.asking.get(deviceId);
    return asked?.personId === personId && this.now() <= asked.until;
  }

  /** Adds a person and asks for their consent on a device. Throws HttpError. */
  async request({ name, role, deviceId }: PersonRequest, actor: { username: string; displayName: string }): Promise<Person> {
    if (this.people.length >= MAX_SYNCED_PEOPLE) {
      throw new HttpError(400, "invalid_command", `No more than ${MAX_SYNCED_PEOPLE} people can be enrolled`);
    }
    this.requireFreeDevice(deviceId);
    const person: Person = {
      id: `ppl-${randomBytes(6).toString("hex")}`,
      name,
      role,
      status: "pending",
      createdBy: actor.username,
      createdAt: new Date(this.now()).toISOString(),
      deviceIds: [],
    };
    this.ask(deviceId, person, actor.displayName);
    this.people.push(person);
    await this.collection.put(person.id, person);
    log("people.asked", { actor: actor.username, deviceId, personId: person.id });
    return person;
  }

  /** Asks someone already known again, for another device or to renew. */
  requestAgain(personId: string, deviceId: string, actor: { username: string; displayName: string }): void {
    const person = this.require(personId);
    this.requireFreeDevice(deviceId);
    this.ask(deviceId, person, actor.displayName);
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
    if (answer.outcome === "accepted") await this.accept(person, deviceId, answer.photo);
    else if (person.status === "pending") await this.drop(person); // nothing is kept about someone who did not accept
    log(`people.${answer.outcome}`, { deviceId, personId: person.id });
    this.fleet.announce({ type: "people.update", deviceId, personId: person.id, outcome: answer.outcome, message: answer.message });
    this.sync(deviceId);
  }

  /** Deletes a person here and tells every device. Offline devices catch up when they reconnect. */
  async remove(personId: string, actor: string): Promise<void> {
    const person = this.require(personId);
    await this.drop(person);
    log("people.removed", { actor, personId });
    this.syncAll(person.deviceIds);
  }

  /** Deletes people whose consent ran out, and requests that were never answered. */
  async purge(): Promise<void> {
    const over = this.people.filter((person) => this.isOver(person));
    for (const person of over) {
      await this.drop(person);
      log("people.expired", { personId: person.id, status: person.status });
      this.syncAll(person.deviceIds);
    }
  }

  /** Sends a device the list of faces it may keep. */
  sync(deviceId: string): void {
    if (!this.fleet.capabilities(deviceId)?.people) return;
    const people = this.list()
      .filter((person) => person.status === "enrolled" && person.deviceIds.includes(deviceId))
      .map(({ id, name, role, expiresAt }) => ({ personId: id, name, role, expiresAt: expiresAt! }));
    this.fleet.sendToDevice(deviceId, { type: "people.sync", payload: { people, recognises: this.faces.isRecognising } });
  }

  private syncAll(deviceIds: string[]): void {
    deviceIds.forEach((deviceId) => this.sync(deviceId));
  }

  private async accept(person: Person, deviceId: string, photo: string | undefined): Promise<void> {
    const consentedAt = new Date(this.now());
    const expiresAt = new Date(consentedAt);
    expiresAt.setUTCMonth(expiresAt.getUTCMonth() + CONSENT_MONTHS);
    person.status = "enrolled";
    person.consentedAt = consentedAt.toISOString();
    person.expiresAt = expiresAt.toISOString();
    person.photo = photo ?? person.photo;
    if (!person.deviceIds.includes(deviceId)) person.deviceIds.push(deviceId);
    await this.collection.put(person.id, person);
    await this.faces.keep(deviceId, person.id);
  }

  private ask(deviceId: string, person: Person, requestedBy: string): void {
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

  private isOver(person: Person): boolean {
    if (person.status === "pending") return this.now() - Date.parse(person.createdAt) > ENROLMENT_WINDOW_MS;
    return this.now() >= Date.parse(person.expiresAt!);
  }

  private require(personId: string): Person {
    const person = this.people.find((candidate) => candidate.id === personId);
    if (!person) throw new HttpError(404, "not_found", `Unknown person "${personId}"`);
    return person;
  }

  private async drop(person: Person): Promise<void> {
    this.people = this.people.filter((candidate) => candidate !== person);
    await this.collection.delete(person.id);
    await this.faces.forget(person.id);
  }
}
