import type { Device, RtspCameraRequest } from "@ctos/contract";
import { HttpError } from "../auth/errors.js";
import type { Collection, Database } from "../db/database.js";
import type { FleetService } from "../fleet/fleet.js";
import type { DeviceRegistry } from "../fleet/registry.js";
import { OnvifPtz } from "./onvif.js";
import { CAMERA_FPS, CAMERA_WIDTH, RtspConnection, cameraActions } from "./rtspConnection.js";

export interface RtspCamera extends RtspCameraRequest {
  deviceId: string;
}

const CAMERA_HEIGHT = 720;
/** A camera is on mains power. Reporting a full battery keeps the fleet from calling it degraded. */
const MAINS_BATTERY_PERCENT = 100;

/**
 * Network cameras added by hand (decision 0021). Their credentials are kept in the database as written,
 * since the camera needs them back, and no route returns them.
 */
export class RtspCameras {
  private constructor(
    private readonly store: Collection<RtspCamera>,
    private readonly registry: DeviceRegistry,
    private readonly fleet: FleetService,
  ) {}

  static async load(database: Database, registry: DeviceRegistry, fleet: FleetService): Promise<RtspCameras> {
    const cameras = new RtspCameras(database.collection<RtspCamera>("rtsp_cameras"), registry, fleet);
    for (const camera of await cameras.store.all()) cameras.connect(camera);
    return cameras;
  }

  async add(request: RtspCameraRequest): Promise<Device> {
    requireProtocol(request.url, ["rtsp:", "rtsps:"], "The stream address must start with rtsp:// or rtsps://");
    if (request.onvifUrl) requireProtocol(request.onvifUrl, ["http:", "https:"], "The ONVIF address must start with http:// or https://");
    const record = await this.registry.addCamera(request.name);
    const camera = { ...request, name: record.name, deviceId: record.deviceId };
    await this.store.put(camera.deviceId, camera);
    this.connect(camera);
    return this.fleet.getDevice(camera.deviceId)!;
  }

  /** Forgets the credentials of a revoked device. Harmless for a device that is no camera. */
  async remove(deviceId: string): Promise<void> {
    await this.store.delete(deviceId);
  }

  private connect(camera: RtspCamera): void {
    if (this.registry.get(camera.deviceId)?.status !== "active") return;
    const ptz = camera.onvifUrl ? new OnvifPtz({ url: camera.onvifUrl, username: camera.username, password: camera.password }) : undefined;
    const connection = new RtspConnection(camera, (data) => this.fleet.onVideoFrame(camera.deviceId, { data }), ptz);
    this.fleet.attach(camera.deviceId, connection);
    this.fleet.onCapabilities(camera.deviceId, {
      protocol: "rtsp",
      model: "RTSP camera",
      actions: cameraActions(Boolean(ptz)),
      video: { codec: "jpeg", width: CAMERA_WIDTH, height: CAMERA_HEIGHT, maxFps: CAMERA_FPS },
    });
    this.fleet.onTelemetry(camera.deviceId, { batteryPercent: MAINS_BATTERY_PERCENT, metrics: { power: "mains" } });
  }
}

function requireProtocol(address: string, allowed: string[], message: string): void {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw new HttpError(400, "invalid_command", message);
  }
  if (!allowed.includes(url.protocol)) throw new HttpError(400, "invalid_command", message);
  if (url.username || url.password) throw new HttpError(400, "invalid_command", "Put the user and password in their own fields, not in the address");
}
