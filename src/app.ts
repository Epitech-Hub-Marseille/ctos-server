import express, { type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { API_KEY_PREFIX, API_SCOPES, type AiSessionSummary, type ApiKey, type ApiScope, type Role, type SessionUser } from "@ctos/contract";
import { fingerprint, photoSchema } from "@ctos/contract/link";
import { z } from "zod";
import type { AlertService } from "./alerts/alertService.js";
import type { RtspCameras } from "./cameras/rtspCameras.js";
import type { DoorService } from "./doors/doorService.js";
import type { CampusStore } from "./campus/campusStore.js";
import type { Navigator } from "./campus/navigator.js";
import { parseCommandRequest } from "./console/commandRequest.js";
import { HttpError } from "./auth/errors.js";
import type { EntraAuthenticator } from "./auth/entra.js";
import { FailureTracker } from "./auth/failureTracker.js";
import type { ApiKeyService } from "./auth/apiKeys.js";
import { aiRoutes, type AiRouteDependencies } from "./ai/aiRoutes.js";
import { closeAllCameras } from "./ai/aiShell.js";
import type { AiSessions } from "./ai/aiSessions.js";
import type { MessageService } from "./messages/messageService.js";
import type { AiViews } from "./ai/aiViews.js";
import type { StillGrabber } from "./ai/stillGrabber.js";
import { keyPrincipal } from "./auth/keyAccess.js";
import type { GroupStore } from "./auth/groupStore.js";
import type { LdapAuthenticator } from "./auth/ldap.js";
import type { LocalAccounts } from "./auth/local.js";
import type { SessionService } from "./auth/session.js";
import type { SoundStore } from "./audio/soundStore.js";
import { TicketStore } from "./auth/tickets.js";
import type { FleetService } from "./fleet/fleet.js";
import type { DeviceRegistry } from "./fleet/registry.js";
import type { AnnouncementService } from "./announce/announcementService.js";
import { VOLUME_CHANNELS } from "./announce/deviceVolumes.js";
import type { PeopleService } from "./people/peopleService.js";
import type { MaintenanceCodes } from "./people/maintenanceCodes.js";
import type { CastService } from "./campus/castService.js";
import type { SmartCampusService } from "./smartcampus/smartCampusService.js";
import { CAMPUS_EMERGENCY_KINDS, type CampusBuildingTie } from "@ctos/contract";
import type { EmergencyService } from "./emergency/emergencyService.js";
import type { ProfileRequests } from "./people/profileRequests.js";
import type { PhoneService } from "./phone/phoneService.js";
import { log } from "./log.js";
import type { ClearanceService } from "./org/clearanceService.js";
import type { InfrastructureService } from "./org/infrastructureService.js";
import type { OrgService } from "./org/orgService.js";
import { LARGE_ORG_BODIES, organisationRoutes, resourceLinks } from "./org/routes.js";

export interface AppDependencies {
  sessions: SessionService;
  apiKeys: ApiKeyService;
  /** The control shell and visual shell of AIs, see decision 0020. */
  ai: { messages: MessageService; sessions: AiSessions; views: AiViews; grabber: StillGrabber; shell: AiRouteDependencies["shell"]; personPhoto: AiRouteDependencies["personPhoto"] };
  fleet: FleetService;
  registry: DeviceRegistry;
  groups: GroupStore;
  sounds: SoundStore;
  people: PeopleService;
  alerts: AlertService;
  cameras: RtspCameras;
  doors: DoorService;
  campus: { store: CampusStore; navigator: Navigator };
  org: OrgService;
  infrastructure: InfrastructureService;
  clearance: ClearanceService;
  profileRequests: ProfileRequests;
  maintenance: MaintenanceCodes;
  /** The AI network shutdown and the central lockdown (decision 0028). */
  emergency: EmergencyService;
  /** The campus (SmartCampus) ctOS is linked to, decision 0030. */
  smartCampus: SmartCampusService;
  casts: CastService;
  announcements: AnnouncementService;
  phones: PhoneService;
  local: LocalAccounts | null;
  ldap: { authenticator: LdapAuthenticator; name: string } | null;
  entra: { authenticator: EntraAuthenticator; name: string } | null;
  server: { publicKey: string; fingerprint: string };
  publicUrl: string;
  corsOrigin?: string;
  trustProxyHops: number;
  loginAttemptsPerMinute: number;
  enrollRequestsPerMinute: number;
}

const ROLE_RANK: Record<Role, number> = { viewer: 0, operator: 1, admin: 2 };

const MAX_KEY_DAYS = 365;
const apiKeyRequest = z.object({
  name: z.string().trim().min(1).max(64),
  scopes: z.array(z.enum(API_SCOPES)).min(1),
  deviceIds: z.array(z.string().min(1).max(64)).max(50).optional(),
  actions: z.array(z.string().min(1).max(64)).max(50).optional(),
  expiresInDays: z.number().int().min(1).max(MAX_KEY_DAYS),
});

const cameraRequest = z.object({
  name: z.string().trim().min(1).max(64),
  url: z.string().trim().min(1).max(500),
  username: z.string().max(128).optional(),
  password: z.string().max(128).optional(),
  onvifUrl: z.string().trim().max(500).optional(),
});

const doorRequest = z.object({
  name: z.string().trim().min(1).max(64),
  siteId: z.string().max(64).optional(),
  requiredLevelIds: z.array(z.string().max(64)).max(10).optional(),
  cameraDeviceId: z.string().max(64).optional(),
});

const groupGrantRequest = z.object({
  provider: z.enum(["ldap", "entra"]),
  group: z.string().trim().min(1).max(256),
  role: z.enum(["viewer", "operator", "admin"]),
  label: z.string().trim().max(64).optional(),
});

const SCREEN_IMAGE_PATH = /^\/api\/v1\/devices\/[^/]+\/screen-image\/?$/; // e.g. /api/v1/devices/dev-1/screen-image
const SCREEN_IMAGE_BODY_LIMIT = "2900kb"; // SERVER_MAX_ANIMATION_BYTES in base64, with room for the JSON
const screenImageRequest = z.object({ data: z.string().min(1) });
const SOUND_UPLOAD_PATH = /^\/api\/v1\/sounds\/?$/;
const SOUND_BODY_LIMIT = "1400kb"; // 30 seconds of PCM in base64, with room for the JSON
const MAX_TAGS = 20;
/** Names of departments, projects or systems, trimmed and without repeats. */
const tags = z.array(z.string().trim().min(1).max(48)).max(MAX_TAGS).default([]).transform((names) => [...new Set(names)]);
const personProfile = z.object({
  name: z.string().trim().min(1).max(64),
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
  role: z.enum(["admin", "operator", "normal"]),
  title: z.string().trim().max(80).optional(),
  phone: z.string().trim().max(40).optional(),
  managerId: z.string().max(64).optional(),
  startDate: z.iso.date().optional(),
  endDate: z.iso.date().optional(),
  notes: z.string().trim().max(2000).optional(),
  links: resourceLinks,
  departmentIds: tags,
  projects: tags,
  systems: tags,
  details: z.array(z.object({ label: z.string().trim().min(1).max(40), value: z.string().trim().min(1).max(200) })).max(MAX_TAGS).default([]),
});
const announcementRequest = z.object({
  kind: z.enum(["door_override", "lockdown", "system_override", "security_alert"]),
  subject: z.string().trim().max(80).optional(),
  deviceId: z.string().min(1).optional(),
});
const typedSpeechRequest = z.object({
  text: z.string().trim().min(1).max(300),
  /** One of the voices of voice/voices.py, without it the announcer speaks. */
  voice: z.enum(["monika"]).optional(),
});
const volumeRange = ({ min, max }: { min: number; max: number }) => z.number().int().min(min).max(max).optional();
const volumesRequest = z.strictObject({
  critical: volumeRange(VOLUME_CHANNELS.critical),
  normal: volumeRange(VOLUME_CHANNELS.normal),
  monika: volumeRange(VOLUME_CHANNELS.monika),
  soundboard: volumeRange(VOLUME_CHANNELS.soundboard),
});
const phoneRequest = z.object({
  server: z.string().trim(),
  port: z.number().int(),
  username: z.string().trim(),
  password: z.string().optional(),
  answerAfterSeconds: z.number().int(),
});
const soundUpload = z.object({ name: z.string().trim().min(1).max(40), data: z.string().min(1) });

const asyncHandler = (handler: (req: Request, res: Response) => Promise<void> | void): RequestHandler =>
  (req, res, next) => Promise.resolve(handler(req, res)).catch(next);

const limiter = (max: number) =>
  rateLimit({
    windowMs: 60_000,
    limit: max,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req, res) => void res.status(429).json({ code: "rate_limited", message: "Too many requests, slow down" }),
  });

