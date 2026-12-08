import { randomUUID } from "node:crypto";
import type { MyProfile, Person, ProfileRequest, ProfileRequestKind, ProfileRequestStatus, SessionUser } from "@ctos/contract";
import { HttpError } from "../auth/errors.js";
import type { Collection, Database } from "../db/database.js";
import { log } from "../log.js";
import type { PeopleService } from "./peopleService.js";

/** Closed lines of the record are deleted after this long. */
const KEPT_MONTHS = 12;
/** Written instead of the account name for what people do themselves: the name is often their address. */
const THEMSELVES = "themselves";

type Notice = (text: string, severity: "info" | "warning") => void;

/**
 * What people ask about their own profile, and the record of it and of every deletion. The record
 * outlives the profile, so it holds the name and nothing else of it (decision 0014).
 */
export class ProfileRequests {
  private constructor(
    private readonly collection: Collection<ProfileRequest>,
    private records: ProfileRequest[],
    private readonly people: PeopleService,
    private readonly notify: Notice,
    private readonly now: () => number,
  ) {}

  static async load(database: Database, people: PeopleService, notify: Notice, now: () => number = Date.now): Promise<ProfileRequests> {
    const collection = database.collection<ProfileRequest>("profile_requests");
    const service = new ProfileRequests(collection, await collection.all(), people, notify, now);
    people.onEnrolled((personId) => {
      service.close(personId, "recognition", "done", "consent on a device").catch((error: unknown) => log("database.error", { cause: String(error) }));
    });
    await service.purge();
    return service;
  }

  /** Everything, newest first. */
  list(): ProfileRequest[] {
    return [...this.records].sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
  }

  mine(user: SessionUser): MyProfile {
    const profile = this.people.findByEmail(user.email) ?? null;
    const requests = this.list().filter((record) => record.personId === profile?.id);
    return { profile, requests };
  }

  async ask(user: SessionUser, kind: "recognition" | "deletion"): Promise<ProfileRequest> {
    const person = this.requireOwn(user);
    if (kind === "recognition" && person.status === "enrolled") throw new HttpError(400, "invalid_command", "Face recognition is already active");
    if (this.openOf(person.id, kind)) throw new HttpError(400, "invalid_command", "You have already asked for this");
    const record = await this.add(kind, "open", person, THEMSELVES);
    const what = kind === "deletion" ? "the deletion of their profile" : "face recognition";
    this.notify(`${person.name} asks for ${what}`, kind === "deletion" ? "warning" : "info");
    return record;
  }

  async cancel(user: SessionUser, requestId: string): Promise<void> {
    const record = this.requireOpen(requestId);
    if (record.personId !== this.requireOwn(user).id) throw new HttpError(404, "not_found", "No such request of yours");
    await this.settle(record, "cancelled", THEMSELVES);
  }

  async setOwnCardOnRobots(user: SessionUser, showsCardOnRobots: boolean): Promise<void> {
    await this.people.setCardOnRobots(this.requireOwn(user).id, showsCardOnRobots);
  }

  async setOwnCameraRecognition(user: SessionUser, allow: boolean): Promise<void> {
    await this.people.setCameraRecognition(this.requireOwn(user).id, allow);
  }

  async setOwnDisplayPhoto(user: SessionUser, photo: string | null): Promise<void> {
    await this.people.setDisplayPhoto(this.requireOwn(user).id, photo);
  }

  /** Withdrawing consent takes effect at once, without an admin. */
  async removeOwnFace(user: SessionUser): Promise<void> {
    const person = this.requireOwn(user);
    await this.people.forgetFace(person.id, user.username);
    await this.add("face_removed", "done", person, THEMSELVES);
    this.notify(`${person.name} removed their face from recognition`, "info");
  }

  /** Carries out a deletion request. */
  async accept(requestId: string, actor: string): Promise<void> {
    const record = this.requireOpen(requestId);
    if (record.kind !== "deletion") throw new HttpError(400, "invalid_command", "Recognition is given by the person on a device");
    await this.deleteProfile(record.personId, actor);
  }

  async decline(requestId: string, actor: string): Promise<void> {
    await this.settle(this.requireOpen(requestId), "declined", actor);
  }

  /** Every deletion goes through here, asked for or not, so that all of them are on record. */
  async deleteProfile(personId: string, actor: string): Promise<void> {
    const person = this.people.find(personId);
    await this.people.remove(personId, actor);
    if (!this.openOf(personId, "deletion") && person) await this.add("deletion", "open", person, actor);
    await this.close(personId, "deletion", "done", actor);
    await this.close(personId, "recognition", "cancelled", actor);
    if (person) this.notify(`The profile of ${person.name} was deleted by ${actor}`, "warning");
  }

  async purge(): Promise<void> {
    const limit = new Date(this.now());
    limit.setUTCMonth(limit.getUTCMonth() - KEPT_MONTHS);
    const old = this.records.filter((record) => record.status !== "open" && record.handledAt! < limit.toISOString());
    this.records = this.records.filter((record) => !old.includes(record));
    for (const record of old) await this.collection.delete(record.id);
  }

  private requireOwn(user: SessionUser): Person {
    const person = this.people.findByEmail(user.email);
    if (!person) throw new HttpError(404, "not_found", "No ctZNOS profile has your email address");
    return person;
  }

  private requireOpen(requestId: string): ProfileRequest {
    const record = this.records.find((candidate) => candidate.id === requestId && candidate.status === "open");
    if (!record) throw new HttpError(404, "not_found", "This request is not open any more");
    return record;
  }

  private openOf(personId: string, kind: ProfileRequestKind): ProfileRequest | undefined {
    return this.records.find((record) => record.personId === personId && record.kind === kind && record.status === "open");
  }

  private async add(kind: ProfileRequestKind, status: ProfileRequestStatus, person: Person, requestedBy: string): Promise<ProfileRequest> {
    const at = new Date(this.now()).toISOString();
    const record: ProfileRequest = {
      id: randomUUID(), kind, status, personId: person.id, personName: person.name, requestedBy, requestedAt: at,
      ...(status === "open" ? {} : { handledBy: requestedBy, handledAt: at }),
    };
    this.records.push(record);
    await this.collection.put(record.id, record);
    log("profile.request", { actor: requestedBy, kind, status, personId: person.id });
    return record;
  }

  private async close(personId: string, kind: ProfileRequestKind, status: ProfileRequestStatus, actor: string): Promise<void> {
    const record = this.openOf(personId, kind);
    if (record) await this.settle(record, status, actor);
  }

  private async settle(record: ProfileRequest, status: ProfileRequestStatus, actor: string): Promise<void> {
    Object.assign(record, { status, handledBy: actor, handledAt: new Date(this.now()).toISOString() });
    await this.collection.put(record.id, record);
    log("profile.request", { actor, kind: record.kind, status, personId: record.personId });
  }
}
