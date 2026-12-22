import type { AssistantMessage, SessionUser } from "@ctos/contract";
import { HttpError } from "../auth/errors.js";

const MAX_MESSAGES_PER_AI = 200;
/** How long an order stays good: after that the person is asked to say it again (decision 0024). */
export const ORDER_LIFETIME_MS = 10 * 60_000;

interface Stored {
  message: AssistantMessage;
  /** The signed-in person as the session said it, kept to check what they may order. Never sent to the AI. */
  sender?: SessionUser;
}

/**
 * Text between signed-in people and an AI (decision 0024). Kept in memory only: it is a live
 * conversation, and what people write to an assistant is not a record the server needs to keep.
 */
export class MessageService {
  private readonly threads = new Map<string, Stored[]>();
  private readonly waiting = new Map<string, Set<() => void>>();
  private seq: number;

  constructor(private readonly now: () => number = Date.now) {
    // Counting from the clock keeps numbers rising over a restart, so an assistant that reads "after the last one" misses nothing.
    this.seq = now();
  }

  fromPerson(aiId: string, sender: SessionUser, text: string): AssistantMessage {
    const message = this.add(aiId, { direction: "to_assistant", username: sender.username, displayName: sender.displayName, role: sender.role, text }, sender);
    for (const wake of [...(this.waiting.get(aiId) ?? [])]) wake();
    return message;
  }

  /** A robot asks for the AI (the wake-up button). It is not a person: no sender is kept, so it cannot give orders. */
  fromDevice(aiId: string, deviceId: string, deviceName: string, text: string): AssistantMessage {
    const message = this.add(aiId, { direction: "to_assistant", username: `device:${deviceId}`, displayName: deviceName, role: "viewer", text });
    for (const wake of [...(this.waiting.get(aiId) ?? [])]) wake();
    return message;
  }

  /** An AI only answers people who wrote to it, so it cannot start writing to the whole campus. */
  fromAssistant(aiId: string, username: string, text: string): AssistantMessage {
    const written = this.thread(aiId).find((entry) => entry.sender?.username === username);
    if (!written) throw new HttpError(404, "not_found", `"${username}" has not written to you`);
    const { displayName, role } = written.message;
    return this.add(aiId, { direction: "from_assistant", username, displayName, role, text });
  }

  /** What one person and the AI wrote to each other. */
  threadOf(aiId: string, username: string, after = 0): AssistantMessage[] {
    return this.thread(aiId).map((entry) => entry.message).filter((message) => message.username === username && message.seq > after);
  }

  /** What people wrote after `after`. Waits up to `waitMs` when there is nothing yet. */
  async incoming(aiId: string, after: number, waitMs: number): Promise<AssistantMessage[]> {
    const read = () => this.thread(aiId).map((entry) => entry.message).filter((message) => message.direction === "to_assistant" && message.seq > after);
    const found = read();
    if (found.length > 0 || waitMs === 0) return found;
    await new Promise<void>((resolve) => {
      const listeners = this.waiting.get(aiId) ?? new Set();
      this.waiting.set(aiId, listeners);
      const wake = () => {
        clearTimeout(timer);
        listeners.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, waitMs);
      listeners.add(wake);
    });
    return read();
  }

  /** Who gave the order a message holds. Throws when it is not a recent message to this AI. */
  senderOf(aiId: string, seq: number): SessionUser {
    const entry = this.thread(aiId).find((candidate) => candidate.message.seq === seq);
    if (!entry?.sender) throw new HttpError(404, "not_found", `No message ${seq} was written to you`);
    if (this.now() - Date.parse(entry.message.at) > ORDER_LIFETIME_MS) {
      throw new HttpError(403, "forbidden", "This order is too old, ask the person to say it again");
    }
    return entry.sender;
  }

  forget(aiId: string): void {
    this.threads.delete(aiId);
  }

  private thread(aiId: string): Stored[] {
    return this.threads.get(aiId) ?? [];
  }

  private add(aiId: string, content: Omit<AssistantMessage, "seq" | "at">, sender?: SessionUser): AssistantMessage {
    const message: AssistantMessage = { ...content, seq: ++this.seq, at: new Date(this.now()).toISOString() };
    this.threads.set(aiId, [...this.thread(aiId), { message, sender }].slice(-MAX_MESSAGES_PER_AI));
    return message;
  }
}
