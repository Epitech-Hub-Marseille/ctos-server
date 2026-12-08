import { randomBytes } from "node:crypto";

const TICKET_MS = 60_000;
const VIEW_MS = 4 * 3600_000;

export type ViewMode = "human" | "humanified";

interface Granted {
  aiId: string;
  mode: ViewMode;
  expiresAt: number;
}

/**
 * Lets a signed-in person open a visual shell in a new tab. A browser cannot send an Authorization
 * header when it opens a page, so the console asks for a ticket that is good once for a minute. The
 * page it opens carries a view token, which only reads what the mode allows and ends after hours.
 */
export class AiViews {
  private readonly tickets = new Map<string, Granted>();
  private readonly tokens = new Map<string, Granted>();

  constructor(private readonly now: () => number = Date.now) {}

  issueTicket(aiId: string, mode: ViewMode): string {
    const ticket = randomBytes(24).toString("hex");
    this.tickets.set(ticket, { aiId, mode, expiresAt: this.now() + TICKET_MS });
    return ticket;
  }

  /** Exchanges a ticket for a view token, once. Null for an unknown, used or old ticket, or one for another AI or mode. */
  redeem(ticket: string, aiId: string, mode: ViewMode): string | null {
    const granted = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    if (!granted || granted.expiresAt < this.now() || granted.aiId !== aiId || granted.mode !== mode) return null;
    const token = `view_${randomBytes(24).toString("hex")}`;
    this.tokens.set(token, { aiId, mode, expiresAt: this.now() + VIEW_MS });
    return token;
  }

  /** The mode a token opens for this AI, or null. */
  modeOf(token: string, aiId: string): ViewMode | null {
    const granted = this.tokens.get(token);
    if (!granted || granted.expiresAt < this.now() || granted.aiId !== aiId) return null;
    return granted.mode;
  }
}
