import express, { Router, type Request, type RequestHandler, type Response } from "express";
import type { Role, SessionUser } from "@ctos/contract";
import { z } from "zod";
import type { ClearanceService } from "./clearanceService.js";
import type { InfrastructureService } from "./infrastructureService.js";
import type { OrgService } from "./orgService.js";

/** 2 MB of picture in base64, with room for the JSON. */
const PLAN_BODY_LIMIT = "2900kb";
const INFRASTRUCTURE_BODY_LIMIT = "2800kb"; // hundreds of switches with their ports, under nginx's 3 MB
const UNIT_BODY_LIMIT = "600kb"; // documentation pages
export const LARGE_ORG_BODIES = /^\/api\/v1\/sites\/[^/]+\/(plans|infrastructure)\/?$|^\/api\/v1\/org\/units(\/[^/]+)?\/?$/; // e.g. /api/v1/sites/org-1/plans

const id = z.string().min(1).max(64);
const name = z.string().trim().min(1).max(64);
const share = z.number().min(0).max(1);
export const resourceLinks = z
  .array(z.object({ label: z.string().trim().min(1).max(80), url: z.string().trim().min(1).max(500) }))
  .max(30)
  .default([]);
const text = (max: number) => z.string().trim().max(max).optional();
const orgUnit = z.object({
  kind: z.enum(["region", "site", "department", "project"]),
  name: z.string().trim().min(1).max(48),
  parentId: id.optional(),
  description: text(2000),
  address: text(200),
  city: text(80),
  postalCode: text(20),
  country: text(80),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  phone: text(40),
  email: text(254),
  openingHours: text(200),
  links: resourceLinks,
  requiredLevelIds: z.array(id).max(30).optional(),
  requiredLevelMatch: z.enum(["any", "all"]).optional(),
  isOpenToAll: z.boolean().optional(),
  documents: z.array(z.object({ title: z.string().trim().min(1).max(120), body: z.string().max(20_000) })).max(20).default([]),
});
const port = z.object({
  id,
  name: z.string().trim().min(1).max(40),
  type: z.enum(["console", "ethernet", "fast_ethernet", "gbe", "gbe_2_5", "gbe_5", "gbe_10", "sfp", "sfp_plus", "sfp28", "qsfp_plus", "qsfp28", "usb", "proprietary"]),
  role: z.string().trim().max(40).optional(),
});
const asset = z.object({
  id,
  model: z.string().trim().max(80).optional(),
  ports: z.array(port).max(128).optional(),
  kind: z.enum(["rack", "server", "switch", "router", "firewall", "access_point", "patch_panel", "ups", "workstation", "camera", "door", "robot", "other"]),
  name,
  address: z.string().trim().max(120).optional(),
  notes: z.string().trim().max(300).optional(),
  deviceId: id.optional(),
  planId: id.optional(),
  x: share.optional(),
  y: share.optional(),
  rackId: id.optional(),
  unit: z.number().int().min(1).max(60).optional(),
  units: z.number().int().min(1).max(60).optional(),
  netX: z.number().min(-10_000).max(10_000).optional(),
  netY: z.number().min(-10_000).max(10_000).optional(),
});
const infrastructure = z.object({
  version: z.number().int().min(0),
  assets: z.array(asset).max(500),
  links: z.array(z.object({ id, from: id, to: id, medium: z.enum(["copper", "fiber", "dac", "wireless", "console", "proprietary"]), fromPort: id.optional(), toPort: id.optional(), label: z.string().trim().max(40).optional() })).max(1000),
  zones: z.array(z.object({ id, planId: id, name, line: z.enum(["dashed", "dotted"]), x: share, y: share, width: share, height: share })).max(200),
});
const plan = z.object({ name, image: z.string().min(1).optional() });
const kind = z.object({ name });
const level = z.object({
  kindId: id,
  code: z.string().trim().min(1).max(8),
  name,
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  rank: z.number().int().min(0).max(1000),
});
const grant = z.object({ levelId: id, subject: z.enum(["role", "site", "department", "person", "api_key"]), subjectId: id, siteId: id.optional() });

interface Dependencies {
  org: OrgService;
  infrastructure: InfrastructureService;
  clearance: ClearanceService;
  guard: (minimum: Role) => RequestHandler;
}

const handle = (work: (req: Request, res: Response) => Promise<void> | void): RequestHandler =>
  (req, res, next) => Promise.resolve(work(req, res)).catch(next);
const userOf = (res: Response) => res.locals.user as SessionUser;
const actorOf = (res: Response) => userOf(res).username;
const param = (req: Request, key: string) => String(req.params[key]);

