import type { MessageService } from "./messageService.js";

/** A robot may ask this often. A button that is pressed again and again must not flood the AIs. */
export const AI_REQUEST_INTERVAL_MS = 30_000;

export type AiRequestOutcome = { status: "sent"; listeners: number } | { status: "none" } | { status: "wait"; waitSeconds: number };

/**
 * The wake-up button of a robot: somebody next to it asks for an AI. The request is written to every
 * AI that can receive messages, as a message from the robot. A robot is no person, so the AI cannot
 * take an order from it and cannot answer it in writing (MessageService): it comes to the robot and
 * talks to whoever is there, with its own rights.
 */
export class AiRequests {
  private readonly last = new Map<string, number>();

  constructor(
    private readonly messages: MessageService,
    private readonly assistants: () => string[],
    private readonly deviceName: (deviceId: string) => string | undefined,
    private readonly now: () => number = Date.now,
  ) {}

  request(deviceId: string, note?: string): AiRequestOutcome {
    const waited = this.now() - (this.last.get(deviceId) ?? -Infinity);
    if (waited < AI_REQUEST_INTERVAL_MS) {
      return { status: "wait", waitSeconds: Math.ceil((AI_REQUEST_INTERVAL_MS - waited) / 1000) };
    }
    const aiIds = this.assistants();
    if (aiIds.length === 0) return { status: "none" };
    this.last.set(deviceId, this.now());
    const name = this.deviceName(deviceId) ?? deviceId;
    const text = `${name} (${deviceId}) asks for an AI: somebody next to the robot wants to interact. `
      + `Open the robot, say hello on it and ask what they need.${note ? ` The robot adds: ${note}` : ""}`;
    for (const aiId of aiIds) this.messages.fromDevice(aiId, deviceId, name, text);
    return { status: "sent", listeners: aiIds.length };
  }
}
