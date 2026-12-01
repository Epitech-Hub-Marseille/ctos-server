import express, { type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import type { Role, SessionUser } from "@ctos/contract";
import { fingerprint } from "@ctos/contract/link";
import { z } from "zod";
import { parseCommandRequest } from "./console/commandRequest.js";
import { HttpError } from "./auth/errors.js";
import type { EntraAuthenticator } from "./auth/entra.js";
import { FailureTracker } from "./auth/failureTracker.js";
import type { LdapAuthenticator } from "./auth/ldap.js";
import type { LocalAuthenticator } from "./auth/local.js";
import type { SessionService } from "./auth/session.js";
import { TicketStore } from "./auth/tickets.js";
import type { FleetService } from "./fleet/fleet.js";
import type { DeviceRegistry } from "./fleet/registry.js";
import { log } from "./log.js";

export interface AppDependencies {
  sessions: SessionService;
  fleet: FleetService;
  registry: DeviceRegistry;
  local: LocalAuthenticator | null;
  ldap: { authenticator: LdapAuthenticator; name: string } | null;
  entra: { authenticator: EntraAuthenticator; name: string } | null;
  server: { publicKey: string; fingerprint: string };
  publicUrl: string;
  corsOrigin?: string;
  trustProxyHops: number;
}

const ROLE_RANK: Record<Role, number> = { viewer: 0, operator: 1, admin: 2 };
const LOGIN_ATTEMPTS_PER_MINUTE = 10;
const ENROLL_REQUESTS_PER_MINUTE = 10;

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
  app.use(express.json({ limit: "16kb" }));

  if (deps.corsOrigin) {
    app.use((req, res, next) => {
      res.set({
        "access-control-allow-origin": deps.corsOrigin!,
        "access-control-allow-headers": "authorization, content-type",
        "access-control-allow-methods": "GET, POST, OPTIONS",
      });
      if (req.method === "OPTIONS") return void res.sendStatus(204);
      next();
    });
  }

  /** Checks the bearer session and the minimum role, and puts the user in res.locals. */
  const guard = (minimum: Role): RequestHandler => async (req, res, next) => {
    try {
      const header = req.headers.authorization ?? "";
      const verified = header.startsWith("Bearer ") ? await deps.sessions.verify(header.slice(7)) : null;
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

  const api = express.Router();
  app.use("/api/v1", api);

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
  const passwordProviders: Record<string, ((username: string, password: string) => Promise<SessionUser> | SessionUser) | undefined> = {
    local: deps.local ? (username, password) => deps.local!.authenticate(username, password) : undefined,
    ldap: deps.ldap ? (username, password) => deps.ldap!.authenticator.authenticate(username, password) : undefined,
  };

  api.post("/auth/:provider/login", limiter(LOGIN_ATTEMPTS_PER_MINUTE), asyncHandler(async (req, res) => {
    const provider = String(req.params.provider);
    const authenticate = passwordProviders[provider];
    if (!authenticate) throw new HttpError(503, "auth_unavailable", "This sign-in method is not configured");
    const { username, password } = z.object({ username: z.string(), password: z.string() }).parse(req.body);
    if (failures.isLocked(username)) {
      throw new HttpError(429, "rate_limited", "Too many failed attempts for this account, try again in 15 minutes");
    }
    try {
      const sessionUser = await authenticate(username, password);
      failures.clear(username);
      log("login.success", { provider, username, role: sessionUser.role, address: req.ip });
      res.json(await deps.sessions.issue(sessionUser));
    } catch (error) {
      if (error instanceof HttpError && error.code === "invalid_credentials") failures.recordFailure(username);
      log("login.failure", { provider, username, address: req.ip, code: error instanceof HttpError ? error.code : "error" });
      throw error;
    }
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
      log("login.success", { provider: "entra", username: sessionUser.username, role: sessionUser.role, address: req.ip });
      loginUrl.searchParams.set("ticket", tickets.create(await deps.sessions.issue(sessionUser)));
    } catch (error) {
      const message = error instanceof HttpError ? error.message : "Microsoft sign-in failed";
      log("login.failure", { provider: "entra", address: req.ip, message });
      loginUrl.searchParams.set("error", message);
    }
    res.redirect(loginUrl.toString());
  }));

  api.post("/auth/exchange", limiter(LOGIN_ATTEMPTS_PER_MINUTE), (req, res) => {
    const { ticket } = z.object({ ticket: z.string() }).parse(req.body);
    const login = tickets.redeem(ticket);
    if (!login) throw new HttpError(401, "unauthorized", "The sign-in link expired, start again");
    res.json(login);
  });

  api.get("/auth/me", guard("viewer"), (_req, res) => void res.json(user(res)));

  // Device enrollment, called by the devices themselves
  api.post("/enroll", limiter(ENROLL_REQUESTS_PER_MINUTE), (req, res) => {
    const body = z.object({ publicKey: z.string().max(400), model: z.string().min(1), name: z.string().optional() }).parse(req.body);
    const record = deps.registry.requestEnrollment(body.publicKey, body.model, body.name);
    res.status(202).json(deps.registry.toEnrollment(record));
  });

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
  api.get("/devices", guard("viewer"), (_req, res) => void res.json(deps.fleet.listDevices()));

  api.use("/devices/:deviceId", guard("viewer"), (req, _res, next) => {
    if (!deps.fleet.getDevice(String(req.params.deviceId))) return next(new HttpError(404, "not_found", `Unknown device "${req.params.deviceId}"`));
    next();
  });
  api.get("/devices/:deviceId", (req, res) => void res.json(deps.fleet.getDevice(String(req.params.deviceId))));
  api.get("/devices/:deviceId/capabilities", (req, res) => {
    const capabilities = deps.fleet.capabilities(String(req.params.deviceId));
    if (!capabilities) throw new HttpError(404, "not_found", "The device has not reported its capabilities yet");
    res.json(capabilities);
  });
  api.get("/devices/:deviceId/commands", (req, res) => void res.json(deps.fleet.commandsFor(String(req.params.deviceId))));
  api.get("/devices/:deviceId/commands/:commandId", (req, res) => {
    const found = deps.fleet.commandsFor(String(req.params.deviceId)).find((record) => record.id === req.params.commandId);
    if (!found) throw new HttpError(404, "not_found", `Unknown command "${req.params.commandId}"`);
    res.json(found);
  });
  api.post("/devices/:deviceId/commands", guard("operator"), (req, res) => {
    const record = deps.fleet.submit(String(req.params.deviceId), parseCommandRequest(req.body), user(res).username);
    res.status(202).json(record);
  });

  // Administration
  api.get("/admin/enrollments", guard("admin"), (_req, res) => {
    res.json(deps.registry.list().map((record) => deps.registry.toEnrollment(record)));
  });
  api.post("/admin/enrollments/:deviceId/approve", guard("admin"), (req, res) => {
    const name = z.object({ name: z.string().optional() }).parse(req.body ?? {}).name;
    const record = deps.registry.approve(String(req.params.deviceId), name);
    log("enrollment.approved", { actor: user(res).username, deviceId: record.deviceId, fingerprint: fingerprint(record.publicKey) });
    res.json(deps.registry.toEnrollment(record));
  });
  api.post("/admin/enrollments/:deviceId/deny", guard("admin"), (req, res) => {
    const record = deps.registry.deny(String(req.params.deviceId));
    log("enrollment.denied", { actor: user(res).username, deviceId: record.deviceId });
    res.json(deps.registry.toEnrollment(record));
  });
  api.post("/admin/devices/:deviceId/revoke", guard("admin"), (req, res) => {
    const record = deps.registry.revoke(String(req.params.deviceId));
    deps.fleet.revoke(record.deviceId);
    log("device.revoked", { actor: user(res).username, deviceId: record.deviceId });
    res.json(deps.registry.toEnrollment(record));
  });
  api.get("/admin/server-key", guard("admin"), (_req, res) => void res.json(deps.server));

  api.use((_req, _res, next) => next(new HttpError(404, "not_found", "Unknown route")));

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof HttpError) return void res.status(error.status).json({ code: error.code, message: error.message });
    if (error instanceof z.ZodError) return void res.status(400).json({ code: "invalid_command", message: "Request body is missing or malformed" });
    if ((error as { type?: string }).type === "entity.parse.failed") {
      return void res.status(400).json({ code: "invalid_command", message: "Request body is not valid JSON" });
    }
    log("server.error", { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ code: "internal_error", message: "Unexpected server error" });
  });

  return app;
}
