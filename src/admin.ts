/**
 * Maintenance commands, run next to the server:
 *   node dist/admin.js reset-password <username>   new temporary password for a local account
 *   node dist/admin.js reset-groups                forget the stored groups, the next start reads the environment again
 */
import { resetGroups } from "./auth/groupStore.js";
import { LocalAccounts, type LocalAccount } from "./auth/local.js";
import { loadConfig } from "./config.js";
import { connectMongo } from "./db/mongo.js";

const [command, username] = process.argv.slice(2);
const database = await connectMongo(loadConfig().mongo);
try {
  if (command === "reset-password" && username) {
    const { password } = await new LocalAccounts(database.collection<LocalAccount>("accounts")).resetPassword(username);
    console.log(`Temporary password for ${username}: ${password}`);
  } else if (command === "reset-groups") {
    await resetGroups(database);
    console.log("Stored groups removed. Restart the server to read the defaults from the environment.");
  } else {
    console.error("Usage: admin.js reset-password <username> | reset-groups");
    process.exitCode = 1;
  }
} finally {
  await database.close();
}
