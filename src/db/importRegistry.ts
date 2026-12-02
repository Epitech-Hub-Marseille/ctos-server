import { existsSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { DeviceRecord } from "../fleet/registry.js";
import type { Database } from "./database.js";

/**
 * Earlier versions kept devices in DATA_DIR/registry.json. Copies them into the database once, so
 * enrolled devices keep working, and renames the file so it is not read again.
 */
export async function importRegistryFile(dataDir: string, database: Database): Promise<number> {
  const file = join(dataDir, "registry.json");
  if (!existsSync(file)) return 0;
  const devices = database.collection<DeviceRecord>("devices");
  if ((await devices.all()).length > 0) return 0;
  const records = JSON.parse(readFileSync(file, "utf8")) as DeviceRecord[];
  for (const record of records) await devices.put(record.deviceId, record);
  renameSync(file, `${file}.imported`);
  return records.length;
}
