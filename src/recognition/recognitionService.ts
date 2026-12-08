import { MAX_FACE_PICTURE_CHARS, type DeviceMessage } from "@ctos/contract/link";
import type { FleetService } from "../fleet/fleet.js";
import { log } from "../log.js";
import type { PeopleService } from "../people/peopleService.js";
import type { FaceTemplates } from "./faceTemplates.js";
import type { FaceFinder, FoundFace } from "./finder.js";
import { match, type Candidate } from "./matcher.js";

type Part = Extract<DeviceMessage, { type: "face.picture" }>["payload"];

/** A failing vision service is reported this often, not once per picture. */
const FAILURE_LOG_MS = 60_000;
/** Pause between two looks at the video of a camera, about the rate a robot sends pictures at. */
const CAMERA_LOOK_MS = 500;

/** Recognises the faces in pictures devices send. Pictures are neither stored nor logged. */
export class RecognitionService {
  private readonly arriving = new Map<string, { ref: number; data: string }>();
  /** Devices whose last picture is still being looked at. */
  private readonly looking = new Set<string>();
  private failureLoggedAt = -Infinity;
  private readonly lookedAt = new Map<string, number>();

  constructor(
    private readonly fleet: Pick<FleetService, "sendToDevice" | "announce">,
    private readonly people: Pick<PeopleService, "enrolledOn" | "enrolledForCameras" | "isAsking">,
    private readonly templates: FaceTemplates,
    private readonly finder: FaceFinder | null,
  ) {}

  onPicturePart(deviceId: string, part: Part): void {
    const before = this.arriving.get(deviceId);
    const data = (before?.ref === part.ref ? before.data : "") + part.data;
    if (data.length > MAX_FACE_PICTURE_CHARS) return void this.arriving.delete(deviceId);
    if (!part.end) return void this.arriving.set(deviceId, { ref: part.ref, data });
    this.arriving.delete(deviceId);
    const picture = Buffer.from(data, "base64");
    if (part.personId) this.learn(deviceId, part.personId, picture);
    else void this.look(deviceId, part.ref, picture, part.fromVideo ?? false);
  }

  /** For a camera, which cannot pick pictures itself: looks at its video now and then. Nothing is sent back to it. */
  onCameraFrame(deviceId: string, data: string): void {
    if (!this.finder || this.looking.has(deviceId) || Date.now() - (this.lookedAt.get(deviceId) ?? 0) < CAMERA_LOOK_MS) return;
    this.lookedAt.set(deviceId, Date.now());
    this.looking.add(deviceId);
    this.finder(Buffer.from(data, "base64"))
      .then((found) => this.announceSeen(deviceId, this.recognise(this.people.enrolledForCameras(), found), true))
      .catch((error: unknown) => this.reportFailure(error))
      .finally(() => this.looking.delete(deviceId));
  }

  /** Only pictures for the question the device is showing are taken, a device cannot invent faces. */
  private learn(deviceId: string, personId: string, picture: Buffer): void {
    if (!this.finder || !this.people.isAsking(deviceId, personId)) return;
    const vector = this.finder(picture)
      .then((faces) => (faces.length === 1 ? faces[0]!.embedding : null))
      .catch((error: unknown) => this.reportFailure(error));
    this.templates.offer(deviceId, personId, vector);
  }

  private async look(deviceId: string, ref: number, picture: Buffer, isFromVideo: boolean): Promise<void> {
    if (!this.finder || this.looking.has(deviceId)) return this.answerFailed(deviceId, ref);
    this.looking.add(deviceId);
    try {
      const faces = this.recognise(this.people.enrolledOn(deviceId), await this.finder(picture));
      this.fleet.sendToDevice(deviceId, { type: "face.seen", payload: { ref, faces } });
      this.announceSeen(deviceId, faces, isFromVideo);
    } catch (error) {
      this.reportFailure(error);
      this.answerFailed(deviceId, ref);
    } finally {
      this.looking.delete(deviceId);
    }
  }

  private recognise(personIds: string[], found: FoundFace[]) {
    const candidates = this.candidatesAmong(personIds);
    return found.map((face) => seen(face, candidates));
  }

  private announceSeen(deviceId: string, faces: ReturnType<typeof seen>[], isFromVideo: boolean): void {
    const personIds = faces.flatMap((face) => ("personId" in face ? [face.personId] : []));
    const marks = faces.map((face) => ({ box: face.box, ...("personId" in face ? { personId: face.personId } : {}) }));
    this.fleet.announce({
      type: "people.seen",
      deviceId,
      at: new Date().toISOString(),
      personIds,
      unknown: faces.length - personIds.length,
      ...(isFromVideo ? { faces: marks } : {}),
    });
  }

  private candidatesAmong(personIds: string[]): Candidate[] {
    return personIds.flatMap((personId) => {
      const vectors = this.templates.of(personId);
      return vectors ? [{ personId, vectors }] : [];
    });
  }

  private answerFailed(deviceId: string, ref: number): void {
    this.fleet.sendToDevice(deviceId, { type: "face.seen", payload: { ref, failed: true, faces: [] } });
  }

  private reportFailure(error: unknown): null {
    if (Date.now() - this.failureLoggedAt >= FAILURE_LOG_MS) {
      this.failureLoggedAt = Date.now();
      log("recognition.failed", { cause: error instanceof Error ? error.message : String(error) });
    }
    return null;
  }
}

function seen(face: FoundFace, candidates: Candidate[]) {
  const found = match(face.embedding, candidates);
  return { box: face.box, ...(found ? { personId: found.personId, similarity: Math.min(1, found.similarity) } : { similarity: 0 }) };
}
