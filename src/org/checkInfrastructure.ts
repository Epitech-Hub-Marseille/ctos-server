import type { Asset, SiteInfrastructure } from "@ctos/contract";

const DEFAULT_RACK_UNITS = 42;

export type InfrastructureContent = Pick<SiteInfrastructure, "assets" | "links" | "zones">;

/** What is inconsistent in the equipment of a site, as sentences for the person who entered it. */
export function checkInfrastructure({ assets, links, zones }: InfrastructureContent, planIds: ReadonlySet<string>): string[] {
  const byId = new Map(assets.map((asset) => [asset.id, asset]));
  const problems: string[] = [];
  if (byId.size !== assets.length) problems.push("Two pieces of equipment have the same id");

  for (const asset of assets) {
    if (asset.planId && !planIds.has(asset.planId)) problems.push(`${asset.name} is on a plan that does not exist`);
    if (asset.rackId) problems.push(...checkMounting(asset, byId.get(asset.rackId), assets));
  }
  for (const link of links) {
    if (!byId.has(link.from) || !byId.has(link.to)) problems.push("A connection leads to equipment that does not exist");
    else if (link.from === link.to) problems.push(`${byId.get(link.from)!.name} is connected to itself`);
  }
  problems.push(...checkPorts(links, byId));
  if (zones.some((zone) => !planIds.has(zone.planId))) problems.push("A zone is on a plan that does not exist");
  return [...new Set(problems)];
}

/** A named port has to exist on its equipment, and takes one connection. */
function checkPorts(links: SiteInfrastructure["links"], byId: Map<string, Asset>): string[] {
  const problems: string[] = [];
  const used = new Set<string>();
  for (const link of links) {
    for (const [assetId, portId] of [[link.from, link.fromPort], [link.to, link.toPort]]) {
      const asset = byId.get(assetId!);
      if (!portId || !asset) continue;
      const port = asset.ports?.find((candidate) => candidate.id === portId);
      if (!port) problems.push(`A connection uses a port ${asset.name} does not have`);
      else if (used.has(`${assetId} ${portId}`)) problems.push(`${port.name} of ${asset.name} has two connections`);
      used.add(`${assetId} ${portId}`);
    }
  }
  return problems;
}

function checkMounting(asset: Asset, rack: Asset | undefined, assets: Asset[]): string[] {
  if (rack?.kind !== "rack" || asset.kind === "rack") return [`${asset.name} cannot be mounted there`];
  const top = topUnit(asset);
  const height = rack.units ?? DEFAULT_RACK_UNITS;
  if (asset.unit === undefined || top > height) return [`${asset.name} does not fit in ${rack.name}, which has ${height} units`];
  const other = assets.find(
    (candidate) => candidate !== asset && candidate.rackId === rack.id && candidate.unit !== undefined
      && candidate.unit <= top && topUnit(candidate) >= asset.unit!,
  );
  // Named in a fixed order, so a collision is reported once and not once from each side.
  return other ? [`${[asset.name, other.name].sort().join(" and ")} share a unit in ${rack.name}`] : [];
}

const topUnit = (asset: Asset): number => (asset.unit ?? 1) + (asset.units ?? 1) - 1;
