import { describe, expect, it } from "vitest";
import type { DeviceActivity, FleetService } from "../fleet/fleet.js";
import { AnnouncementService } from "./announcementService.js";
import { CAMERA_SOUNDS, cameraSound } from "./cameraSounds.js";
import { DeviceVolumes } from "./deviceVolumes.js";
import { RATE } from "./dsp.js";

function setUp() {
  const clock = { now: 0 };
  const sent: string[] = [];
  const said: string[] = [];
  let listener: (activity: DeviceActivity) => void = () => undefined;
  const fleet = {
    onActivity: (given: typeof listener) => { listener = given; },
    canAnnounce: () => true,
    listDevices: () => [{ id: "dev-1" }],
    takeControl: () => undefined,
    sendAnnouncement: (_id: string, sound: string) => sent.push(sound),
  } as unknown as FleetService;
  const voice = async (sentence: string) => { said.push(sentence); return Buffer.alloc(3200); };
  const service = new AnnouncementService(fleet, () => undefined, voice, () => clock.now, DeviceVolumes.inMemory());
  return { clock, sent, said, service, happen: (activity: DeviceActivity) => listener(activity) };
}

const taken: DeviceActivity = { kind: "override", deviceId: "dev-1", actor: "monika", role: "operator", isAgent: true };
const watched: DeviceActivity = { kind: "observation", deviceId: "dev-1", actor: "AI monika", isAgent: true };

describe("announcements about agents", () => {
  it("says_nothing_when_an_agent_takes_control", async () => {
    const { service, said, sent, happen } = setUp();
    happen(taken);
    await service.settled();
    expect(said).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("says_nothing_when_an_agent_moves_the_robot", async () => {
    const { service, said, happen } = setUp();
    happen({ kind: "movement", deviceId: "dev-1", actor: "AI monika", isAgent: true });
    await service.settled();
    expect(said).toEqual([]);
  });

  it("keeps_the_buzz_for_a_critical_announcement_requested_by_an_agent", async () => {
    const { service, sent } = setUp();
    service.announce({ kind: "lockdown", deviceId: "dev-1" }, { username: "api-key:monika", displayName: "API key monika" });
    await service.settled();
    expect(sent).toHaveLength(1);
  });

  it("keeps_the_buzz_for_a_failure_even_for_an_agent_order", async () => {
    const { service, said, happen } = setUp();
    happen({ kind: "failure", deviceId: "dev-1", label: "Open door", reason: "Jammed" });
    await service.settled();
    expect(said[0]).toContain("Error");
  });

  it("still_announces_a_person_taking_control", async () => {
    const { service, said, happen } = setUp();
    happen({ ...taken, isAgent: false });
    await service.settled();
    expect(said).toHaveLength(1);
  });

  it("beeps_instead_of_speaking_when_an_agent_opens_a_camera", async () => {
    const { service, said, sent, happen } = setUp();
    happen(watched);
    await service.settled();
    expect(said).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(Buffer.from(sent[0]!, "base64").length).toBe(cameraSound("blip-tone").length * 2);
  });

  it("beeps_once_for_an_agent_that_opens_a_camera_twice_in_a_row", async () => {
    const { clock, service, sent, happen } = setUp();
    happen(watched);
    clock.now = 500;
    happen(watched);
    clock.now = 10_000;
    happen(watched);
    await service.settled();
    expect(sent).toHaveLength(2);
  });
});

describe("the camera sounds", () => {
  it.each(CAMERA_SOUNDS)("%s_is_a_short_sound_below_the_loudness_of_the_voice", (name) => {
    const sound = cameraSound(name);
    expect((sound.length / RATE) * 1000).toBeGreaterThan(90);
    expect((sound.length / RATE) * 1000).toBeLessThan(150);
    expect(Math.max(...sound.map(Math.abs))).toBeLessThan(0.2);
  });

  it("plays_the_sound_that_is_configured", async () => {
    const clock = { now: 0 };
    const sent: string[] = [];
    let listener: (activity: DeviceActivity) => void = () => undefined;
    const fleet = {
      onActivity: (given: typeof listener) => { listener = given; },
      canAnnounce: () => true,
      sendAnnouncement: (_id: string, sound: string) => sent.push(sound),
    } as unknown as FleetService;
    const service = new AnnouncementService(fleet, () => undefined, null, () => clock.now, DeviceVolumes.inMemory(), "tone-blip");
    listener(watched);
    await service.settled();
    expect(Buffer.from(sent[0]!, "base64").length).toBe(cameraSound("tone-blip").length * 2);
  });
});
