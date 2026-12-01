import { createServer } from "node:http";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { createApp } from "./app.js";
import { EntraAuthenticator } from "./auth/entra.js";
import { LdapAuthenticator } from "./auth/ldap.js";
import { LocalAuthenticator, parseLocalUsers } from "./auth/local.js";
import { SessionService } from "./auth/session.js";
import type { Config } from "./config.js";
import { attachConsoleHub } from "./console/hub.js";
import { FleetService } from "./fleet/fleet.js";
import { attachDeviceGateway } from "./fleet/gateway.js";
import { DeviceRegistry } from "./fleet/registry.js";
import { loadOrCreateServerIdentity } from "./fleet/serverIdentity.js";

const MAX_DEVICE_FRAME_BYTES = 64 * 1024;
const MAX_CONSOLE_FRAME_BYTES = 16 * 1024;

/** Builds every part of the server without listening, so tests can start it on any port. */
export function createRuntime(config: Config) {
  const identity = loadOrCreateServerIdentity(config.dataDir);
  const registry = new DeviceRegistry(join(config.dataDir, "registry.json"));
  const fleet = new FleetService(registry);
  const sessions = new SessionService(config.sessionSecret, config.sessionTtlHours);

  const app = createApp({
    sessions,
    fleet,
    registry,
    local: config.localUsers ? new LocalAuthenticator(parseLocalUsers(config.localUsers)) : null,
    ldap: config.ldap && { authenticator: new LdapAuthenticator(config.ldap, config.ldapGroups), name: config.ldap.name },
    entra: config.entra && { authenticator: new EntraAuthenticator(config.entra, config.entraGroups), name: config.entra.name },
    server: { publicKey: identity.publicKey, fingerprint: identity.fingerprint },
    publicUrl: config.publicUrl,
    corsOrigin: config.corsOrigin,
    trustProxyHops: config.trustProxyHops,
    loginAttemptsPerMinute: config.loginAttemptsPerMinute,
    enrollRequestsPerMinute: config.enrollRequestsPerMinute,
  });

  const server = createServer(app);
  const consoleWss = new WebSocketServer({ noServer: true, maxPayload: MAX_CONSOLE_FRAME_BYTES });
  const deviceWss = new WebSocketServer({ noServer: true, maxPayload: MAX_DEVICE_FRAME_BYTES });
  attachConsoleHub(consoleWss, sessions, fleet);
  attachDeviceGateway({ wss: deviceWss, registry, fleet, serverPrivateKey: identity.privateKey, trustProxyHops: config.trustProxyHops });

  server.on("upgrade", (request, socket, head) => {
    const { pathname } = new URL(request.url ?? "/", "http://localhost");
    const target = pathname === "/api/ws/v1" ? consoleWss : pathname === "/api/ws/device" ? deviceWss : null;
    if (!target) return void socket.destroy();
    target.handleUpgrade(request, socket, head, (ws) => target.emit("connection", ws, request));
  });

  return { server, sessions, registry, fleet, identity };
}
