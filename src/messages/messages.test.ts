import type { SessionUser } from "@ctos/contract";
import { describe, expect, it } from "vitest";
import { MessageService, ORDER_LIFETIME_MS } from "./messageService.js";

const alice: SessionUser = { username: "alice", displayName: "Alice", role: "viewer", provider: "local" };
const bob: SessionUser = { username: "bob", displayName: "Bob", role: "operator", provider: "local" };

describe("messages with an assistant", () => {
  it("keeps each person to their own thread", () => {
    const messages = new MessageService();
    messages.fromPerson("ai", alice, "hello");
    messages.fromPerson("ai", bob, "open the door");
    messages.fromAssistant("ai", "alice", "hi");
    expect(messages.threadOf("ai", "alice").map((message) => message.text)).toEqual(["hello", "hi"]);
  });

  it("wakes a waiting assistant when somebody writes", async () => {
    const messages = new MessageService();
    const next = messages.incoming("ai", 0, 5000);
    messages.fromPerson("ai", alice, "hello");
    expect((await next)[0]).toMatchObject({ username: "alice", text: "hello" });
  });

  it("does not let an assistant write to somebody who never wrote", () => {
    expect(() => new MessageService().fromAssistant("ai", "alice", "psst")).toThrow(/has not written/);
  });

  it("refuses an order that is too old", () => {
    let now = Date.parse("2026-01-01T00:00:00Z");
    const messages = new MessageService(() => now);
    const { seq } = messages.fromPerson("ai", bob, "open the door");
    expect(messages.senderOf("ai", seq).username).toBe("bob");
    now += ORDER_LIFETIME_MS + 1;
    expect(() => messages.senderOf("ai", seq)).toThrow(/too old/);
  });
});
