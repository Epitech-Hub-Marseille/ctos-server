import { readFileSync } from "node:fs";
import express, { type RequestHandler, type Response } from "express";
import { API_KEY_PREFIX, type ApiKey } from "@ctos/contract";
import { z } from "zod";
import type { ApiKeyService } from "../auth/apiKeys.js";
import { HttpError } from "../auth/errors.js";
import { canSeeDevice, keyPrincipal } from "../auth/keyAccess.js";
import { describeFaces } from "./aiFaces.js";
import { AiShell, type ShellDependencies } from "./aiShell.js";
import { aiIdOf, type AiSessions } from "./aiSessions.js";
import type { MessageService } from "../messages/messageService.js";
import type { AiViews, ViewMode } from "./aiViews.js";
import type { CampusStore } from "../campus/campusStore.js";
import type { Navigator } from "../campus/navigator.js";
import { minimapOf } from "./minimap.js";

const HUD_SCRIPT = readFileSync(new URL("./hud/hud.js", import.meta.url), "utf8");
const HUD_STYLE = readFileSync(new URL("./hud/hud.css", import.meta.url), "utf8");
const AI_ID = /^[0-9a-f-]{36}$/;
const COMMAND_MAX_CHARS = 2000;
/** Below the usual 30 s a proxy waits for an answer. */
const MAX_TRANSCRIPT_WAIT_MS = 25_000;
/** Lines of speech the visual shell shows. */
const VIEW_VOICE_LINES = 6;

export interface AiRouteDependencies {
  /** The map of the building and the robots on it, for the minimap of the visual shell. */
  campus: { store: Pick<CampusStore, "get">; navigator: Pick<Navigator, "allPoses" | "missions"> };
  apiKeys: ApiKeyService;
  sessions: AiSessions;
  views: AiViews;
  messages: MessageService;
  shell: Omit<ShellDependencies, "sessions">;
  deviceName: (deviceId: string) => string | undefined;
  /** The photo of a profile as the reader may see it: nothing for a restricted one. JPEG, base64. */
  personPhoto: (user: ReturnType<typeof keyPrincipal>, personId: string) => string | undefined;
}

type KeyResponse = Response<unknown, { key: ApiKey }>;

/** The page a browser opens. It holds no data: the script reads the pictures and the log with the view token it carries. */
function hudPage(aiId: string, mode: ViewMode, token: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">`
    + `<title>ctOS visual shell</title><link rel="stylesheet" href="/api/ai/assets/hud.css"></head>`
    + `<body data-ai="${aiId}" data-mode="${mode}" data-token="${token}"><div id="app"></div><script src="/api/ai/assets/hud.js"></script></body></html>`;
}

/**
 * Everything under /api/ai: the control shell and the visual shell of an AI, and the pages with which
 * people look at it (decision 0020). The id of an AI is the id of its key.
 */
