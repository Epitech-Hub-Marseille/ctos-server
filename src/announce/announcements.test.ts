import type { Role } from "@ctos/contract";
import { describe, expect, it } from "vitest";
import type { DeviceActivity, DeviceFrame, FleetService } from "../fleet/fleet.js";
import { ChimeSettings } from "./chimeSettings.js";
import { AnnouncementService } from "./announcementService.js";
import { DeviceVolumes } from "./deviceVolumes.js";
import { Announcer, MOVEMENT_QUIET_MS, REPEAT_QUIET_MS, SAME_PERSON_QUIET_MS } from "./announcer.js";
import { atVolume, onAir } from "./radio.js";
import { sentences, spoken, typed } from "./sentences.js";

const override: DeviceActivity = { kind: "override", deviceId: "dev-1", actor: "Ada Martin", role: "admin" as Role };

function setUp() {
  const clock = { now: 0 };
  const announcer = new Announcer(() => clock.now, (id) => (id === "ppl-1" ? "Bob" : undefined));
  return { clock, announcer };
}

describe("Announcer", () => {
  it("names_who_takes_control", () => {
    expect(setUp().announcer.announcementFor(override)?.sentence).toBe("C T O S. Remote override engaged. Administrator Ada Martin has taken control.");
  });
  it("stays_silent_while_the_same_person_takes_control_again_and_again", () => {
    const { clock, announcer } = setUp();
    announcer.announcementFor(override);
    clock.now = SAME_PERSON_QUIET_MS - 1;
    announcer.announcementFor({ kind: "released", deviceId: "dev-1", actor: "Ada Martin" });
    clock.now += SAME_PERSON_QUIET_MS - 1;
    expect(announcer.announcementFor(override)).toBeNull();
    clock.now += SAME_PERSON_QUIET_MS;
    expect(announcer.announcementFor(override)).not.toBeNull();
  });
  it("announces_somebody_else_at_once", () => {
    const { announcer } = setUp();
    announcer.announcementFor(override);
    expect(announcer.announcementFor({ ...override, actor: "Camille" })?.sentence).toContain("Camille");
  });
  it("does_not_announce_watching_by_who_already_controls", () => {
    const { announcer } = setUp();
    announcer.announcementFor(override);
    expect(announcer.announcementFor({ kind: "observation", deviceId: "dev-1", actor: "Ada Martin" })).toBeNull();
  });
  it("names_the_followed_person_and_ignores_other_commands", () => {
    const { announcer } = setUp();
    const command = { kind: "command", deviceId: "dev-1" } as const;
    expect(announcer.announcementFor({ ...command, action: "follow_person", params: { personId: "ppl-1" } })?.sentence).toContain("Now following Bob");
    expect(announcer.announcementFor({ ...command, action: "drive", params: {} })).toBeNull();
  });
});

describe("importance", () => {
  it("buzzes_for_a_taken_control_and_for_an_error_but_not_for_watching", () => {
    const { announcer } = setUp();
    expect(announcer.announcementFor({ ...override, actor: "Camille" })?.isImportant).toBe(true);
    expect(announcer.announcementFor({ kind: "observation", deviceId: "dev-1", actor: "Ada" })?.isImportant).toBe(false);
    expect(announcer.announcementFor({ kind: "failure", deviceId: "dev-1", label: "Follow a person", reason: "Start the camera first" }))
      .toEqual({ sentence: "C T O S. Error. Follow a person failed. Start the camera first.", isImportant: true });
  });
  it("says_the_same_error_once_a_minute", () => {
    const { clock, announcer } = setUp();
    const failure: DeviceActivity = { kind: "failure", deviceId: "dev-1", label: "Return to base", reason: "" };
    expect(announcer.announcementFor(failure)).not.toBeNull();
    expect(announcer.announcementFor(failure)).toBeNull();
    clock.now = REPEAT_QUIET_MS;
    expect(announcer.announcementFor(failure)).not.toBeNull();
  });
});

describe("movement", () => {
  const movement: DeviceActivity = { kind: "movement", deviceId: "dev-1", actor: "Ada Martin" };

  it("is_announced_when_driving_starts_again_though_control_was_announced_long_before", () => {
    const { clock, announcer } = setUp();
    announcer.announcementFor(override);
    clock.now = 60_000;
    expect(announcer.announcementFor(movement))
      .toEqual({ sentence: "C T O S. Remote override. Ada Martin is moving this unit.", isImportant: true });
  });
  it("is_announced_once_for_a_drive_and_again_after_standing_still", () => {
    const { clock, announcer } = setUp();
    expect(announcer.announcementFor(movement)).not.toBeNull();
    clock.now = MOVEMENT_QUIET_MS - 1;
    expect(announcer.announcementFor(movement)).toBeNull();
    clock.now += MOVEMENT_QUIET_MS - 1;
    expect(announcer.announcementFor(movement)).toBeNull();
    clock.now += MOVEMENT_QUIET_MS;
    expect(announcer.announcementFor(movement)).not.toBeNull();
  });
  it("adds_nothing_to_the_line_of_the_drive_that_took_control", () => {
    const { announcer } = setUp();
    announcer.announcementFor(override);
    expect(announcer.announcementFor(movement)).toBeNull();
  });
});

describe("spoken", () => {
  it("reads_a_login_as_a_name_and_drops_markup", () => {
    expect(spoken("ada.martin <vtml_pause>")).toBe("ada martin vtml pause");
  });
  it("keeps_the_punctuation_of_typed_text_and_drops_markup", () => {
    expect(typed("Hello, <break/> there!  Ready?")).toBe("Hello, break there! Ready?");
  });
  it("keeps_curly_apostrophes_ellipses_and_percentages", () => {
    expect(typed("J’ai vu l‘écran… à 97%")).toBe("J'ai vu l'écran... à 97%");
  });
  it("puts_the_subject_into_an_override_of_another_system", () => {
    expect(sentences.external("door_override", "Ada", "Server room")).toBe("C T O S. Door control override. Server room. Authorised by Ada.");
  });
});

