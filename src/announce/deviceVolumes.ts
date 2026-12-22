import type { Collection, Database } from "../db/database.js";

/**
 * The kinds of sound with a volume of their own, in percent of the normal level. Critical
 * announcements have a floor, so that they stay audible, and a lower ceiling than the others, because a
 * loud one locked up the audio of a Buddy.
 */
export const VOLUME_CHANNELS = {
  critical: { min: 80, max: 170 },
  normal: { min: 10, max: 300 },
  monika: { min: 10, max: 300 },
  soundboard: { min: 10, max: 300 },
} as const;

export type VolumeChannel = keyof typeof VOLUME_CHANNELS;
export type Volumes = Record<VolumeChannel, number>;

const DEFAULTS: Volumes = { critical: 170, normal: 100, monika: 100, soundboard: 100 };

/** Only what was changed: the rest follows the defaults. */
type Stored = Partial<Volumes> & { deviceId: string };

/**
 * The volumes of each device. Kept here and not on the robot: announcements all reach a device the same
 * way, so only the server can tell them apart.
 */
export class DeviceVolumes {
  private constructor(
    private readonly collection: Collection<Stored> | null,
    private readonly byDevice: Map<string, Partial<Volumes>>,
  ) {}

  /** Without a database, for tests: nothing outlives the process. */
  static inMemory(): DeviceVolumes {
    return new DeviceVolumes(null, new Map());
  }

  static async load(database: Database): Promise<DeviceVolumes> {
    const collection = database.collection<Stored>("device_volumes");
    const stored = await collection.all();
    return new DeviceVolumes(collection, new Map(stored.map(({ deviceId, ...volumes }) => [deviceId, volumes])));
  }

  get(deviceId: string): Volumes {
    const volumes = { ...DEFAULTS, ...this.byDevice.get(deviceId) };
    // A value saved under earlier ranges must not get past the current ones.
    for (const channel of Object.keys(VOLUME_CHANNELS) as VolumeChannel[]) {
      const { min, max } = VOLUME_CHANNELS[channel];
      volumes[channel] = Math.min(max, Math.max(min, volumes[channel]));
    }
    return volumes;
  }

  async set(deviceId: string, changes: Partial<Volumes>): Promise<void> {
    const volumes = { ...this.byDevice.get(deviceId), ...changes };
    await this.collection?.put(deviceId, { deviceId, ...volumes });
    this.byDevice.set(deviceId, volumes);
  }
}
