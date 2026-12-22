import { describe, expect, it } from "vitest";
import { AI_REQUEST_INTERVAL_MS, AiRequests } from "./aiRequests.js";
import { MessageService } from "./messageService.js";

function setup(aiIds: string[]) {
  let now = Date.parse("2026-01-01T00:00:00Z");
  const messages = new MessageService(() => now);
  const requests = new AiRequests(messages, () => aiIds, (id) => (id === "buddy-1" ? "Buddy Lobby" : undefined), () => now);
  return { messages, requests, advance: (ms: number) => void (now += ms) };
}

describe("the wake-up button of a robot", () => {
  it("writes_the_request_to_every_assistant_as_a_message_from_the_robot", () => {
    const { messages, requests } = setup(["ai-1", "ai-2"]);
    expect(requests.request("buddy-1", "someone waves")).toEqual({ status: "sent", listeners: 2 });
    for (const aiId of ["ai-1", "ai-2"]) {
      const [message] = messages.threadOf(aiId, "device:buddy-1");
      expect(message).toMatchObject({ direction: "to_assistant", displayName: "Buddy Lobby", role: "viewer" });
      expect(message?.text).toContain("someone waves");
    }
  });

  it("wakes_an_assistant_that_is_waiting_for_messages", async () => {
    const { messages, requests } = setup(["ai-1"]);
    const next = messages.incoming("ai-1", 0, 5000);
    requests.request("buddy-1");
    expect((await next)[0]).toMatchObject({ username: "device:buddy-1" });
  });

  it("gives_a_robot_no_way_to_give_orders_or_to_be_answered_in_writing", () => {
    const { messages, requests } = setup(["ai-1"]);
    const { seq } = messages.threadOf("ai-1", "device:buddy-1").concat(
      (requests.request("buddy-1"), messages.threadOf("ai-1", "device:buddy-1")))[0]!;
    expect(() => messages.senderOf("ai-1", seq)).toThrow(/No message/);
    expect(() => messages.fromAssistant("ai-1", "device:buddy-1", "hello")).toThrow(/has not written/);
  });

  it("says_so_when_no_assistant_can_receive_it", () => {
    expect(setup([]).requests.request("buddy-1")).toEqual({ status: "none" });
  });

  it("asks_a_robot_to_wait_before_the_next_request", () => {
    const { requests, advance } = setup(["ai-1"]);
    requests.request("buddy-1");
    advance(10_000);
    expect(requests.request("buddy-1")).toEqual({ status: "wait", waitSeconds: 20 });
    expect(requests.request("buddy-2")).toMatchObject({ status: "sent" });
    advance(AI_REQUEST_INTERVAL_MS);
    expect(requests.request("buddy-1")).toMatchObject({ status: "sent" });
  });
});
