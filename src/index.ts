import { loadConfig } from "./config.js";
import { connectMongo } from "./db/mongo.js";
import { log } from "./log.js";
import { createRuntime } from "./server.js";

const config = loadConfig();
const runtime = await createRuntime(config, await connectMongo(config.mongo));
const { server, identity, ignoredDefaultGroups } = runtime;

server.listen(config.port, () => {
  log("server.started", {
    port: config.port,
    ldap: Boolean(config.ldap),
    entra: Boolean(config.entra),
    serverKeyFingerprint: identity.fingerprint,
    local: Boolean(config.localUsers),
  });
  if (runtime.importedDevices > 0) log("devices.imported", { count: runtime.importedDevices, from: "registry.json" });
  // The one place a password is written to the log: it is how the first sign-in learns it, and it must be replaced then.
  for (const temporary of runtime.temporaryPasswords) {
    log("account.temporary_password", { ...temporary, message: "Sign in with it once and choose a new password" });
  }
  if (ignoredDefaultGroups.length > 0) {
    log("groups.defaults_ignored", { groups: ignoredDefaultGroups, message: "Only read on first startup, add them on the Access page" });
  }
  if (!config.localUsers && !config.ldap && !config.entra) log("server.warning", { message: "No sign-in method configured, nobody can log in" });
});