describe("AnnouncementService", () => {
  const user = { username: "ada", displayName: "Ada" };

  function service(canAnnounce = true) {
    const said: string[] = [];
    const speakers: (string | undefined)[] = [];
    const sent: string[] = [];
    let listener: (activity: DeviceActivity) => void = () => undefined;
    const fleet = {
      onActivity: (given: typeof listener) => { listener = given; },
      canAnnounce: () => canAnnounce,
      listDevices: () => [{ id: "dev-1" }],
      takeControl: () => undefined,
      sendAnnouncement: (_id: string, sound: DeviceFrame["type"] | string) => sent.push(sound),
    } as unknown as FleetService;
    // These tests are about what is said and how loud, so the sound of ctOS opens them as it always did.
    const chimes = ChimeSettings.inMemory();
    void chimes.set({ normal: "ctos", critical: "ctos", notice: "ctos", emergency: "ctos" });
    const announcements = new AnnouncementService(fleet, () => undefined, async (sentence, speaker) => {
      said.push(sentence);
      speakers.push(speaker);
      return Buffer.from([0, 64]);
    }, Date.now, DeviceVolumes.inMemory(), "blip-tone", chimes);
    return { announcements, said, speakers, sent, happen: (activity: DeviceActivity) => listener(activity) };
  }

  it("speaks_what_overrides_a_device", async () => {
    const { announcements, said, sent, happen } = service();
    happen(override);
    await announcements.settled();
    expect(said).toHaveLength(1);
    expect(sent).toEqual([atVolume(onAir(Buffer.from([0, 64]), true), 170).toString("base64")]);
  });
  it("says_typed_text_in_the_announcer_voice", async () => {
    const { announcements, said } = service();
    announcements.speak("dev-1", "Please stand back.", { ...user, role: "operator" });
    await announcements.settled();
    expect(said).toEqual(["Please stand back."]);
  });
  it("says_typed_text_in_the_voice_of_the_speaker_named", async () => {
    const { announcements, speakers } = service();
    announcements.speak("dev-1", "Salut.", { ...user, role: "operator" }, "monika");
    announcements.speak("dev-1", "Please stand back.", { ...user, role: "operator" });
    await announcements.settled();
    expect(speakers).toEqual(["monika", undefined]);
  });
  it("previews_a_voice_without_sending_anything_to_a_device", async () => {
    const { announcements, speakers, sent } = service();
    const speech = await announcements.preview("Salut.", "monika");
    // Over the radio, like the announcer.
    expect(speech).toEqual(onAir(Buffer.from([0, 64]), false));
    expect(speakers).toEqual(["monika"]);
    expect(sent).toEqual([]);
  });
  it("plays_each_kind_of_sound_at_the_volume_of_its_channel", async () => {
    const { announcements, sent, happen } = service();
    await announcements.setVolumes("dev-1", { critical: 120, normal: 80, monika: 50 }, "ada");
    happen(override);
    announcements.speak("dev-1", "Please stand back.", { ...user, role: "operator" });
    announcements.speak("dev-1", "Salut.", { ...user, role: "operator" }, "monika");
    await announcements.settled();
    const speech = Buffer.from([0, 64]);
    const expected = [[onAir(speech, true), 120], [onAir(speech, false), 80], [onAir(speech, false), 50]] as const;
    expect(sent).toEqual(expected.map(([sound, percent]) => atVolume(sound, percent).toString("base64")));
  });
  it("keeps_a_volume_saved_under_earlier_ranges_within_the_current_ones", async () => {
    const volumes = DeviceVolumes.inMemory();
    await volumes.set("dev-1", { critical: 200 });
    expect(volumes.get("dev-1").critical).toBe(170);
  });
  it("scales_soundboard_clips", async () => {
    const { announcements } = service();
    await announcements.setVolumes("dev-1", { soundboard: 50 }, "ada");
    const clip = { id: "snd-1", data: Buffer.from([0, 64]).toString("base64") };
    expect(Buffer.from(announcements.soundboardClip("dev-1", clip).data, "base64").readInt16LE(0)).toBe(8192);
  });
  it("says_an_override_of_another_system_once", async () => {
    const { announcements, said } = service();
    expect(announcements.announce({ kind: "door_override", subject: "Lab" }, user)).toBe(1);
    expect(announcements.announce({ kind: "door_override", subject: "Lab" }, user)).toBe(0);
    await announcements.settled();
    expect(said).toHaveLength(1);
  });
  it("synthesises_nothing_for_a_device_that_cannot_announce", async () => {
    const { announcements, said, happen } = service(false);
    happen(override);
    await announcements.settled();
    expect(said).toHaveLength(0);
    expect(() => announcements.announce({ kind: "lockdown", deviceId: "dev-1" }, user)).toThrow(/cannot announce/);
  });

  it("gives_the_campus_a_spoken_sentence_with_its_chime_as_a_wav_file", async () => {
    const { announcements, said } = service();
    const wav = await announcements.spokenWav("Emergency. Central lockdown.", true, "emergency");
    expect(said).toEqual(["Emergency. Central lockdown."]);
    expect(wav!.subarray(0, 4).toString()).toBe("RIFF");
    expect(wav!.subarray(8, 12).toString()).toBe("WAVE");
    expect(wav!.readUInt32LE(24)).toBe(16_000);
    expect(wav!.readUInt32LE(40)).toBe(wav!.length - 44);
    expect(wav!.length).toBeGreaterThan(1000);
  });
});