export function aiRoutes(deps: AiRouteDependencies): express.Router {
  const router = express.Router();

  /** The AI itself: a key with the shell scope, and only for its own id. */
  const asAi: RequestHandler = async (req, res, next) => {
    try {
      const header = req.headers.authorization ?? "";
      const secret = header.startsWith("Bearer ") ? header.slice(7) : "";
      const key = secret.startsWith(API_KEY_PREFIX) ? await deps.apiKeys.authenticate(secret) : null;
      if (!key) throw new HttpError(401, "unauthorized", "Send the API key of the AI as a bearer token");
      if (!key.scopes.includes("ai:shell")) throw new HttpError(403, "forbidden", "This API key does not have the scope ai:shell");
      if (req.params.aiId && req.params.aiId !== aiIdOf(key)) throw new HttpError(403, "forbidden", "This is not the id of your key");
      res.locals.key = key;
      next();
    } catch (error) {
      next(error);
    }
  };

  /** A person with a view token, for the pages. The mode says how much they may read. */
  const asViewer = (...modes: ViewMode[]): RequestHandler => (req, _res, next) => {
    const mode = deps.views.modeOf(String(req.headers["x-view-token"] ?? ""), String(req.params.aiId));
    if (!mode || !modes.includes(mode)) return next(new HttpError(403, "forbidden", "Open the view again from the console"));
    next();
  };

  /** The faces in view of a camera as this key's access level allows it to know them. */
  const facesFor = (key: ApiKey, deviceId: string) => describeFaces(deps.sessions.marksOf(deviceId), deps.shell.people(keyPrincipal(key)));
  const cameraEntry = (key: ApiKey, frame: { deviceId: string }) => ({
    ...frame,
    name: deps.deviceName(frame.deviceId) ?? frame.deviceId,
    faces: facesFor(key, frame.deviceId),
  });

  router.get("/assets/hud.js", (_req, res) => void res.type("application/javascript").send(HUD_SCRIPT));
  router.get("/assets/hud.css", (_req, res) => void res.type("text/css").send(HUD_STYLE));

  router.get("/me", asAi, (_req, res: KeyResponse) => {
    const key = res.locals.key;
    res.json({ aiId: aiIdOf(key), name: key.name, scopes: key.scopes });
  });

  router.post("/:aiId/shell", asAi, express.json({ limit: "16kb" }), (req, res: KeyResponse, next) => {
    const { command, onBehalfOf } = z.object({
      command: z.string().min(1).max(COMMAND_MAX_CHARS),
      onBehalfOf: z.number().int().positive().optional(),
    }).parse(req.body);
    const requester = onBehalfOf === undefined ? undefined : deps.messages.senderOf(aiIdOf(res.locals.key), onBehalfOf);
    const shell = new AiShell(res.locals.key, { ...deps.shell, sessions: deps.sessions }, requester);
    shell.run(command).then((result) => void res.json(result), next);
  });

  /** What the AI looks at, without any interface: the latest picture of each camera it has open. */
  router.get("/:aiId/visualShell", asAi, (req, res: KeyResponse) => {
    const key = res.locals.key;
    const frames = deps.sessions.framesOf(aiIdOf(key)).filter((frame) => canSeeDevice(key, frame.deviceId));
    if (req.query.format === "jpeg") {
      const frame = frames.find((candidate) => candidate.deviceId === req.query.device) ?? frames[0];
      if (!frame) throw new HttpError(404, "not_found", "No camera picture yet, turn a camera on with the shell");
      res.type("image/jpeg").send(Buffer.from(frame.jpeg, "base64"));
      return;
    }
    res.json({
      aiId: aiIdOf(key),
      cameras: frames.map((frame) => cameraEntry(key, frame)),
    });
  });

  /** The live transcript: answers as soon as something new was said, or empty after `waitMs`. */
  router.get("/:aiId/transcript", asAi, (req, res: KeyResponse, next) => {
    const key = res.locals.key;
    if (!key.scopes.includes("devices:listen")) throw new HttpError(403, "forbidden", "This API key does not have the scope devices:listen");
    const query = z.object({
      after: z.coerce.number().int().min(0).default(0),
      waitMs: z.coerce.number().int().min(0).max(MAX_TRANSCRIPT_WAIT_MS).default(0),
    }).parse(req.query);
    deps.shell.hearing.next(aiIdOf(key), query.after, query.waitMs).then((lines) => {
      res.set("Cache-Control", "no-store").json({
        listening: deps.shell.hearing.listenedBy(aiIdOf(key)),
        lines: lines.map((line) => ({ ...line, device: deps.deviceName(line.deviceId) ?? line.deviceId })),
      });
    }, next);
  });

  const requireMessages = (key: ApiKey) => {
    if (!key.scopes.includes("ai:messages")) throw new HttpError(403, "forbidden", "This API key does not have the scope ai:messages");
  };

  /** What people wrote to the AI: answers as soon as somebody writes, or empty after `waitMs`. */
  router.get("/:aiId/messages", asAi, (req, res: KeyResponse, next) => {
    requireMessages(res.locals.key);
    const query = z.object({
      after: z.coerce.number().int().min(0).default(0),
      waitMs: z.coerce.number().int().min(0).max(MAX_TRANSCRIPT_WAIT_MS).default(0),
    }).parse(req.query);
    deps.messages.incoming(aiIdOf(res.locals.key), query.after, query.waitMs)
      .then((messages) => void res.set("Cache-Control", "no-store").json({ messages }), next);
  });

  router.post("/:aiId/messages", asAi, express.json({ limit: "16kb" }), (req, res: KeyResponse) => {
    requireMessages(res.locals.key);
    const { to, text } = z.object({ to: z.string().min(1).max(256), text: z.string().trim().min(1).max(COMMAND_MAX_CHARS) }).parse(req.body);
    res.status(201).json(deps.messages.fromAssistant(aiIdOf(res.locals.key), to, text));
  });

  /** What the view draws of the listening, undefined while the AI listens to nothing. */
  const voiceOf = (aiId: string) => {
    const devices = deps.shell.hearing.listenedBy(aiId);
    const latest = devices.at(-1);
    if (!latest) return undefined;
    return {
      device: deps.deviceName(latest) ?? latest,
      levels: deps.shell.hearing.levelsOf(latest),
      lines: deps.shell.hearing.heardBy(aiId).slice(-VIEW_VOICE_LINES).map((line) => line.text),
    };
  };

  const minimapFor = (aiId: string) => {
    const wanted = deps.sessions.session(aiId).ui.map;
    return wanted?.on ? minimapOf(deps.campus.store.get(), deps.campus.navigator.allPoses(), deps.campus.navigator.missions(), (id) => deps.deviceName(id) ?? id, wanted.levelId) : undefined;
  };

  const page = (mode: ViewMode): RequestHandler => (req, res, next) => {
    const aiId = String(req.params.aiId);
    const token = AI_ID.test(aiId) ? deps.views.redeem(String(req.query.ticket ?? ""), aiId, mode) : null;
    if (!token) return next(new HttpError(403, "forbidden", "Open this page from the console, its ticket is good once for a minute"));
    res.set("Cache-Control", "no-store").type("html").send(hudPage(aiId, mode, token));
  };
  router.get("/:aiId/visualShellHuman", page("human"));
  router.get("/:aiId/visualShellHumanified", page("humanified"));

  router.get("/:aiId/view/frames", asViewer("human", "humanified"), (req, res) => {
    const aiId = String(req.params.aiId);
    const key = deps.apiKeys.list().find((candidate) => candidate.id === aiId);
    if (!key) throw new HttpError(404, "not_found", "No AI has this id");
    res.set("Cache-Control", "no-store").json({
      cameras: deps.sessions.framesOf(aiId).map((frame) => cameraEntry(key, frame)),
      ui: deps.sessions.session(aiId).ui,
      voice: voiceOf(aiId),
      map: minimapFor(aiId),
    });
  });

  /** The minimap is switched from the view too: a tap on its tile, as with the shell verb. A level may be asked for. */
  router.post("/:aiId/view/minimap", asViewer("human", "humanified"), express.json({ limit: "1kb" }), (req, res) => {
    const aiId = String(req.params.aiId);
    const { levelId } = z.object({ levelId: z.string().max(40).optional() }).parse(req.body ?? {});
    const ui = deps.sessions.session(aiId).ui;
    ui.map = levelId ? { on: true, levelId } : { on: !ui.map?.on, levelId: ui.map?.levelId };
    res.json(ui.map);
  });

  /** A photo for a card, read with the access level of the AI, so a restricted profile has none. */
  router.get("/:aiId/view/photo/:personId", asViewer("human", "humanified"), (req, res) => {
    const key = deps.apiKeys.list().find((candidate) => candidate.id === String(req.params.aiId));
    const photo = key && deps.personPhoto(keyPrincipal(key), String(req.params.personId));
    if (!photo) throw new HttpError(404, "not_found", "No photo");
    res.set("Cache-Control", "private, max-age=60").type("image/jpeg").send(Buffer.from(photo, "base64"));
  });

  /** Only the humanified view reads what the AI said and was answered. */
  router.get("/:aiId/view/log", asViewer("humanified"), (req, res) => {
    const after = Number(req.query.after) || 0;
    res.set("Cache-Control", "no-store").json({ entries: deps.sessions.logAfter(String(req.params.aiId), after) });
  });

  return router;
}
