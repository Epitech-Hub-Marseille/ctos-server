import { randomBytes } from "node:crypto";
import type { LoginResponse } from "@ctos/contract";

const TICKET_TTL_MS = 60_000;

/**
 * One-time tickets for the Entra redirect. The browser URL carries the ticket, never the session token,
 * and the ticket works once, for one minute.
 */
export class TicketStore {
  private readonly tickets = new Map<string, { login: LoginResponse; expiresAt: number }>();

  create(login: LoginResponse, now = Date.now()): string {
    this.sweep(now);
    const ticket = randomBytes(32).toString("base64url");
    this.tickets.set(ticket, { login, expiresAt: now + TICKET_TTL_MS });
    return ticket;
  }

  redeem(ticket: string, now = Date.now()): LoginResponse | null {
    const entry = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    if (!entry || entry.expiresAt < now) return null;
    return entry.login;
  }

  private sweep(now: number): void {
    for (const [ticket, entry] of this.tickets) if (entry.expiresAt < now) this.tickets.delete(ticket);
  }
}
