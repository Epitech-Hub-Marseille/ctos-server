import type { PhoneSettings, PhoneSettingsRequest } from "@ctos/contract";
import { phoneAccount } from "@ctos/contract/link";
import { HttpError } from "../auth/errors.js";
import type { Collection, Database } from "../db/database.js";
import type { FleetService } from "../fleet/fleet.js";
import { log } from "../log.js";

type Account = PhoneSettings & { password: string };

/** SIP accounts of the devices. A device receives its account on connecting and does not store it. */
export class PhoneService {
  private constructor(
    private readonly collection: Collection<Account & { deviceId: string }>,
    private readonly fleet: FleetService,
  ) {}

  static load(database: Database, fleet: FleetService): PhoneService {
    const service = new PhoneService(database.collection("phones"), fleet);
    fleet.onDeviceReady((deviceId) => {
      service.send(deviceId).catch((error: unknown) => log("database.error", { deviceId, cause: String(error) }));
    });
    return service;
  }

  async get(deviceId: string): Promise<PhoneSettings> {
    const stored = await this.collection.get(deviceId);
    if (!stored) throw new HttpError(404, "not_found", "This device has no phone account");
    return describe(stored);
  }

  async set(deviceId: string, request: PhoneSettingsRequest, actor: string): Promise<PhoneSettings> {
    if (!this.fleet.capabilities(deviceId)?.phone) throw new HttpError(400, "invalid_command", "This device cannot be called");
    const stored = await this.collection.get(deviceId);
    const parsed = phoneAccount.safeParse({ ...request, password: request.password || stored?.password });
    if (!parsed.success) {
      const field = parsed.error.issues[0]?.path.join(".") ?? "account";
      throw new HttpError(400, "invalid_command", `Check the ${field} of the phone account`);
    }
    await this.collection.put(deviceId, { deviceId, ...parsed.data });
    log("phone.configured", { actor, deviceId, server: parsed.data.server, extension: parsed.data.username });
    await this.send(deviceId);
    return describe(parsed.data);
  }

  async remove(deviceId: string, actor: string): Promise<void> {
    await this.collection.delete(deviceId);
    log("phone.removed", { actor, deviceId });
    await this.send(deviceId);
  }

  private async send(deviceId: string): Promise<void> {
    if (!this.fleet.capabilities(deviceId)?.phone) return;
    const stored = await this.collection.get(deviceId);
    const account = stored ? { ...describe(stored), password: stored.password } : null;
    this.fleet.sendToDevice(deviceId, { type: "phone.configure", payload: { account } });
  }
}

/** Without the password, which never leaves towards the console. */
function describe({ server, port, username, answerAfterSeconds }: Account): PhoneSettings {
  return { server, port, username, answerAfterSeconds };
}
