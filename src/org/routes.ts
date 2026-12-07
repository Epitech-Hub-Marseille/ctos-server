import express, { Router, type Request, type RequestHandler, type Response } from "express";
import type { Role, SessionUser } from "@ctos/contract";
import { z } from "zod";
import type { InfrastructureService } from "./infrastructureService.js";
import type { OrgService } from "./orgService.js";

/** 2 MB of picture in base64, with room for the JSON. */
const PLAN_BODY_LIMIT = "2900kb";
const INFRASTRUCTURE_BODY_LIMIT = "600kb";
export const LARGE_ORG_BODIES = /^\/api\/v1\/sites\/[^/]+\/(plans|infrastructure)\/?$/; // e.g. /api/v1/sites/org-1/plans

const id = z.string().min(1).max(64);
const name = z.string().trim().min(1).max(64);
const share = z.number().min(0).max(1);
const orgUnit = z.object({
  kind: z.enum(["region", "site", "department"]),
  name: z.string().trim().min(1).max(48),
  parentId: id.optional(),
  address: z.string().trim().max(200).optional(),
});
const asset = z.object({
  id,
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
  links: z.array(z.object({ id, from: id, to: id, medium: z.enum(["copper", "fiber", "wireless"]), label: z.string().trim().max(40).optional() })).max(1000),
  zones: z.array(z.object({ id, planId: id, name, line: z.enum(["dashed", "dotted"]), x: share, y: share, width: share, height: share })).max(200),
});
const plan = z.object({ name, image: z.string().min(1).optional() });

interface Dependencies {
  org: OrgService;
  infrastructure: InfrastructureService;
  guard: (minimum: Role) => RequestHandler;
}

const handle = (work: (req: Request, res: Response) => Promise<void> | void): RequestHandler =>
  (req, res, next) => Promise.resolve(work(req, res)).catch(next);
const actorOf = (res: Response) => (res.locals.user as SessionUser).username;
const param = (req: Request, key: string) => String(req.params[key]);

/** Organisation, plans and infrastructure: operators read, admins write. */
export function organisationRoutes({ org, infrastructure: sites, guard }: Dependencies): Router {
  const router = Router();
  router.get("/org/units", guard("operator"), (_req, res) => void res.json(org.list()));
  router.post("/org/units", guard("admin"), handle(async (req, res) => {
    res.status(201).json(await org.create(orgUnit.parse(req.body), actorOf(res)));
  }));
  router.put("/org/units/:unitId", guard("admin"), handle(async (req, res) => {
    res.json(await org.update(param(req, "unitId"), orgUnit.parse(req.body), actorOf(res)));
  }));
  router.delete("/org/units/:unitId", guard("admin"), handle(async (req, res) => {
    await org.remove(param(req, "unitId"), actorOf(res));
    res.sendStatus(204);
  }));

  router.get("/sites/:siteId/infrastructure", guard("operator"), handle(async (req, res) => {
    res.json(await sites.get(param(req, "siteId")));
  }));
  router.put("/sites/:siteId/infrastructure", guard("admin"), express.json({ limit: INFRASTRUCTURE_BODY_LIMIT }), handle(async (req, res) => {
    const { version, ...content } = infrastructure.parse(req.body);
    res.json(await sites.save(param(req, "siteId"), content, version, actorOf(res)));
  }));
  router.get("/sites/:siteId/plans", guard("operator"), (req, res) => void res.json(sites.plansOf(param(req, "siteId"))));
  router.post("/sites/:siteId/plans", guard("admin"), express.json({ limit: PLAN_BODY_LIMIT }), handle(async (req, res) => {
    res.status(201).json(await sites.addPlan(param(req, "siteId"), plan.parse(req.body), actorOf(res)));
  }));
  router.get("/plans/:planId/image", guard("operator"), (req, res) => void res.json({ image: sites.imageOf(param(req, "planId")) }));
  router.delete("/plans/:planId", guard("admin"), handle(async (req, res) => {
    await sites.removePlan(param(req, "planId"), actorOf(res));
    res.sendStatus(204);
  }));
  return router;
}
