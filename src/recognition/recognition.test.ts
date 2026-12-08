import type { ServerMessage } from "@ctos/contract";
import { describe, expect, it } from "vitest";
import { MemoryDatabase } from "../db/database.js";
import type { DeviceFrame } from "../fleet/fleet.js";
import { FaceTemplates } from "./faceTemplates.js";
import type { FaceFinder } from "./finder.js";
import { match, MIN_SIMILARITY } from "./matcher.js";
import { RecognitionService } from "./recognitionService.js";

const ada = { personId: "ppl-aaaaaaaaaaaa", vectors: [[1, 0, 0], [0.8, 0.6, 0]] };
const bob = { personId: "ppl-bbbbbbbbbbbb", vectors: [[0, 0, 1]] };

describe("match", () => {
  it("names_the_person_with_the_closest_picture", () => {
    expect(match([0.6, 0.8, 0], [ada, bob])).toEqual({ personId: ada.personId, similarity: expect.closeTo(0.96) });
  });
  it("names_nobody_below_the_limit", () => {
    expect(match([0, 1, 0], [bob])).toBeNull();
    expect(match([MIN_SIMILARITY - 0.01, 0, 0], [ada])).toBeNull();
  });
  it("names_nobody_when_two_people_are_as_likely", () => {
    expect(match([0.707, 0, 0.707], [{ personId: ada.personId, vectors: [[1, 0, 0]] }, bob])).toBeNull();
  });
});

describe("RecognitionService", () => {
  async function setUp(finder: FaceFinder) {
    const templates = await FaceTemplates.load(new MemoryDatabase(), true);
    const sent: DeviceFrame[] = [];
    const published: ServerMessage[] = [];
    let isAsking = true;
    const cameraPeople: string[] = [];
    const service = new RecognitionService(
      { sendToDevice: (_id, frame) => sent.push(frame) > 0, announce: (message) => void published.push(message) },
      { enrolledOn: () => [ada.personId], enrolledForCameras: () => cameraPeople, isAsking: () => isAsking },
      templates, finder,
    );
    const picture = (personId?: string) => service.onPicturePart("dev-1", { ref: 7, personId, data: "AAAA", end: true });
    return { templates, sent, published, picture, service, cameraPeople, stopAsking: () => { isAsking = false; } };
  }
  const oneFace: FaceFinder = async () => [{ box: [0, 0, 1, 1], embedding: [1, 0, 0] }];
  const settled = () => new Promise((resolve) => setImmediate(resolve));

  it("keeps_signatures_only_once_the_enrolment_succeeded_and_then_recognises", async () => {
    const { templates, sent, published, picture } = await setUp(oneFace);
    picture(ada.personId);
    expect(templates.of(ada.personId)).toBeUndefined();
    await templates.keep("dev-1", ada.personId);
    picture();
    await settled();
    expect(sent.at(-1)).toMatchObject({ type: "face.seen", payload: { ref: 7, faces: [{ personId: ada.personId, similarity: 1 }] } });
    expect(published.at(-1)).toMatchObject({ type: "people.seen", deviceId: "dev-1", personIds: [ada.personId], unknown: 0 });
  });
  it("tells_the_console_where_the_faces_are_only_for_pictures_of_the_video", async () => {
    const { published, service } = await setUp(oneFace);
    service.onPicturePart("dev-1", { ref: 1, data: "AAAA", end: true });
    await settled();
    expect(published.at(-1)).not.toHaveProperty("faces");
    service.onPicturePart("dev-1", { ref: 2, data: "AAAA", end: true, fromVideo: true });
    await settled();
    expect(published.at(-1)).toMatchObject({ faces: [{ box: [0, 0, 1, 1] }] });
  });
  it("looks_at_the_video_of_a_camera_now_and_then_and_sends_it_nothing", async () => {
    const { published, sent, service } = await setUp(oneFace);
    service.onCameraFrame("cam-1", "AAAA");
    await settled();
    service.onCameraFrame("cam-1", "AAAA"); // too soon after the first
    await settled();
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({ type: "people.seen", deviceId: "cam-1", faces: [{ box: [0, 0, 1, 1] }] });
    expect(sent).toEqual([]);
  });
  it("names_on_a_camera_only_who_consented_to_cameras", async () => {
    const { published, service, templates, picture, cameraPeople } = await setUp(oneFace);
    picture(ada.personId);
    await templates.keep("dev-1", ada.personId);
    service.onCameraFrame("cam-1", "AAAA");
    await settled();
    expect(published.at(-1)).toMatchObject({ personIds: [], unknown: 1 });
    cameraPeople.push(ada.personId);
    service.onCameraFrame("cam-2", "AAAA");
    await settled();
    expect(published.at(-1)).toMatchObject({ personIds: [ada.personId], unknown: 0 });
  });
  it("keeps_nothing_of_a_declined_or_unasked_enrolment", async () => {
    const { templates, picture, stopAsking } = await setUp(oneFace);
    picture(ada.personId);
    templates.discard("dev-1");
    await templates.keep("dev-1", ada.personId);
    stopAsking();
    picture(ada.personId);
    await templates.keep("dev-1", ada.personId);
    expect(templates.of(ada.personId)).toBeUndefined();
  });
  it("tells_the_device_to_look_for_itself_when_the_service_fails", async () => {
    const { sent, picture } = await setUp(async () => { throw new Error("down"); });
    picture();
    await settled();
    expect(sent.at(-1)).toMatchObject({ payload: { ref: 7, failed: true } });
  });
});
