import type { CampusMap, CampusScreenRequest } from "@ctos/contract";
import { log } from "../log.js";
import { navigationNote } from "./navigationNote.js";
import { NoRouteError } from "./routePlanner.js";
import type { CampusHelpRequest, SmartCampusService } from "../smartcampus/smartCampusService.js";

const WAIT_SECONDS = 20;
const RETRY_MS = 5000;
const STROKES_PER_MESSAGE = 40;
/** The answer stays on the door this long. */
const SCREEN_SECONDS = 180;

export interface HelpDeps {
  campus: Pick<SmartCampusService, "takeRequests" | "answerRequest" | "openScreen" | "draw" | "placeOf">;
  map: () => CampusMap;
  /** Puts a line where the people and AIs of ctOS read what happens. */
  note: (text: string) => void;
}

/**
 * Answers what visitors ask of ctOS on the door units of the campus. SmartCampus never calls ctOS, so this polls it.
 *
 * Directions are answered here: the way from where the door hangs on the map to the place asked for, drawn on the door like a
 * navigation note. A question for the AI and other help need a person or an AI of ctOS: they are written to the alerts, where
 * they are read, and the door says the request was passed on. Nothing here pretends an AI answered when none did.
 */
export class HelpRequests {
  private running = false;
  private unavailable = false;

  constructor(private readonly deps: HelpDeps) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.loop();
  }

  stop(): void {
    this.running = false;
  }

  private async loop(): Promise<void> {
    while (this.running) {
      try {
        const requests = await this.deps.campus.takeRequests(WAIT_SECONDS);
        this.unavailable = false;
        for (const request of requests) await this.handle(request);
      } catch (error) {
        // ctOS not linked, SmartCampus down or the integration off: try again later, quietly.
        if (!this.unavailable) log("campus help requests unavailable", { error: error instanceof Error ? error.message : String(error) });
        this.unavailable = true;
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
      }
    }
  }

  async handle(request: CampusHelpRequest): Promise<void> {
    try {
      if (request.kind === "directions") await this.directions(request);
      else await this.passOn(request);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      log("campus help request failed", { kind: request.kind, error: reason });
      await this.deps.campus.answerRequest(request.requestId, "declined", reason.slice(0, 200)).catch(() => undefined);
    }
  }

  private async directions(request: CampusHelpRequest): Promise<void> {
    const placeId = this.deps.campus.placeOf(request.deviceId);
    const label = request.destination?.label ?? "";
    // SmartCampus names a room "B12 · Turing": the map may know it by either part.
    const candidates = [label, ...label.split("·").map((part) => part.trim())].filter(Boolean);
    const map = this.deps.map();
    let note: ReturnType<typeof navigationNote> | null = null;
    let failure = "That place is not on the map";
    if (!placeId) failure = "This door is not marked on the map";
    else {
      for (const name of candidates) {
        try {
          note = navigationNote(map, placeId, name);
          break;
        } catch (error) {
          if (!(error instanceof NoRouteError || error instanceof Error)) throw error;
          failure = error.message;
          // A route that does not exist is the answer; a name the map does not know lets the next candidate try.
          if (!error.message.startsWith("The map has no place")) break;
        }
      }
    }
    if (!note) {
      await this.deps.campus.answerRequest(request.requestId, "declined", failure.slice(0, 200));
      return;
    }
    const screen: CampusScreenRequest = {
      tab: note.tab,
      kind: "navigation",
      title: note.title,
      lines: note.lines,
      header: { name: request.deviceName, info: "Directions" },
      expiresInSeconds: SCREEN_SECONDS,
    };
    const { screenId } = await this.deps.campus.openScreen(request.deviceId, screen, "ctOS");
    for (let i = 0; i < note.strokes.length; i += STROKES_PER_MESSAGE) {
      await this.deps.campus.draw(request.deviceId, screenId, { strokes: note.strokes.slice(i, i + STROKES_PER_MESSAGE), clear: false });
    }
    await this.deps.campus.answerRequest(request.requestId, "answered");
  }

  private async passOn(request: CampusHelpRequest): Promise<void> {
    const what = request.kind === "ask" ? "asks the AI" : "asks for help";
    this.deps.note(`${request.deviceName}: ${request.clearedBy ?? "someone"} ${what}: ${request.text ?? ""}`.slice(0, 400));
    await this.deps.campus.openScreen(
      request.deviceId,
      { tab: "ctOS", kind: "text", title: "Request received", lines: ["Your request was passed on to ctOS.", "Someone will answer on this screen."], expiresInSeconds: 60 },
      "ctOS",
    );
    await this.deps.campus.answerRequest(request.requestId, "answered", "Request passed on to ctOS");
  }
}