/** Organisation, plans and infrastructure: operators read, admins write. */
export function organisationRoutes({ org, infrastructure: sites, clearance, guard }: Dependencies): Router {
  const router = Router();
  const parseUnit = (body: unknown) => {
    const unit = orgUnit.parse(body);
    clearance.checkRequirement(unit.requiredLevelIds);
    return unit;
  };

  router.get("/org/units", guard("operator"), (_req, res) => void res.json(clearance.visibleUnits(userOf(res))));
  router.post("/org/units", guard("admin"), express.json({ limit: UNIT_BODY_LIMIT }), handle(async (req, res) => {
    res.status(201).json(await org.create(parseUnit(req.body), actorOf(res)));
  }));
  router.put("/org/units/:unitId", guard("admin"), express.json({ limit: UNIT_BODY_LIMIT }), handle(async (req, res) => {
    res.json(await org.update(param(req, "unitId"), parseUnit(req.body), actorOf(res)));
  }));
  router.delete("/org/units/:unitId", guard("admin"), handle(async (req, res) => {
    await org.remove(param(req, "unitId"), actorOf(res));
    res.sendStatus(204);
  }));

  router.get("/sites/:siteId/infrastructure", guard("operator"), handle(async (req, res) => {
    clearance.requireView(userOf(res), param(req, "siteId"));
    res.json(await sites.get(param(req, "siteId")));
  }));
  router.put("/sites/:siteId/infrastructure", guard("admin"), express.json({ limit: INFRASTRUCTURE_BODY_LIMIT }), handle(async (req, res) => {
    const { version, ...content } = infrastructure.parse(req.body);
    res.json(await sites.save(param(req, "siteId"), content, version, actorOf(res)));
  }));
  router.get("/sites/:siteId/plans", guard("operator"), (req, res) => {
    clearance.requireView(userOf(res), param(req, "siteId"));
    res.json(sites.plansOf(param(req, "siteId")));
  });
  router.post("/sites/:siteId/plans", guard("admin"), express.json({ limit: PLAN_BODY_LIMIT }), handle(async (req, res) => {
    res.status(201).json(await sites.addPlan(param(req, "siteId"), plan.parse(req.body), actorOf(res)));
  }));
  router.get("/plans/:planId/image", guard("operator"), (req, res) => {
    clearance.requireView(userOf(res), sites.siteOfPlan(param(req, "planId")));
    res.json({ image: sites.imageOf(param(req, "planId")) });
  });
  router.delete("/plans/:planId", guard("admin"), handle(async (req, res) => {
    await sites.removePlan(param(req, "planId"), actorOf(res));
    res.sendStatus(204);
  }));
  router.get("/clearance", guard("operator"), (_req, res) => void res.json(clearance.scheme()));
  router.post("/clearance/levels", guard("admin"), handle(async (req, res) => {
    res.status(201).json(await clearance.addLevel(level.parse(req.body), actorOf(res)));
  }));
  router.put("/clearance/levels/:levelId", guard("admin"), handle(async (req, res) => {
    res.json(await clearance.updateLevel(param(req, "levelId"), level.parse(req.body), actorOf(res)));
  }));
  router.delete("/clearance/levels/:levelId", guard("admin"), handle(async (req, res) => {
    await clearance.removeLevel(param(req, "levelId"), actorOf(res));
    res.sendStatus(204);
  }));
  router.post("/clearance/kinds", guard("admin"), handle(async (req, res) => {
    res.status(201).json(await clearance.addKind(kind.parse(req.body).name, actorOf(res)));
  }));
  router.put("/clearance/kinds/:kindId", guard("admin"), handle(async (req, res) => {
    res.json(await clearance.renameKind(param(req, "kindId"), kind.parse(req.body).name, actorOf(res)));
  }));
  router.delete("/clearance/kinds/:kindId", guard("admin"), handle(async (req, res) => {
    await clearance.removeKind(param(req, "kindId"), actorOf(res));
    res.sendStatus(204);
  }));
  router.post("/clearance/presets/:presetId", guard("admin"), handle(async (req, res) => {
    res.status(201).json(await clearance.applyPreset(param(req, "presetId"), actorOf(res)));
  }));
  router.post("/clearance/grants", guard("admin"), handle(async (req, res) => {
    res.status(201).json(await clearance.grant(grant.parse(req.body), actorOf(res)));
  }));
  router.delete("/clearance/grants/:grantId", guard("admin"), handle(async (req, res) => {
    await clearance.revoke(param(req, "grantId"), actorOf(res));
    res.sendStatus(204);
  }));
  return router;
}
