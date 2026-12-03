import { generateIdentity } from "@ctos/contract/link";
import { describe, expect, it, vi } from "vitest";
import { MemoryDatabase } from "../db/database.js";
import { FleetService, type DeviceConnection } from "./fleet.js";
import { DeviceRegistry } from "./registry.js";

const alice = { username: "alice", displayName: "Alice", role: "operator" as const };

async function setup(orderTimeoutMs: number, controlIdleMs?: number) {
  const registry = await DeviceRegistry.load(new MemoryDatabase());
  const request = await registry.requestEnrollment(generateIdentity().publicKey, "Buddy");
  await registry.approve(request.deviceId);
  const fleet = new FleetService(registry, orderTimeoutMs, controlIdleMs);
  const connection: DeviceConnection = {
    sendCommand: vi.fn(() => true), close: vi.fn(), setController: vi.fn(), setVideo: vi.fn(), setScreenImage: vi.fn(() => true),
    sendSpeech: vi.fn(() => true), setClip: vi.fn(() => true), sendFrame: vi.fn(() => true),
  };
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
    const { fleet, deviceId } = await setup(1000);
    const record = fleet.submit(deviceId, { action: "speak", params: { text: "hi" } }, alice);
    await vi.advanceTimersByTimeAsync(1001);
    expect(fleet.commandsFor(deviceId).find((c) => c.id === record.id)).toMatchObject({ status: "failed", message: "No answer from the device" });
    vi.useRealTimers();
  });

  it("keeps_the_final_status_when_a_late_answer_arrives", async () => {
    const { fleet, deviceId } = await setup(60_000);
    const record = fleet.submit(deviceId, { action: "speak", params: { text: "hi" } }, alice);
    fleet.onCommandResult(deviceId, { ref: record.id, status: "succeeded" });
    fleet.onCommandResult(deviceId, { ref: record.id, status: "failed", message: "late" });
    expect(fleet.commandsFor(deviceId)[0]?.status).toBe("succeeded");
  });

  it("reports_a_failed_order_by_its_label", async () => {
    const { fleet, deviceId } = await setup(60_000);
    const activities: unknown[] = [];
    fleet.onActivity((activity) => activities.push(activity));
    const record = fleet.submit(deviceId, { action: "speak", params: { text: "hi" } }, alice);
    fleet.onCommandResult(deviceId, { ref: record.id, status: "failed", message: "Speaker busy" });
    expect(activities).toContainEqual({ kind: "failure", deviceId, label: "Speak", reason: "Speaker busy" });
  });

  it("releases_control_early_for_its_holder_or_an_admin_only", async () => {
    const { fleet, connection, deviceId } = await setup(60_000);
    fleet.submit(deviceId, { action: "speak", params: { text: "hi" } }, alice);
    expect(fleet.getDevice(deviceId)?.controller).toEqual({ username: "alice", displayName: "Alice" });
    expect(() => fleet.releaseControl(deviceId, { username: "bob", displayName: "Bob", role: "operator" })).toThrow(/Alice is in control/);
    fleet.releaseControl(deviceId, alice);
    expect(connection.setController).toHaveBeenLastCalledWith({ active: false, userName: "Alice", role: "operator" });
    expect(fleet.getDevice(deviceId)?.controller).toBeUndefined();
  });

  it("reports_a_drive_as_movement_but_not_letting_go_of_the_pad", async () => {
    const { fleet, deviceId } = await setup(60_000);
    fleet.onCapabilities(deviceId, {
      protocol: "buddy.v1", model: "Buddy",
      actions: [{ name: "drive", label: "Drive", description: "", mode: "direct", params: [
        { name: "linear", type: "number", required: true, description: "" }, { name: "angular", type: "number", required: true, description: "" }] }],
    });
    const kinds: string[] = [];
    fleet.onActivity((activity) => kinds.push(activity.kind));
    fleet.submit(deviceId, { action: "drive", params: { linear: 0, angular: 0 } }, alice);
    expect(kinds).not.toContain("movement");
    fleet.submit(deviceId, { action: "drive", params: { linear: 0.2, angular: 0 } }, alice);
    expect(kinds).toContain("movement");
  });

  it("closes_the_older_connection_when_a_device_reconnects", async () => {
    const { fleet, connection, deviceId } = await setup(60_000);
    fleet.attach(deviceId, { sendCommand: () => true, setController: vi.fn(), close: vi.fn() });
    expect(connection.close).toHaveBeenCalledWith(4409);
  });

  it("marks_a_device_offline_after_it_disconnects", async () => {
    const { fleet, connection, deviceId } = await setup(60_000);
    fleet.detach(deviceId, connection);
    expect(fleet.getDevice(deviceId)?.status).toBe("offline");
    expect(() => fleet.submit(deviceId, { action: "speak", params: { text: "x" } }, alice)).toThrow(/offline/);
  });

  it("announces_who_takes_control_before_sending_the_first_command", async () => {
    const { fleet, connection, deviceId } = await setup(60_000);
    fleet.submit(deviceId, { action: "speak", params: { text: "one" } }, alice);
    fleet.submit(deviceId, { action: "speak", params: { text: "two" } }, alice);
    expect(connection.setController).toHaveBeenCalledTimes(1);
    expect(connection.setController).toHaveBeenCalledWith({ active: true, userName: "Alice", role: "operator" });
    expect(vi.mocked(connection.setController).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(connection.sendCommand).mock.invocationCallOrder[0]!);
  });

  it("releases_control_after_a_quiet_period_but_not_while_an_order_runs", async () => {
    vi.useFakeTimers();
    const { fleet, connection, deviceId } = await setup(60_000, 1000);
    const record = fleet.submit(deviceId, { action: "speak", params: { text: "hi" } }, alice);
    await vi.advanceTimersByTimeAsync(1500);
    expect(connection.setController).toHaveBeenCalledTimes(1);
    fleet.onCommandResult(deviceId, { ref: record.id, status: "succeeded" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(connection.setController).toHaveBeenLastCalledWith({ active: false, userName: "Alice", role: "operator" });
    vi.useRealTimers();
  });

  it("tells_a_reconnecting_device_who_is_still_in_control", async () => {
    const { fleet, deviceId } = await setup(60_000);
    fleet.submit(deviceId, { action: "speak", params: { text: "hi" } }, alice);
    const reconnected: DeviceConnection = { sendCommand: () => true, close: vi.fn(), setController: vi.fn(), setVideo: vi.fn(), setScreenImage: vi.fn(), sendSpeech: vi.fn(), setClip: vi.fn(), sendFrame: vi.fn() };
    fleet.attach(deviceId, reconnected);
    expect(reconnected.setController).toHaveBeenCalledWith({ active: true, userName: "Alice", role: "operator" });
  });

  it("keeps_control_while_a_picture_is_shown_but_not_for_ever", async () => {
    vi.useFakeTimers();
    const { fleet, connection, deviceId } = await setup(60_000, 1000);
    fleet.onCapabilities(deviceId, { protocol: "buddy.v1", model: "Buddy", actions: [], screen: { maxImageBytes: 1000 } });
    fleet.showImage(deviceId, "/9j/AAAA", alice);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(connection.setController).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(connection.setController).toHaveBeenLastCalledWith({ active: false, userName: "Alice", role: "operator" });
    vi.useRealTimers();
  });

  it("flags_a_low_battery_as_degraded", async () => {
    const { fleet, deviceId } = await setup(60_000);
    fleet.onTelemetry(deviceId, { batteryPercent: 10, metrics: {} });
    expect(fleet.getDevice(deviceId)?.status).toBe("degraded");
  });
});
