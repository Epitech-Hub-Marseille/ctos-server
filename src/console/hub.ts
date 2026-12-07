import { randomUUID } from "node:crypto";
import type { ClientMessage, ServerMessage, SessionUser } from "@ctos/contract";
import { parseCommandRequest } from "./commandRequest.js";
import type { WebSocket, WebSocketServer } from "ws";
import type { SessionService } from "../auth/session.js";
import { HttpError } from "../auth/errors.js";
import type { FleetService } from "../fleet/fleet.js";
import { log } from "../log.js";
import { MAX_BUFFERED_VIDEO_BYTES, VideoGate } from "./videoGate.js";

const AUTH_TIMEOUT_MS = 10_000;
const MAX_CONSOLE_MESSAGE_BYTES = 16 * 1024;

function deviceIdOf(message: ServerMessage): string | null {
  switch (message.type) {
    case "device.status": return message.device.id;
    case "telemetry": return message.sample.deviceId;
    case "command.update": return message.command.deviceId;
    case "video.frame": return message.deviceId;
    case "audio.frame": return message.deviceId;
    case "people.update": return message.deviceId;
    case "people.seen": return message.deviceId;
    default: return null;
  }
}

/** Browser endpoint. The first message must be auth with a session token, commands need operator or admin. */
export function attachConsoleHub(wss: WebSocketServer, sessions: SessionService, fleet: FleetService): void {
  wss.on("connection", (socket: WebSocket) => {
    let user: SessionUser | null = null;
    let subscribed = new Set<string>();
    const watcherId = randomUUID();
    const watching = new Set<string>();
    const videoGate = new VideoGate();
    const send = (message: ServerMessage) => socket.readyState === socket.OPEN && socket.send(JSON.stringify(message));
    const authTimer = setTimeout(() => socket.close(4401), AUTH_TIMEOUT_MS);

    const unsubscribe = fleet.subscribe((message) => {
      if (!user) return;
      if (message.type === "alert") {
        if (user.role !== "viewer" || message.alert.category !== "people") send(message);
        return;
      }
      if (message.type === "znos.changed") {
        if (user.role !== "viewer") send(message);
        return;
      }
      const deviceId = deviceIdOf(message);
      if (!deviceId) return;
      if (message.type === "video.frame") {
        if (watching.has(deviceId) && videoGate.allows(deviceId, message.key, socket.bufferedAmount)) send(message);
        return;
      }
      if (message.type === "audio.frame") {
        // Same audience as the picture. A console that is behind loses sound rather than hearing it late.
        if (watching.has(deviceId) && socket.bufferedAmount < MAX_BUFFERED_VIDEO_BYTES) send(message);
        return;
      }
      if ((message.type === "people.update" || message.type === "people.seen") && user.role === "viewer") return; // viewers do not see people
      if (subscribed.has(deviceId)) send(message);
    });

    const handle = async (raw: Buffer) => {
      if (raw.length > MAX_CONSOLE_MESSAGE_BYTES) return socket.close(1009);
      let message: ClientMessage;
      try {
        message = JSON.parse(raw.toString()) as ClientMessage;
      } catch {
        return send({ type: "error", error: { code: "invalid_command", message: "Message is not valid JSON" } });
      }

      if (!user) {
        // The token travels in the first message, not the URL, so it stays out of access logs.
        const verified = message.type === "auth" ? await sessions.verify(message.token) : null;
        if (!verified) {
          send({ type: "error", error: { code: "unauthorized", message: "Send a valid auth message first" } });
          return socket.close(4401);
        }
        user = verified;
        clearTimeout(authTimer);
        return send({ type: "auth.ok" });
      }

      if (message.type === "subscribe") {
        subscribed = new Set(message.deviceIds);
        for (const id of subscribed) {
          const device = fleet.getDevice(id);
          if (device) send({ type: "device.status", device });
        }
      } else if (message.type === "video.watch" || message.type === "video.unwatch") {
        try {
          if (message.type === "video.unwatch") {
            watching.delete(message.deviceId);
            return fleet.unwatchVideo(message.deviceId, watcherId);
          }
          // Camera feeds are more sensitive than telemetry, so viewers do not get them.
          if (user.role === "viewer") throw new HttpError(403, "forbidden", "Your role cannot watch video");
          videoGate.join(message.deviceId);
          fleet.watchVideo(message.deviceId, watcherId, user.username, user.displayName);
          watching.add(message.deviceId);
        } catch (error) {
          const known = error instanceof HttpError ? error : null;
          send({ type: "error", error: { code: known?.code ?? "invalid_command", message: known?.message ?? "Cannot start video" } });
        }
      } else if (message.type === "audio.talk") {
        try {
          if (user.role === "viewer") throw new HttpError(403, "forbidden", "Your role cannot talk through a device");
          fleet.talk(message.deviceId, message.data, user);
        } catch (error) {
          const known = error instanceof HttpError ? error : null;
          if (!known) log("console.error", { error: String(error) });
          send({ type: "error", error: { code: known?.code ?? "invalid_command", message: known?.message ?? "Cannot talk" } });
        }
      } else if (message.type === "command") {
        try {
          if (user.role === "viewer") throw new HttpError(403, "forbidden", "Your role cannot send commands");
          fleet.submit(message.deviceId, parseCommandRequest(message.command), user, message.requestId);
        } catch (error) {
          const known = error instanceof HttpError ? error : null;
          if (!known) log("console.error", { error: String(error) });
          send({ type: "error", requestId: message.requestId, error: { code: known?.code ?? "invalid_command", message: known?.message ?? "Command failed" } });
        }
      }
    };

    // Handled one at a time: auth is asynchronous and a subscribe sent right behind it must see the user.
    let queue: Promise<unknown> = Promise.resolve();
    socket.on("message", (raw: Buffer) => {
      queue = queue.then(() => handle(raw)).catch((error) => log("console.error", { error: String(error) }));
    });

    socket.on("close", () => {
      clearTimeout(authTimer);
      unsubscribe();
      fleet.dropWatcher(watcherId);
    });
    socket.on("error", () => undefined);
  });
}
