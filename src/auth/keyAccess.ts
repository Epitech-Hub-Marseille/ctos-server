import type { ApiKey, SessionUser } from "@ctos/contract";
import { HttpError } from "./errors.js";

/** Who a key acts as. No email, so the ctZNOS clearance filters only open what is granted to its role or to the key itself. */
export function keyPrincipal(key: ApiKey): SessionUser {
  const canCommand = key.scopes.some((scope) => scope === "devices:command" || scope === "sounds:play" || scope === "devices:announce" || scope === "devices:screen" || scope === "campus:screens");
  return { username: `api-key:${key.name}`, displayName: `API key ${key.name}`, role: canCommand ? "operator" : "viewer", provider: "local", apiKeyId: key.id };
}

/** A device outside the limit of a key does not exist for it. */
export function canSeeDevice(key: ApiKey, deviceId: string): boolean {
  return !key.deviceIds || key.deviceIds.includes(deviceId);
}

export function requireScope(key: ApiKey, scope: ApiKey["scopes"][number]): void {
  if (!key.scopes.includes(scope)) throw new HttpError(403, "forbidden", `This API key does not have the scope ${scope}`);
}

export function requireAction(key: ApiKey, action: string): void {
  if (key.actions && !key.actions.includes(action)) throw new HttpError(403, "forbidden", `This API key may not send "${action}"`);
}
