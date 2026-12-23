import type { CampusMap } from "@ctos/contract";
import { describe, expect, it } from "vitest";
import seed from "./marseille-adriana.json" with { type: "json" };
import { HelpRequests } from "./helpRequests.js";
import type { CampusHelpRequest } from "../smartcampus/smartCampusService.js";

const map = seed as unknown as CampusMap;
const near = map.places.find((place) => place.id === "G:sortie-1")!;
const far = map.places.find((place) => place.levelId === "G" && place.id !== near.id && place.kind !== "lift")!;

function setup(placed: string | null = near.id) {
  const answers: Array<{ id: string; state: string; message?: string }> = [];
  const opened: Array<{ id: string; tab: string; kind: string }> = [];
  const drawn: number[] = [];
  const notes: string[] = [];
  const help = new HelpRequests({
    campus: {
      takeRequests: async () => [],
      answerRequest: async (id, state, message) => void answers.push({ id, state, ...(message && { message }) }),
      openScreen: async (id, request) => (opened.push({ id, tab: request.tab, kind: request.kind }), { screenId: "S1" }),
      draw: async (_id, _screen, request) => void drawn.push(request.strokes.length),
      placeOf: () => placed ?? undefined,
    },
    map: () => map,
    note: (text) => void notes.push(text),
  });
  return { help, answers, opened, drawn, notes };
}

const door = (extra: Partial<CampusHelpRequest>): CampusHelpRequest => ({ requestId: "R1", deviceId: "sc:D1", deviceName: "Door B12", kind: "directions", ...extra });

describe("help requests from door units", () => {
  it("draws the way on the door and says it answered", async () => {
    const { help, answers, opened, drawn } = setup();
    await help.handle(door({ destination: { id: "r1", label: far.name } }));
    expect(opened).toEqual([{ id: "sc:D1", tab: `To ${far.name}`.slice(0, 40), kind: "navigation" }]);
    expect(drawn.length).toBeGreaterThan(0);
    expect(answers).toEqual([{ id: "R1", state: "answered" }]);
  });

  it("finds a place by the part of 'B12 · Name' that the map knows", async () => {
    const { help, answers } = setup();
    await help.handle(door({ destination: { id: "r1", label: `X99 · ${far.name}` } }));
    expect(answers[0]?.state).toBe("answered");
  });

  it("declines with the reason when the door is not on the map or the place is unknown", async () => {
    const unplaced = setup(null);
    await unplaced.help.handle(door({ destination: { id: "r1", label: far.name } }));
    expect(unplaced.answers[0]).toMatchObject({ state: "declined", message: expect.stringContaining("not marked") });
    const unknown = setup();
    await unknown.help.handle(door({ destination: { id: "r1", label: "the moon" } }));
    expect(unknown.answers[0]?.state).toBe("declined");
  });

  it("passes a question on to the people of ctOS and does not pretend it was answered by an AI", async () => {
    const { help, answers, notes, opened } = setup();
    await help.handle(door({ kind: "ask", text: "Where is the printer?", clearedBy: "Olga" }));
    expect(notes).toEqual(["Door B12: Olga asks the AI: Where is the printer?"]);
    expect(opened[0]?.kind).toBe("text");
    expect(answers[0]).toMatchObject({ state: "answered", message: "Request passed on to ctOS" });
  });
});
