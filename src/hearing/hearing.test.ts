import { describe, expect, it } from "vitest";
import { HearingService, IDLE_STOP_MS } from "./hearingService.js";
import { Utterances } from "./utterances.js";

/** 100 ms of PCM at a steady loudness. */
const piece = (amplitude: number) => {
  const pcm = Buffer.alloc(3200);
  for (let index = 0; index < 1600; index++) pcm.writeInt16LE(index % 2 ? amplitude : -amplitude, index * 2);
  return pcm;
};
const speech = piece(4000);
const silence = piece(20);

describe("Utterances", () => {
  const cut = (pieces: Buffer[]) => {
    const utterances = new Utterances();
    return pieces.map((next) => utterances.add(next)).filter((found) => found !== null);
  };

  it("ends_an_utterance_at_a_pause_and_keeps_what_came_just_before_it", () => {
    const [found] = cut([silence, silence, silence, silence, ...Array(5).fill(speech), ...Array(7).fill(silence)]);
    expect(found!.length).toBe(15 * 3200);
  });

  it("ignores_silence_and_clicks", () => {
    expect(cut([speech, ...Array(10).fill(silence)])).toEqual([]);
  });

  it("cuts_a_long_talk_without_waiting_for_a_pause", () => {
    expect(cut(Array(170).fill(speech))).toHaveLength(2);
  });
});

describe("HearingService", () => {
  const sayOnce = (hearing: HearingService, deviceId: string) => {
    for (const next of [...Array(5).fill(speech), ...Array(8).fill(silence)]) hearing.onAudio(deviceId, next.toString("base64"));
  };

  it("gives_each_listener_only_what_was_said_while_it_listened", async () => {
    const switched: string[] = [];
    const hearing = new HearingService(async () => "hello", (deviceId, aiId, isOn) => switched.push(`${deviceId} ${aiId} ${isOn}`));
    hearing.listen("cam", "first");
    sayOnce(hearing, "cam");
    await hearing.settled();
    hearing.listen("cam", "second");
    expect(hearing.heardBy("first").map((line) => line.text)).toEqual(["hello"]);
    expect(hearing.heardBy("second")).toEqual([]);
    hearing.stop("cam", "first");
    expect(hearing.heardBy("first")).toEqual([]);
    expect(switched).toEqual(["cam first true", "cam second true", "cam first false"]);
  });

  it("answers_a_waiting_reader_as_soon_as_words_arrive", async () => {
    const hearing = new HearingService(async () => "open the door", () => undefined);
    hearing.listen("cam", "ai");
    const waiting = hearing.next("ai", 0, 5000);
    sayOnce(hearing, "cam");
    expect((await waiting).map((line) => line.text)).toEqual(["open the door"]);
  });

  it("lets_the_microphone_go_when_the_ai_stopped_reading", () => {
    let time = 0;
    const hearing = new HearingService(async () => "", () => undefined, () => time);
    hearing.listen("cam", "ai");
    time = IDLE_STOP_MS;
    hearing.dropIdle();
    expect(hearing.listenedBy("ai")).toEqual([]);
  });
});
