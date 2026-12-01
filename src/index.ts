import { loadConfig } from "./config.js";
import { log } from "./log.js";
import { createRuntime } from "./server.js";

const config = loadConfig();
const { server, identity } = createRuntime(config);

server.listen(config.port, () => {
  log("server.started", {
    port: config.port,
    ldap: Boolean(config.ldap),
    entra: Boolean(config.entra),
    serverKeyFingerprint: identity.fingerprint,
    local: Boolean(config.localUsers),
  });
  if (!config.localUsers && !config.ldap && !config.entra) log("server.warning", { message: "No sign-in method configured, nobody can log in" });
});
