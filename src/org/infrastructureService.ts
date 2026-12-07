import { randomBytes } from "node:crypto";
import type { FloorPlan, FloorPlanRequest, SiteInfrastructure } from "@ctos/contract";
import { HttpError } from "../auth/errors.js";
import type { Collection, Database } from "../db/database.js";
import { log } from "../log.js";
import { checkInfrastructure, type InfrastructureContent } from "./checkInfrastructure.js";

export const MAX_PLAN_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_PLANS_PER_SITE = 30;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);

type StoredPlan = Omit<FloorPlan, "hasImage"> & { image?: string };

/** Building plans, equipment and wiring of the sites (decision 0015). */
export class InfrastructureService {
  private constructor(
    private readonly sites: Collection<SiteInfrastructure>,
    private readonly planImages: Collection<StoredPlan>,
    private plans: StoredPlan[],
    private readonly isSite: (siteId: string) => boolean,
    private readonly onChanged: (siteId: string) => void,
  ) {}

  static async load(database: Database, isSite: (siteId: string) => boolean, onChanged: (siteId: string) => void) {
    const planImages = database.collection<StoredPlan>("plans");
    const sites = database.collection<SiteInfrastructure>("infrastructure");
    return new InfrastructureService(sites, planImages, await planImages.all(), isSite, onChanged);
  }

  async get(siteId: string): Promise<SiteInfrastructure> {
    this.requireSite(siteId);
    return (await this.sites.get(siteId)) ?? { siteId, version: 0, assets: [], links: [], zones: [] };
  }

  /** Replaces the content of a site. Throws HttpError, 409 when somebody saved in between. */
  async save(siteId: string, content: InfrastructureContent, version: number, actor: string): Promise<SiteInfrastructure> {
    const current = await this.get(siteId);
    if (current.version !== version) {
      throw new HttpError(409, "invalid_command", "Somebody else changed this site, your last change was not saved");
    }
    const problems = checkInfrastructure(content, new Set(this.plansOf(siteId).map((plan) => plan.id)));
    if (problems.length > 0) throw new HttpError(400, "invalid_command", problems.join(". "));
    const saved = { siteId, version: version + 1, ...content };
    await this.sites.put(siteId, saved);
    log("infrastructure.saved", { actor, siteId, assets: content.assets.length, links: content.links.length });
    this.onChanged(siteId);
    return saved;
  }

  plansOf(siteId: string): FloorPlan[] {
    return this.plans
      .filter((plan) => plan.siteId === siteId)
      .map(({ image, ...plan }) => ({ ...plan, hasImage: image !== undefined }));
  }

  siteOfPlan(planId: string): string {
    const plan = this.plans.find((candidate) => candidate.id === planId);
    if (!plan) throw new HttpError(404, "not_found", `Unknown plan "${planId}"`);
    return plan.siteId;
  }

  imageOf(planId: string): string {
    const image = this.plans.find((plan) => plan.id === planId)?.image;
    if (!image) throw new HttpError(404, "not_found", "This plan has no picture");
    return image;
  }

  async addPlan(siteId: string, { name, image }: FloorPlanRequest, actor: string): Promise<FloorPlan> {
    this.requireSite(siteId);
    if (this.plansOf(siteId).length >= MAX_PLANS_PER_SITE) {
      throw new HttpError(400, "invalid_command", `A site has at most ${MAX_PLANS_PER_SITE} plans`);
    }
    if (image !== undefined) checkImage(image);
    const plan: StoredPlan = { id: `plan-${randomBytes(6).toString("hex")}`, siteId, name, ...(image ? { image } : {}) };
    this.plans.push(plan);
    await this.planImages.put(plan.id, plan);
    log("plan.added", { actor, siteId, planId: plan.id });
    this.onChanged(siteId);
    return { id: plan.id, siteId, name, hasImage: image !== undefined };
  }

  /** Equipment placed on the plan stays in the site, only its place is forgotten. */
  async removePlan(planId: string, actor: string): Promise<void> {
    const plan = this.plans.find((candidate) => candidate.id === planId);
    if (!plan) throw new HttpError(404, "not_found", `Unknown plan "${planId}"`);
    this.plans = this.plans.filter((candidate) => candidate !== plan);
    await this.planImages.delete(planId);
    const content = await this.sites.get(plan.siteId);
    if (content) {
      await this.sites.put(plan.siteId, {
        ...content,
        version: content.version + 1,
        assets: content.assets.map((asset) => (asset.planId === planId ? { ...asset, planId: undefined, x: undefined, y: undefined } : asset)),
        zones: content.zones.filter((zone) => zone.planId !== planId),
      });
    }
    log("plan.removed", { actor, siteId: plan.siteId, planId });
    this.onChanged(plan.siteId);
  }

  async removeSite(siteId: string): Promise<void> {
    for (const plan of this.plans.filter((candidate) => candidate.siteId === siteId)) await this.planImages.delete(plan.id);
    this.plans = this.plans.filter((plan) => plan.siteId !== siteId);
    await this.sites.delete(siteId);
  }

  private requireSite(siteId: string): void {
    if (!this.isSite(siteId)) throw new HttpError(404, "not_found", `Unknown site "${siteId}"`);
  }
}

/** The browser shows this as a picture. Only what really starts like a PNG or JPEG is kept. */
function checkImage(base64: string): void {
  const bytes = Buffer.from(base64, "base64");
  const isPicture = bytes.subarray(0, 4).equals(PNG_SIGNATURE) || bytes.subarray(0, 3).equals(JPEG_SIGNATURE);
  if (!isPicture) throw new HttpError(400, "invalid_command", "The plan must be a PNG or JPEG picture");
  if (bytes.length > MAX_PLAN_IMAGE_BYTES) throw new HttpError(413, "invalid_command", "The picture is larger than 2 MB");
}
