import { generateIdentity } from "@ctos/contract/link";
import { describe, expect, it, vi } from "vitest";
import { MemoryDatabase } from "../db/database.js";
import { FleetService, type DeviceConnection } from "./fleet.js";
import { DeviceRegistry } from "./registry.js";

const person = { username: "alice", displayName: "Alice", role: "operator" as const };
const agent = { username: "api-key:monika", displayName: "API key monika", role: "operator" as const, apiKeyId: "key-1" };

async function setup() {
  const registry = await DeviceRegistry.load(new MemoryDatabase());
  const request = await registry.requestEnrollment(generateIdentity().publicKey, "Buddy");
  await registry.approve(request.deviceId);
  const fleet = new FleetService(registry, 60_000);
  const connection: DeviceConnection = {
    sendCommand: vi.fn(() => true), close: vi.fn(), setController: vi.fn(), setVideo: vi.fn(), setScreenImage: vi.fn(() => true),
    sendSpeech: vi.fn(() => true), setClip: vi.fn(() => true), sendFrame: vi.fn(() => true),
  };
  fleet.attach(request.deviceId, connection);
  fleet.onCapabilities(request.deviceId, {
    protocol: "buddy.v1", model: "Buddy", video: { codec: "jpeg", maxFps: 10 },
    actions: [{ name: "speak", label: "Speak", description: "", mode: "order", params: [{ name: "text", type: "string", required: true, description: "" }] }],
  } as never);
  const activities: unknown[] = [];
  fleet.onActivity((activity) => activities.push(activity));
  return { fleet, connection, deviceId: request.deviceId, activities };
}

describe("control by an agent", () => {
  it("tells_the_device_the_controller_is_an_agent", async () => {
    const { fleet, connection, deviceId } = await setup();
    fleet.takeControl(deviceId, agent);
    expect(connection.setController).toHaveBeenLastCalledWith(expect.objectContaining({ active: true, isAgent: true }));
    expect(fleet.getDevice(deviceId)?.controller).toMatchObject({ isAgent: true });
  });

  it("does_not_mark_a_signed_in_person_as_an_agent", async () => {
    const { fleet, connection, deviceId } = await setup();
    fleet.takeControl(deviceId, person);
    expect(connection.setController).toHaveBeenLastCalledWith(expect.not.objectContaining({ isAgent: true }));
  });

  it("sends_a_housekeeping_command_without_taking_control", async () => {
    const { fleet, connection, deviceId, activities } = await setup();
    fleet.submit(deviceId, { action: "speak", params: { text: "hi" } }, person, undefined, false);
    expect(connection.sendCommand).toHaveBeenCalledTimes(1);
    expect(connection.setController).not.toHaveBeenCalled();
    expect(fleet.getDevice(deviceId)?.controller).toBeUndefined();
    expect(activities).toEqual([]);
  });
});

describe("the camera opened by an agent", () => {
  it("is_reported_each_time_even_when_a_person_already_watches", async () => {
    const { fleet, deviceId, activities } = await setup();
    fleet.watchVideo(deviceId, "console-1", "alice", "Alice");
    fleet.watchVideo(deviceId, "ai:monika", "monika", "AI monika", true);
    expect(activities).toEqual([
      { kind: "observation", deviceId, actor: "Alice" },
      { kind: "observation", deviceId, actor: "AI monika", isAgent: true },
    ]);
  });

  it("is_not_reported_again_when_the_same_agent_asks_again", async () => {
    const { fleet, deviceId, activities } = await setup();
    fleet.watchVideo(deviceId, "ai:monika", "monika", "AI monika", true);
    fleet.watchVideo(deviceId, "ai:monika", "monika", "AI monika", true);
    expect(activities).toHaveLength(1);
  });
});
