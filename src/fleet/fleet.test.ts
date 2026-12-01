import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateIdentity } from "@ctos/contract/link";
import { describe, expect, it, vi } from "vitest";
import { FleetService, type DeviceConnection } from "./fleet.js";
import { DeviceRegistry } from "./registry.js";

function setup(orderTimeoutMs: number) {
  const registry = new DeviceRegistry(join(mkdtempSync(join(tmpdir(), "ctos-")), "registry.json"));
  const request = registry.requestEnrollment(generateIdentity().publicKey, "Buddy");
  registry.approve(request.deviceId);
  const fleet = new FleetService(registry, orderTimeoutMs);
  const connection: DeviceConnection = { sendCommand: vi.fn(() => true), close: vi.fn() };
  fleet.attach(request.deviceId, connection);
  fleet.onCapabilities(request.deviceId, {
    protocol: "buddy.v1", model: "Buddy",
    actions: [{ name: "speak", label: "Speak", description: "", mode: "order", params: [{ name: "text", type: "string", required: true, description: "" }] }],
  });
  return { fleet, connection, deviceId: request.deviceId };
}

describe("FleetService", () => {
  it("fails_an_order_when_the_device_does_not_answer_in_time", async () => {
    vi.useFakeTimers();
    const { fleet, deviceId } = setup(1000);
    const record = fleet.submit(deviceId, { action: "speak", params: { text: "hi" } }, "tester");
    await vi.advanceTimersByTimeAsync(1001);
    expect(fleet.commandsFor(deviceId).find((c) => c.id === record.id)).toMatchObject({ status: "failed", message: "No answer from the device" });
    vi.useRealTimers();
  });

  it("keeps_the_final_status_when_a_late_answer_arrives", () => {
    const { fleet, deviceId } = setup(60_000);
    const record = fleet.submit(deviceId, { action: "speak", params: { text: "hi" } }, "tester");
    fleet.onCommandResult(deviceId, { ref: record.id, status: "succeeded" });
    fleet.onCommandResult(deviceId, { ref: record.id, status: "failed", message: "late" });
    expect(fleet.commandsFor(deviceId)[0]?.status).toBe("succeeded");
  });

  it("closes_the_older_connection_when_a_device_reconnects", () => {
    const { fleet, connection, deviceId } = setup(60_000);
    fleet.attach(deviceId, { sendCommand: () => true, close: vi.fn() });
    expect(connection.close).toHaveBeenCalledWith(4409);
  });

  it("marks_a_device_offline_after_it_disconnects", () => {
    const { fleet, connection, deviceId } = setup(60_000);
    fleet.detach(deviceId, connection);
    expect(fleet.getDevice(deviceId)?.status).toBe("offline");
    expect(() => fleet.submit(deviceId, { action: "speak", params: { text: "x" } }, "t")).toThrow(/offline/);
  });

  it("flags_a_low_battery_as_degraded", () => {
    const { fleet, deviceId } = setup(60_000);
    fleet.onTelemetry(deviceId, { batteryPercent: 10, metrics: {} });
    expect(fleet.getDevice(deviceId)?.status).toBe("degraded");
  });
});