export function createApp(deps: AppDependencies) {
  const app = express();
  const tickets = new TicketStore();
  const failures = new FailureTracker();
  const user = (res: Response) => res.locals.user as SessionUser;

  app.disable("x-powered-by");
  app.set("trust proxy", deps.trustProxyHops);
  const parseSmallBody = express.json({ limit: "16kb" });
  // Pictures and sounds are larger. Their routes parse the body themselves, after the session has been checked.
  const isLargeUpload = (req: Request) =>
    SCREEN_IMAGE_PATH.test(req.path) || LARGE_ORG_BODIES.test(req.path) || (req.method === "POST" && SOUND_UPLOAD_PATH.test(req.path));
  app.use((req, res, next) => (isLargeUpload(req) ? next() : parseSmallBody(req, res, next)));

  if (deps.corsOrigin) {
    app.use((req, res, next) => {
      res.set({
        "access-control-allow-origin": deps.corsOrigin!,
        "access-control-allow-headers": "authorization, content-type",
        "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
      });
      if (req.method === "OPTIONS") return void res.sendStatus(204);
      next();
    });
  }

  /**
   * Checks the bearer session and the minimum role, and puts the user in res.locals. An API key is
   * accepted only by a route that names the scope it needs: a route without one refuses every key, so
   * a new route is closed to keys until somebody decides it is open (decision 0019).
   */
  const guard = (minimum: Role, scope?: ApiScope): RequestHandler => async (req, res, next) => {
    try {
      const header = req.headers.authorization ?? "";
      const bearer = header.startsWith("Bearer ") ? header.slice(7) : "";
      if (bearer.startsWith(API_KEY_PREFIX)) return await guardKey(bearer, scope, res, next);
      const verified = bearer ? await deps.sessions.verify(bearer) : null;
      if (!verified) throw new HttpError(401, "unauthorized", "Missing, invalid or expired session, sign in again");
      if (ROLE_RANK[verified.role] < ROLE_RANK[minimum]) {
        throw new HttpError(403, "forbidden", `This needs the ${minimum} role`);
      }
      res.locals.user = verified;
      next();
    } catch (error) {
      next(error);
    }
  };

  async function guardKey(secret: string, scope: ApiScope | undefined, res: Response, next: NextFunction): Promise<void> {
    const key = await deps.apiKeys.authenticate(secret);
    if (!key) throw new HttpError(401, "unauthorized", "Unknown, revoked or ended API key");
    if (!scope || !key.scopes.includes(scope)) throw new HttpError(403, "forbidden", "This API key may not do that");
    res.locals.apiKey = key;
    res.locals.user = keyPrincipal(key);
    // What a key does is part of what its AI is seen doing, the shell writes its own lines.
    if (!res.req.originalUrl.startsWith("/api/ai/")) {
      res.on("finish", () => deps.ai.sessions.record(key.id, "api", `${res.req.method} ${res.req.originalUrl.split("?")[0]} ${res.statusCode}`));
    }
    next();
  }

  /** The device ids a key is limited to, or null for a session and for a key without a limit. */
  const limitOf = (res: Response): string[] | null => (res.locals.apiKey as ApiKey | undefined)?.deviceIds ?? null;

  /** For the routes under a device: a session needs the viewer role, a key only has to be valid. Its scope is checked by the route. */
  const anyCredential: RequestHandler = async (req, res, next) => {
    try {
      const header = req.headers.authorization ?? "";
      const bearer = header.startsWith("Bearer ") ? header.slice(7) : "";
      if (!bearer.startsWith(API_KEY_PREFIX)) return await guard("viewer")(req, res, next);
      const key = await deps.apiKeys.authenticate(bearer);
      if (!key) throw new HttpError(401, "unauthorized", "Unknown, revoked or ended API key");
      res.locals.apiKeyLimit = key.deviceIds ?? null;
      next();
    } catch (error) {
      next(error);
    }
  };

  /**
   * The emergencies cut access before any route is reached (decision 0028). Under lockdown only a signed in
   * admin gets through, and anybody may ask what the state is or sign in. While the AI network is isolated
   * every API key and every route made for AIs is closed.
   */
  const emergencyGate: RequestHandler = async (req, _res, next) => {
    try {
      const path = req.originalUrl.split("?")[0];
      // What a robot needs to reach the server and learn that there is a lockdown stays open: robots are not people.
      const isOpen = path === "/api/v1/emergency" || path.startsWith("/api/v1/auth/") || path === "/api/v1/server-key"
        || path === "/api/v1/enroll" || path.startsWith("/api/v1/enroll/");
      if (deps.emergency.isLockdown() && !isOpen) {
        const header = req.headers.authorization ?? "";
        const verified = header.startsWith("Bearer ") && !header.startsWith(`Bearer ${API_KEY_PREFIX}`)
          ? await deps.sessions.verify(header.slice(7)) : null;
        if (verified?.role !== "admin") throw new HttpError(503, "lockdown", "LOCKDOWN. Activity interrupted.");
      } else if (deps.emergency.isAiShutdown() && (path.startsWith("/api/ai/") || (req.headers.authorization ?? "").startsWith(`Bearer ${API_KEY_PREFIX}`))) {
        throw new HttpError(503, "ai_isolated", "EMERGENCY. AI network isolation. Contact administration for further notice.");
      }
      next();
    } catch (error) {
      next(error);
    }
  };
  /** A person who is not an admin cannot start a session during lockdown. */
  const requireSignInAllowed = (user: SessionUser): void => {
    if (deps.emergency.isLockdown() && user.role !== "admin") throw new HttpError(503, "lockdown", "LOCKDOWN. Only administrators can sign in.");
  };
  app.use(["/api/v1", "/api/ai"], emergencyGate);

  const api = express.Router();
  app.use("/api/v1", api);
  app.use("/api/ai", aiRoutes({
    messages: deps.ai.messages,
    apiKeys: deps.apiKeys,
    sessions: deps.ai.sessions,
    views: deps.ai.views,
    shell: deps.ai.shell,
    campus: deps.campus,
    personPhoto: deps.ai.personPhoto,
    deviceName: (deviceId) => deps.fleet.getDevice(deviceId)?.name,
  }));

  app.get("/api/healthz", (_req, res) => void res.json({ status: "ok" }));

  // Authentication
  api.get("/auth/providers", (_req, res) => {
    res.json([
      ...(deps.local ? [{ id: "local", name: "Local account" }] : []),
      ...(deps.ldap ? [{ id: "ldap", name: deps.ldap.name }] : []),
      ...(deps.entra ? [{ id: "entra", name: deps.entra.name }] : []),
    ]);
  });

  /** Username and password sign-in for the built-in accounts and for LDAP/AD. */
  const passwordProviders: Record<string, ((username: string, password: string) => Promise<SessionUser>) | undefined> = {
    local: deps.local ? (username, password) => deps.local!.authenticate(username, password) : undefined,
    ldap: deps.ldap ? (username, password) => deps.ldap!.authenticator.authenticate(username, password) : undefined,
  };

  /** Runs a credential check under the per-account lockout, logs the outcome and answers with a session. */
  const signIn = async (req: Request, res: Response, provider: string, username: string, check: () => Promise<SessionUser>) => {
    if (failures.isLocked(username)) {
      throw new HttpError(429, "rate_limited", "Too many failed attempts for this account, try again in 15 minutes");
    }
    try {
      const sessionUser = await check();
      requireSignInAllowed(sessionUser);
      failures.clear(username);
      log("login.success", { provider, username, role: sessionUser.role, address: req.ip });
      res.json(await deps.sessions.issue(sessionUser));
    } catch (error) {
      if (error instanceof HttpError && error.code === "invalid_credentials") failures.recordFailure(username);
      log("login.failure", { provider, username, address: req.ip, code: error instanceof HttpError ? error.code : "error" });
      throw error;
    }
  };

  api.post("/auth/:provider/login", limiter(deps.loginAttemptsPerMinute), asyncHandler(async (req, res) => {
    const provider = String(req.params.provider);
    const authenticate = passwordProviders[provider];
    if (!authenticate) throw new HttpError(503, "auth_unavailable", "This sign-in method is not configured");
    const { username, password } = z.object({ username: z.string(), password: z.string() }).parse(req.body);
    await signIn(req, res, provider, username, () => authenticate(username, password));
  }));

  /** Replaces a local password, including the temporary one, and signs in. */
  api.post("/auth/local/password", limiter(deps.loginAttemptsPerMinute), asyncHandler(async (req, res) => {
    const local = deps.local;
    if (!local) throw new HttpError(503, "auth_unavailable", "This sign-in method is not configured");
    const body = z.object({ username: z.string(), currentPassword: z.string(), newPassword: z.string() }).parse(req.body);
    await signIn(req, res, "local", body.username, () => local.changePassword(body.username, body.currentPassword, body.newPassword));
  }));

  api.get("/auth/entra/login", (_req, res) => {
    if (!deps.entra) throw new HttpError(503, "auth_unavailable", "Microsoft sign-in is not configured");
    res.redirect(deps.entra.authenticator.buildAuthorizationUrl());
  });

  api.get("/auth/entra/callback", asyncHandler(async (req, res) => {
    if (!deps.entra) throw new HttpError(503, "auth_unavailable", "Microsoft sign-in is not configured");
    const loginUrl = new URL(`${deps.publicUrl}/login`);
    try {
      const sessionUser = await deps.entra.authenticator.completeLogin(
        typeof req.query.code === "string" ? req.query.code : undefined,
        typeof req.query.state === "string" ? req.query.state : undefined,
      );
      requireSignInAllowed(sessionUser);
      log("login.success", { provider: "entra", username: sessionUser.username, role: sessionUser.role, address: req.ip });
      loginUrl.searchParams.set("ticket", tickets.create(await deps.sessions.issue(sessionUser)));
    } catch (error) {
      const message = error instanceof HttpError ? error.message : "Microsoft sign-in failed";
      log("login.failure", { provider: "entra", address: req.ip, message });
      loginUrl.searchParams.set("error", message);
    }
    res.redirect(loginUrl.toString());
  }));

  api.post("/auth/exchange", limiter(deps.loginAttemptsPerMinute), (req, res) => {
    const { ticket } = z.object({ ticket: z.string() }).parse(req.body);
    const login = tickets.redeem(ticket);
    if (!login) throw new HttpError(401, "unauthorized", "The sign-in link expired, start again");
    res.json(login);
  });

  api.get("/auth/me", guard("viewer"), (_req, res) => void res.json(user(res)));

  // Device enrollment, called by the devices themselves
  /** Public by nature. A device that fetches it here must still have its fingerprint checked by a person. */
  api.get("/server-key", (_req, res) => void res.json(deps.server));

  api.post("/enroll", limiter(deps.enrollRequestsPerMinute), asyncHandler(async (req, res) => {
    const body = z.object({ publicKey: z.string().max(400), model: z.string().min(1), name: z.string().optional() }).parse(req.body);
    const record = await deps.registry.requestEnrollment(body.publicKey, body.model, body.name);
    res.status(202).json(deps.registry.toEnrollment(record));
  }));

  api.get("/enroll/:deviceId", (req, res) => {
    const record = deps.registry.get(req.params.deviceId);
    // Unknown ids answer like any other lookup, with a status the device understands.
    if (!record) return void res.json({ deviceId: req.params.deviceId, status: "unknown" });
    res.json(deps.registry.toEnrollment(record));
  });

  // Fleet
  api.get("/protocols", guard("viewer"), (_req, res) => {
    const protocols = new Map<string, string>();
    for (const record of deps.registry.list()) if (record.protocol) protocols.set(record.protocol, record.protocol);
    res.json([...protocols.keys()].map((id) => ({ id, name: id, description: `Protocol reported by enrolled devices` })));
  });
  api.get("/devices", guard("viewer", "devices:read"), (_req, res) => {
    const limit = limitOf(res);
    res.json(deps.fleet.listDevices().filter((device) => !limit || limit.includes(device.id)));
  });

  // Every route below this one has its own guard with the scope it needs, a key passes this one only
  // to be checked again there. A device outside the limit of a key does not exist for it.
  api.use("/devices/:deviceId", anyCredential, (req, res, next) => {
    const deviceId = String(req.params.deviceId);
    const limit = (res.locals.apiKeyLimit as string[] | null | undefined) ?? null;
    if (!deps.fleet.getDevice(deviceId) || (limit && !limit.includes(deviceId))) {
      return next(new HttpError(404, "not_found", `Unknown device "${deviceId}"`));
    }
    next();
  });
  api.get("/devices/:deviceId", guard("viewer", "devices:read"), (req, res) => void res.json(deps.fleet.getDevice(String(req.params.deviceId))));
  api.get("/devices/:deviceId/capabilities", guard("viewer", "devices:read"), (req, res) => {
    const capabilities = deps.fleet.capabilities(String(req.params.deviceId));
    if (!capabilities) throw new HttpError(404, "not_found", "The device has not reported its capabilities yet");
    res.json(capabilities);
  });
  api.get("/devices/:deviceId/commands", guard("viewer", "devices:read"), (req, res) => void res.json(deps.fleet.commandsFor(String(req.params.deviceId))));
  api.get("/devices/:deviceId/commands/:commandId", guard("viewer", "devices:read"), (req, res) => {
    const found = deps.fleet.commandsFor(String(req.params.deviceId)).find((record) => record.id === req.params.commandId);
    if (!found) throw new HttpError(404, "not_found", `Unknown command "${req.params.commandId}"`);
    res.json(found);
  });
  api.post("/devices/:deviceId/commands", guard("operator", "devices:command"), (req, res) => {
    const request = parseCommandRequest(req.body);
    const allowed = (res.locals.apiKey as ApiKey | undefined)?.actions;
    if (allowed && !allowed.includes(request.action)) throw new HttpError(403, "forbidden", `This API key may not send "${request.action}"`);
    const record = deps.fleet.submit(String(req.params.deviceId), request, user(res));
    res.status(202).json(record);
  });

  api.put("/devices/:deviceId/screen-image", guard("operator", "devices:screen"), express.json({ limit: SCREEN_IMAGE_BODY_LIMIT }), (req, res) => {
    const { data } = screenImageRequest.parse(req.body);
    deps.fleet.showImage(String(req.params.deviceId), data, user(res));
    res.sendStatus(204);
  });
  api.delete("/devices/:deviceId/screen-image", guard("operator", "devices:screen"), (req, res) => {
    deps.fleet.clearImage(String(req.params.deviceId), user(res));
    res.sendStatus(204);
  });

  // Sound
  api.get("/sounds", guard("viewer", "sounds:read"), (_req, res) => void res.json(deps.sounds.list()));
  api.post("/sounds", guard("operator"), express.json({ limit: SOUND_BODY_LIMIT }), asyncHandler(async (req, res) => {
    const sound = await deps.sounds.add(soundUpload.parse(req.body), user(res).username);
    log("sound.added", { actor: user(res).username, soundId: sound.id });
    res.status(201).json(sound);
  }));
  api.delete("/sounds/:soundId", guard("operator"), asyncHandler(async (req, res) => {
    await deps.sounds.remove(String(req.params.soundId));
    log("sound.removed", { actor: user(res).username, soundId: String(req.params.soundId) });
    res.sendStatus(204);
  }));
  api.post("/devices/:deviceId/sounds/:soundId/play", guard("operator", "sounds:play"), asyncHandler(async (req, res) => {
    const clip = await deps.sounds.load(String(req.params.soundId));
    const deviceId = String(req.params.deviceId);
    deps.fleet.playClip(deviceId, deps.announcements.soundboardClip(deviceId, clip), user(res));
    res.sendStatus(204);
  }));
  api.delete("/devices/:deviceId/audio", guard("operator", "sounds:play"), (req, res) => {
    deps.fleet.stopAudio(String(req.params.deviceId), user(res));
    res.sendStatus(204);
  });

  api.delete("/devices/:deviceId/control", guard("operator", "devices:command"), (req, res) => {
    deps.fleet.releaseControl(String(req.params.deviceId), user(res));
    res.sendStatus(204);
  });
  api.post("/devices/:deviceId/announcement", guard("operator", "devices:announce"), (req, res) => {
    const { text, voice } = typedSpeechRequest.parse(req.body);
    deps.announcements.speak(String(req.params.deviceId), text, user(res), voice);
    res.sendStatus(204);
  });

  api.get("/devices/:deviceId/volumes", guard("operator", "devices:announce"), (req, res) => {
    res.json(deps.announcements.volumes(String(req.params.deviceId)));
  });
  api.put("/devices/:deviceId/volumes", guard("operator", "devices:announce"), asyncHandler(async (req, res) => {
    const changes = volumesRequest.parse(req.body);
    await deps.announcements.setVolumes(String(req.params.deviceId), changes, user(res).username);
    res.sendStatus(204);
  }));

  // The chime that opens each kind of announcement: ordinary, important and emergency.
  api.get("/announcements/chimes", guard("operator", "devices:announce"), (_req, res) => void res.json(deps.announcements.chimes()));
  api.put("/announcements/chimes", guard("admin"), asyncHandler(async (req, res) => {
    const id = z.string().min(1).max(40);
    const changes = z.object({ normal: id, critical: id, notice: id, emergency: id }).partial().parse(req.body);
    await deps.announcements.setChimes(changes, user(res).username);
    res.sendStatus(204);
  }));
  api.post("/announcements/chimes/preview", guard("operator", "devices:announce"), (req, res) => {
    const { id } = z.object({ id: z.string().min(1).max(40) }).parse(req.body);
    const pcm = deps.announcements.previewChime(id);
    res.json({ pcm: pcm ? pcm.toString("base64") : "", sampleRate: 16_000 });
  });

  api.post("/speech/preview", guard("operator", "devices:announce"), async (req, res) => {
    const { text, voice } = typedSpeechRequest.parse(req.body);
    const speech = await deps.announcements.preview(text, voice);
    res.json({ pcm: speech.toString("base64"), sampleRate: 16_000 });
  });

  // Overrides of other systems, announced aloud by devices
  api.post("/announcements", guard("operator", "devices:announce"), (req, res) => {
    // It reaches every device, which a key limited to some may not do.
    if (limitOf(res)) throw new HttpError(403, "forbidden", "This API key is limited to some devices, announce on one device instead");
    const request = announcementRequest.parse(req.body);
    deps.alerts.recordOverride(request, user(res).displayName); // first: it happened even if nothing can say it
    res.json({ devices: deps.announcements.announce(request, user(res)) });
  });

  // ctZNOS profiles
  api.get("/people", guard("operator", "people:read"), (_req, res) => void res.json(deps.clearance.redactPeople(user(res), deps.people.list())));
  api.post("/people", guard("admin"), asyncHandler(async (req, res) => {
    res.status(201).json(await deps.people.create(personProfile.parse(req.body), user(res).username));
  }));
  api.put("/people/:personId", guard("admin"), asyncHandler(async (req, res) => {
    res.json(await deps.people.update(String(req.params.personId), personProfile.parse(req.body), user(res).username));
  }));
  api.post("/people/:personId/enrol", guard("admin"), asyncHandler(async (req, res) => {
    const { deviceId } = z.object({ deviceId: z.string().min(1) }).parse(req.body);
    await deps.people.enrol(String(req.params.personId), deviceId, user(res));
    res.status(202).end();
  }));
  api.delete("/people/:personId/face", guard("admin"), asyncHandler(async (req, res) => {
    await deps.people.forgetFace(String(req.params.personId), user(res).username);
    res.sendStatus(204);
  }));
  api.delete("/people/:personId", guard("admin"), asyncHandler(async (req, res) => {
    await deps.profileRequests.deleteProfile(String(req.params.personId), user(res).username);
    res.sendStatus(204);
  }));

  api.use(organisationRoutes({ org: deps.org, infrastructure: deps.infrastructure, clearance: deps.clearance, guard }));

  // A person's own profile. Any signed-in user, only ever about the address of their session.
  /** The code an operator types on a robot to open its preferences. Shown to its owner only, and never logged. */
  // The Security Execution Key of an admin, for the emergency windows. Never cached.
  api.get("/me/security-key", guard("admin"), asyncHandler(async (_req, res) => {
    res.set("Cache-Control", "no-store").json(await deps.emergency.keyOf(user(res)));
  }));
  api.post("/me/security-key/renew", guard("admin"), asyncHandler(async (_req, res) => {
    res.set("Cache-Control", "no-store").json(await deps.emergency.renew(user(res)));
  }));

  // What the state is is no secret: the login page of a locked down server has to say so.
  api.get("/emergency", (_req, res) => void res.set("Cache-Control", "no-store").json(deps.emergency.state()));
  const emergencyKind = z.object({ kind: z.enum(["ai-shutdown", "lockdown"]) });
  /** The window of an emergency was opened (or is still open): every robot is warned, once in a while. */
  api.post("/emergency/arm", guard("admin"), (req, res) => {
    deps.emergency.arm(user(res), emergencyKind.parse(req.body).kind);
    res.sendStatus(204);
  });
  api.post("/emergency/disarm", guard("admin"), (req, res) => {
    deps.emergency.disarm(user(res), emergencyKind.parse(req.body).kind);
    res.sendStatus(204);
  });
  api.post("/emergency/start", guard("admin"), asyncHandler(async (req, res) => {
    const body = emergencyKind.extend({ key: z.string().max(32) }).parse(req.body);
    res.set("Cache-Control", "no-store").json(await deps.emergency.start(user(res), body.kind, body.key));
  }));
  api.post("/emergency/lift", guard("admin"), asyncHandler(async (req, res) => {
    const body = z.object({ key: z.string().max(32) }).parse(req.body);
    res.set("Cache-Control", "no-store").json(await deps.emergency.lift(user(res), body.key));
  }));


  // The campus (decision 0030): read by operators, changed by them where it is a screen or a status, and by admins where it is
  // a restart, a mode or an emergency. Emergencies also need the Security Execution Key of the admin.
  const campusDeviceId = z.string().min(1).max(80);
  const campusStroke = z.object({
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/).default("#ffffff"),
    width: z.number().min(1).max(16).default(4),
    points: z.array(z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)])).min(1).max(400),
  });
  api.get("/campus", guard("operator"), (_req, res) => void res.set("Cache-Control", "no-store").json(deps.smartCampus.snapshot()));
  // Linking ctOS to a campus from the console. The token is taken here and never sent back, only the address is.
  api.put("/campus/link", guard("admin"), asyncHandler(async (req, res) => {
    const body = z.object({ url: z.string().trim().min(1).max(300), token: z.string().trim().min(10).max(200) }).strict().parse(req.body);
    await deps.smartCampus.connect(body.url, body.token);
    res.json(deps.smartCampus.snapshot());
  }));
  api.delete("/campus/link", guard("admin"), asyncHandler(async (_req, res) => {
    await deps.smartCampus.disconnect();
    res.json(deps.smartCampus.snapshot());
  }));
  // How loud the alarms of ctOS are on each kind of device of the campus.
  api.put("/campus/alarm-volume", guard("admin"), asyncHandler(async (req, res) => {
    const body = z.object({ type: z.string().min(1).max(40), percent: z.number().int().min(0).max(100) }).strict().parse(req.body);
    await deps.smartCampus.setAlarmVolume(body.type, body.percent);
    res.json(deps.smartCampus.snapshot());
  }));
  api.post("/campus/refresh", guard("operator"), asyncHandler(async (_req, res) => {
    await deps.smartCampus.refresh();
    res.json(deps.smartCampus.snapshot());
  }));
  api.put("/campus/buildings/:id/tie", guard("admin"), asyncHandler(async (req, res) => {
    const tie: CampusBuildingTie = z.object({ siteId: z.string().min(1).max(64).optional(), departmentIds: z.array(z.string().min(1).max(64)).max(30).default([]) }).parse(req.body);
    await deps.smartCampus.tie(String(req.params.id), tie);
    res.json(deps.smartCampus.snapshot());
  }));
  api.post("/campus/devices/:id/restart", guard("admin"), asyncHandler(async (req, res) => {
    const body = z.object({ mode: z.enum(["app", "system"]).default("app") }).parse(req.body ?? {});
    await deps.smartCampus.restart(campusDeviceId.parse(req.params.id), body, user(res).displayName);
    res.sendStatus(202);
  }));
  api.put("/campus/devices/:id/room-status", guard("operator"), asyncHandler(async (req, res) => {
    const body = z.object({ status: z.string().trim().min(1).max(40) }).parse(req.body);
    await deps.smartCampus.setRoomStatus(campusDeviceId.parse(req.params.id), body.status, user(res).displayName);
    res.json(deps.smartCampus.snapshot());
  }));
  api.put("/campus/devices/:id/door-mode", guard("admin"), asyncHandler(async (req, res) => {
    const body = z.object({ mode: z.enum(["display", "access"]) }).parse(req.body);
    await deps.smartCampus.setDoorMode(campusDeviceId.parse(req.params.id), body.mode, user(res).displayName);
    res.json(deps.smartCampus.snapshot());
  }));
  api.put("/campus/devices/:id/screen", guard("operator"), asyncHandler(async (req, res) => {
    const body = z.object({
      tab: z.string().trim().min(1).max(40),
      kind: z.enum(["canvas", "text", "emergency", "image", "video", "live", "navigation"]).default("canvas"),
      fullscreen: z.boolean().optional(),
      header: z.object({ name: z.string().trim().min(1).max(80), info: z.string().trim().max(160).optional(), location: z.string().trim().max(120).optional() }).optional(),
      media: z.object({ assetId: z.string().min(1).max(64), sha256: z.string().regex(/^[0-9a-f]{64}$/), size: z.number().int().positive(), mime: z.string().max(60) }).optional(),
      title: z.string().trim().max(60).optional(),
      lines: z.array(z.string().trim().max(120)).max(12).default([]),
      expiresInSeconds: z.number().int().min(5).max(86_400).optional(),
    }).parse(req.body);
    res.status(201).json(await deps.smartCampus.openScreen(campusDeviceId.parse(req.params.id), body, user(res).displayName));
  }));
  api.post("/campus/devices/:id/screen/draw", guard("operator"), asyncHandler(async (req, res) => {
    const body = z.object({ screenId: z.string().min(1).max(64), strokes: z.array(campusStroke).min(1).max(40), clear: z.boolean().default(false) }).parse(req.body);
    await deps.smartCampus.draw(campusDeviceId.parse(req.params.id), body.screenId, body);
    res.sendStatus(202);
  }));
  api.delete("/campus/devices/:id/screen", guard("operator"), asyncHandler(async (req, res) => {
    await deps.smartCampus.closeScreen(campusDeviceId.parse(req.params.id), user(res).displayName);
    res.sendStatus(204);
  }));
  // ---- Pictures on the screens of the campus: casts, files and navigation notes ----------------------------
  api.get("/campus/casts", guard("operator"), (_req, res) => void res.set("Cache-Control", "no-store").json(deps.casts.list(user(res))));
  api.post("/campus/casts", guard("operator"), asyncHandler(async (req, res) => {
    const source = z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("device"), deviceId: z.string().min(1).max(64) }),
      z.object({ kind: z.literal("screenshare") }),
      z.object({
        kind: z.literal("media"),
        type: z.enum(["image", "video"]),
        media: z.object({ assetId: z.string().min(1).max(64), sha256: z.string().regex(/^[0-9a-f]{64}$/), size: z.number().int().positive(), mime: z.string().max(60) }),
      }),
    ]);
    const body = z.object({
      source,
      targets: z.array(campusDeviceId).min(1).max(40),
      title: z.string().trim().min(1).max(40).optional(),
      transport: z.enum(["frames", "webrtc"]).optional(),
      fullscreen: z.boolean().optional(),
      expiresInSeconds: z.number().int().min(5).max(86_400).optional(),
    }).parse(req.body);
    res.status(201).json(await deps.casts.start(user(res), body));
  }));
  // The video of a screen share: the pieces of a recording the console makes of its screen, in order, as the body of each call.
  api.post("/campus/casts/:id/video", guard("operator"), express.raw({ type: "application/octet-stream", limit: "8mb" }), asyncHandler(async (req, res) => {
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) throw new HttpError(400, "invalid_command", "A piece of the recording is expected");
    deps.casts.onScreenshareVideo(String(req.params.id), user(res), req.body);
    res.sendStatus(204);
  }));
  api.delete("/campus/casts/:id", guard("operator"), asyncHandler(async (req, res) => {
    await deps.casts.stop(String(req.params.id), user(res));
    res.sendStatus(204);
  }));
  // One JPEG of a screen share, sent by the console of the person who started it. The body is the picture itself.
  api.post("/campus/casts/:id/frame", guard("operator"), express.raw({ type: "image/jpeg", limit: "300kb" }), asyncHandler(async (req, res) => {
    if (!Buffer.isBuffer(req.body) || req.body.length < 4 || req.body[0] !== 0xff || req.body[1] !== 0xd8) throw new HttpError(400, "invalid_command", "A JPEG picture is expected");
    await deps.casts.onScreenshare(String(req.params.id), user(res), req.body.toString("base64"));
    res.sendStatus(204);
  }));
  api.post("/campus/media", guard("operator"), express.raw({ type: (req) => /^(image|video)\//.test(req.headers["content-type"] ?? ""), limit: "50mb" }), asyncHandler(async (req, res) => {
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) throw new HttpError(400, "invalid_command", "Send the picture or the video as the body, with its type");
    const name = typeof req.query.name === "string" ? req.query.name.slice(0, 120) : "upload";
    res.status(201).json(await deps.smartCampus.uploadMedia(req.body, String(req.headers["content-type"]), name, user(res).displayName));
  }));
  api.post("/campus/navigation", guard("operator"), asyncHandler(async (req, res) => {
    const body = z.object({
      destination: z.string().trim().min(1).max(120),
      targets: z.array(campusDeviceId).min(1).max(40),
      expiresInSeconds: z.number().int().min(5).max(3600).optional(),
    }).parse(req.body);
    res.status(201).json(await deps.casts.navigate(user(res), body));
  }));
  api.put("/campus/devices/:id/place", guard("operator"), asyncHandler(async (req, res) => {
    const body = z.object({ placeId: z.string().min(1).max(120).nullable() }).parse(req.body);
    if (body.placeId !== null && !deps.campus.store.get().places.some((place) => place.id === body.placeId)) throw new HttpError(404, "not_found", "The map has no such place");
    await deps.smartCampus.place(campusDeviceId.parse(req.params.id), body.placeId);
    res.json(deps.smartCampus.snapshot());
  }));
  api.post("/campus/emergencies", guard("admin"), asyncHandler(async (req, res) => {
    const body = z.object({ kind: z.enum(CAMPUS_EMERGENCY_KINDS), key: z.string().max(32), instructions: z.string().trim().min(1).max(400).optional(), testMode: z.boolean().default(false) }).parse(req.body);
    await deps.smartCampus.startEmergency(user(res), body.kind, body.key, { instructions: body.instructions, testMode: body.testMode });
    res.set("Cache-Control", "no-store").status(201).json(deps.smartCampus.snapshot());
  }));
  api.post("/campus/emergencies/:id/lift", guard("admin"), asyncHandler(async (req, res) => {
    const body = z.object({ key: z.string().max(32), message: z.string().trim().min(1).max(400).optional() }).parse(req.body);
    await deps.smartCampus.liftEmergency(user(res), String(req.params.id), body.key, body.message);
    res.set("Cache-Control", "no-store").json(deps.smartCampus.snapshot());
  }));

  api.get("/me/maintenance-code", guard("operator"), asyncHandler(async (_req, res) => {
    res.set("Cache-Control", "no-store").json(await deps.maintenance.codeOf(user(res)));
  }));
  api.post("/me/maintenance-code/renew", guard("operator"), asyncHandler(async (_req, res) => {
    res.set("Cache-Control", "no-store").json(await deps.maintenance.renew(user(res)));
  }));
  api.get("/me/profile", guard("viewer"), (_req, res) => void res.json(deps.profileRequests.mine(user(res))));
  api.delete("/me/profile/face", guard("viewer"), asyncHandler(async (_req, res) => {
    await deps.profileRequests.removeOwnFace(user(res));
    res.sendStatus(204);
  }));
  api.put("/me/profile/robot-visibility", guard("viewer"), asyncHandler(async (req, res) => {
    const { show } = z.object({ show: z.boolean() }).parse(req.body);
    await deps.profileRequests.setOwnCardOnRobots(user(res), show);
    res.sendStatus(204);
  }));
  api.put("/me/profile/camera-recognition", guard("viewer"), asyncHandler(async (req, res) => {
    const { allow } = z.object({ allow: z.boolean() }).parse(req.body);
    await deps.profileRequests.setOwnCameraRecognition(user(res), allow);
    res.sendStatus(204);
  }));
  api.put("/me/profile/display-photo", guard("viewer"), asyncHandler(async (req, res) => {
    const { photo } = z.object({ photo: photoSchema }).parse(req.body);
    await deps.profileRequests.setOwnDisplayPhoto(user(res), photo);
    res.sendStatus(204);
  }));
  api.delete("/me/profile/display-photo", guard("viewer"), asyncHandler(async (_req, res) => {
    await deps.profileRequests.setOwnDisplayPhoto(user(res), null);
    res.sendStatus(204);
  }));
  api.post("/me/profile/requests", guard("viewer"), asyncHandler(async (req, res) => {
    const { kind } = z.object({ kind: z.enum(["recognition", "deletion"]) }).parse(req.body);
    res.status(201).json(await deps.profileRequests.ask(user(res), kind));
  }));
  api.delete("/me/profile/requests/:requestId", guard("viewer"), asyncHandler(async (req, res) => {
    await deps.profileRequests.cancel(user(res), String(req.params.requestId));
    res.sendStatus(204);
  }));
  api.get("/profile-requests", guard("admin"), (_req, res) => void res.json(deps.profileRequests.list()));
  api.post("/profile-requests/:requestId/accept", guard("admin"), asyncHandler(async (req, res) => {
    await deps.profileRequests.accept(String(req.params.requestId), user(res).username);
    res.sendStatus(204);
  }));
  api.post("/profile-requests/:requestId/decline", guard("admin"), asyncHandler(async (req, res) => {
    await deps.profileRequests.decline(String(req.params.requestId), user(res).username);
    res.sendStatus(204);
  }));

  api.get("/alerts", guard("viewer", "alerts:read"), (_req, res) => void res.json(deps.alerts.list(user(res).role)));

  // Phone accounts
  api.get("/devices/:deviceId/phone", guard("admin"), asyncHandler(async (req, res) => {
    res.json(await deps.phones.get(String(req.params.deviceId)));
  }));
  api.put("/devices/:deviceId/phone", guard("admin"), asyncHandler(async (req, res) => {
    res.json(await deps.phones.set(String(req.params.deviceId), phoneRequest.parse(req.body), user(res).username));
  }));
  api.delete("/devices/:deviceId/phone", guard("admin"), asyncHandler(async (req, res) => {
    await deps.phones.remove(String(req.params.deviceId), user(res).username);
    res.sendStatus(204);
  }));

  // Administration
  api.get("/admin/enrollments", guard("admin"), (_req, res) => {
    res.json(deps.registry.list().map((record) => deps.registry.toEnrollment(record)));
  });
  api.post("/admin/enrollments/:deviceId/approve", guard("admin"), asyncHandler(async (req, res) => {
    const name = z.object({ name: z.string().optional() }).parse(req.body ?? {}).name;
    const record = await deps.registry.approve(String(req.params.deviceId), name);
    log("enrollment.approved", { actor: user(res).username, deviceId: record.deviceId, fingerprint: fingerprint(record.publicKey) });
    res.json(deps.registry.toEnrollment(record));
  }));
  api.post("/admin/enrollments/:deviceId/deny", guard("admin"), asyncHandler(async (req, res) => {
    const record = await deps.registry.deny(String(req.params.deviceId));
    log("enrollment.denied", { actor: user(res).username, deviceId: record.deviceId });
    res.json(deps.registry.toEnrollment(record));
  }));
  api.post("/admin/devices/:deviceId/revoke", guard("admin"), asyncHandler(async (req, res) => {
    const deviceId = String(req.params.deviceId);
    const saved = deps.registry.revoke(deviceId);
    deps.fleet.revoke(deviceId);
    const record = await saved;
    await deps.cameras.remove(deviceId);
    log("device.revoked", { actor: user(res).username, deviceId: record.deviceId });
    res.json(deps.registry.toEnrollment(record));
  }));
  api.post("/admin/cameras", guard("admin"), asyncHandler(async (req, res) => {
    const device = await deps.cameras.add(cameraRequest.parse(req.body));
    log("camera.added", { actor: user(res).username, deviceId: device.id });
    res.status(201).json(device);
  }));

  // Campus map and the robots on it (decision 0025)
  const camp = deps.campus;
  const visibleTo = (res: Response, deviceId: string): boolean => limitOf(res)?.includes(deviceId) ?? true;
  api.get("/campus/map", guard("viewer", "map:read"), (_req, res) => void res.json(camp.store.get()));
  api.put("/campus/map", guard("admin"), asyncHandler(async (req, res) => {
    res.json(await camp.store.replace(req.body, user(res).username));
    deps.fleet.listDevices().forEach((device) => camp.navigator.sendDock(device.id));
  }));
  api.patch("/campus/doors/:doorId", guard("admin"), asyncHandler(async (req, res) => {
    const { autonomous } = z.object({ autonomous: z.boolean() }).parse(req.body);
    res.json(await camp.store.setAutonomous(String(req.params.doorId), autonomous, user(res).username));
  }));
  api.get("/campus/robots", guard("viewer", "map:read"), (_req, res) => {
    const robots = deps.fleet.listDevices().filter((device) => visibleTo(res, device.id) && camp.navigator.poseOf(device.id))
      .map((device) => ({ deviceId: device.id, name: device.name, pose: camp.navigator.poseOf(device.id), mission: camp.navigator.missionOf(device.id) }));
    res.json(robots);
  });
  api.post("/campus/robots/:deviceId/goto", guard("operator", "map:navigate"), asyncHandler(async (req, res) => {
    const deviceId = String(req.params.deviceId);
    if (!visibleTo(res, deviceId)) throw new HttpError(404, "not_found", `Unknown device "${deviceId}"`);
    const allowed = (res.locals.apiKey as ApiKey | undefined)?.actions;
    if (allowed && !allowed.includes("follow_route")) throw new HttpError(403, "forbidden", 'This API key may not send "follow_route"');
    const { place } = z.object({ place: z.string().min(1).max(120) }).parse(req.body);
    res.status(202).json(await camp.navigator.goto(deviceId, place, user(res), deps.doors));
  }));
  api.post("/campus/robots/:deviceId/locate", guard("operator", "map:navigate"), asyncHandler(async (req, res) => {
    const deviceId = String(req.params.deviceId);
    if (!visibleTo(res, deviceId)) throw new HttpError(404, "not_found", `Unknown device "${deviceId}"`);
    const body = z.object({ place: z.string().max(120).optional(), levelId: z.string().max(40).optional(), x: z.number().finite().optional(), y: z.number().finite().optional(), headingDeg: z.number().finite().optional() }).parse(req.body);
    res.json(await camp.navigator.locate(deviceId, body, user(res)));
  }));
  api.post("/campus/robots/:deviceId/lift", guard("operator", "map:navigate"), asyncHandler(async (req, res) => {
    const deviceId = String(req.params.deviceId);
    if (!visibleTo(res, deviceId)) throw new HttpError(404, "not_found", `Unknown device "${deviceId}"`);
    const { levelId } = z.object({ levelId: z.string().min(1).max(40) }).parse(req.body);
    res.json(await camp.navigator.confirmLift(deviceId, levelId, user(res)));
  }));
  api.post("/campus/robots/:deviceId/cancel", guard("operator", "map:navigate"), asyncHandler(async (req, res) => {
    const deviceId = String(req.params.deviceId);
    if (!visibleTo(res, deviceId)) throw new HttpError(404, "not_found", `Unknown device "${deviceId}"`);
    res.json((await camp.navigator.cancel(deviceId, user(res))) ?? { status: "idle" });
  }));

  api.get("/admin/doors", guard("admin"), (_req, res) => void res.json(deps.doors.list()));
  api.post("/admin/doors", guard("admin"), asyncHandler(async (req, res) => {
    const door = await deps.doors.add(doorRequest.parse(req.body));
    log("door.added", { actor: user(res).username, doorId: door.id });
    res.status(201).json(door);
  }));
  api.delete("/admin/doors/:doorId", guard("admin"), asyncHandler(async (req, res) => {
    await deps.doors.remove(String(req.params.doorId));
    log("door.removed", { actor: user(res).username, doorId: String(req.params.doorId) });
    res.sendStatus(204);
  }));
  api.get("/admin/groups", guard("admin"), (_req, res) => void res.json(deps.groups.list()));
  api.post("/admin/groups", guard("admin"), asyncHandler(async (req, res) => {
    const grant = await deps.groups.add(groupGrantRequest.parse(req.body));
    log("group.authorized", { actor: user(res).username, provider: grant.provider, group: grant.group, role: grant.role });
    res.status(201).json(grant);
  }));
  api.delete("/admin/groups/:groupId", guard("admin"), asyncHandler(async (req, res) => {
    const grant = await deps.groups.remove(String(req.params.groupId));
    log("group.removed", { actor: user(res).username, provider: grant.provider, group: grant.group, role: grant.role });
    res.json(grant);
  }));
  /** The AIs a person can write to, and their conversation with each. Keys cannot use these: the sender must be a person. */
  const assistants = () => deps.apiKeys.list().filter((key) => !key.revokedAt && Date.parse(key.expiresAt) > Date.now()
    && key.scopes.includes("ai:shell") && key.scopes.includes("ai:messages"));
  const assistant = (id: string) => {
    const found = assistants().find((key) => key.id === id);
    if (!found) throw new HttpError(404, "not_found", "No assistant has this id");
    return found;
  };
  api.get("/assistants", guard("viewer"), (_req, res) => void res.json(assistants().map(({ id, name }) => ({ id, name }))));
  api.get("/assistants/:aiId/messages", guard("viewer"), (req, res) => {
    const { id } = assistant(String(req.params.aiId));
    res.set("Cache-Control", "no-store").json(deps.ai.messages.threadOf(id, user(res).username, Number(req.query.after) || 0));
  });
  api.post("/assistants/:aiId/messages", guard("viewer"), (req, res) => {
    const { id } = assistant(String(req.params.aiId));
    const { text } = z.object({ text: z.string().trim().min(1).max(2000) }).parse(req.body);
    res.status(201).json(deps.ai.messages.fromPerson(id, user(res), text));
  });
  api.get("/admin/api-keys", guard("admin"), (_req, res) => void res.json(deps.apiKeys.list()));
  api.post("/admin/api-keys", guard("admin"), asyncHandler(async (req, res) => {
    const request = apiKeyRequest.parse(req.body);
    const unknown = (request.deviceIds ?? []).find((id) => !deps.fleet.getDevice(id));
    if (unknown) throw new HttpError(400, "invalid_command", `Unknown device "${unknown}"`);
    const key = await deps.apiKeys.create(request, user(res).username);
    log("apikey.created", { actor: user(res).username, keyId: key.id, name: key.name, scopes: key.scopes, deviceIds: key.deviceIds, actions: key.actions, expiresAt: key.expiresAt });
    res.status(201).json(key);
  }));
  api.post("/admin/api-keys/:keyId/revoke", guard("admin"), asyncHandler(async (req, res) => {
    const key = await deps.apiKeys.revoke(String(req.params.keyId));
    deps.ai.messages.forget(key.id);
    closeAllCameras(key.id, { fleet: deps.fleet, sessions: deps.ai.sessions, grabber: deps.ai.grabber, hearing: deps.ai.shell.hearing });
    log("apikey.revoked", { actor: user(res).username, keyId: key.id, name: key.name });
    res.json(key);
  }));
  api.delete("/admin/api-keys/:keyId", guard("admin"), asyncHandler(async (req, res) => {
    await deps.apiKeys.remove(String(req.params.keyId));
    res.sendStatus(204);
  }));
  // Looking at what an AI does. The ticket opens a page in a new tab, see AiViews. Taps are only written
  // in the server log, the AI is not told, which is the point of the humanified view.
  api.get("/ai/sessions", guard("admin"), (_req, res) => {
    const now = Date.now();
    const sessions: AiSessionSummary[] = deps.apiKeys.list()
      .filter((key) => key.scopes.includes("ai:shell") && !key.revokedAt && Date.parse(key.expiresAt) > now)
      .map((key) => ({
        id: key.id, name: key.name, createdBy: key.createdBy, expiresAt: key.expiresAt,
        ...deps.ai.sessions.summary(key.id, (id) => deps.fleet.getDevice(id)?.name),
      }))
      .sort((a, b) => Number(b.isOnline) - Number(a.isOnline) || (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? ""));
    res.json(sessions);
  });
  api.post("/ai/:aiId/view-ticket", guard("operator"), (req, res) => {
    const { mode } = z.object({ mode: z.enum(["human", "humanified"]) }).parse(req.body);
    if (mode === "humanified" && user(res).role !== "admin") throw new HttpError(403, "forbidden", "Only an admin may open the humanified view");
    const aiId = String(req.params.aiId);
    if (!deps.apiKeys.list().some((key) => key.id === aiId && key.scopes.includes("ai:shell"))) throw new HttpError(404, "not_found", "No AI has this id");
    log("ai.view", { actor: user(res).username, aiId, mode });
    const ticket = deps.ai.views.issueTicket(aiId, mode);
    res.json({ url: `/api/ai/${aiId}/${mode === "human" ? "visualShellHuman" : "visualShellHumanified"}?ticket=${ticket}` });
  });
  api.get("/admin/server-key", guard("admin"), (_req, res) => void res.json(deps.server));

  api.use((_req, _res, next) => next(new HttpError(404, "not_found", "Unknown route")));

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof HttpError) return void res.status(error.status).json({ code: error.code, message: error.message });
    if ((error as { type?: string }).type === "entity.too.large") {
      return void res.status(413).json({ code: "invalid_command", message: "Request body is too large" });
    }
    if (error instanceof z.ZodError) return void res.status(400).json({ code: "invalid_command", message: "Request body is missing or malformed" });
    if ((error as { type?: string }).type === "entity.parse.failed") {
      return void res.status(400).json({ code: "invalid_command", message: "Request body is not valid JSON" });
    }
    log("server.error", { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ code: "internal_error", message: "Unexpected server error" });
  });

  return app;
}
