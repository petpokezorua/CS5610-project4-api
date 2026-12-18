// Socket tickets: a signed value that expires within seconds and can be used once.
// The SvelteKit server asks for one with the user's session (POST /api/tickets) and hands it to
// the browser, which sends it as its first WebSocket message. Format: base64url(payload).HMAC-SHA256
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { User } from "@peterho0101/arcade-core";

export const TICKET_SECONDS = 15;

/** Who a socket belongs to, as carried by the ticket */
export interface TicketUser {
  id: string;
  name: string;
}

interface TicketPayload {
  uid: string;
  name: string;
  exp: number; // unix ms
  nonce: string;
}

export class Tickets {
  private readonly secret: string;
  private readonly used = new Map<string, number>(); // nonce -> expiry, so a ticket works once

  constructor(secret: string) {
    this.secret = secret;
  }

  private sign(body: string): string {
    return createHmac("sha256", this.secret).update(body).digest("base64url");
  }

  issue(user: User, now = Date.now()): string {
    const payload: TicketPayload = { uid: user.id, name: user.name, exp: now + TICKET_SECONDS * 1000, nonce: randomBytes(12).toString("base64url") };
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    return `${body}.${this.sign(body)}`;
  }

  /** The user, if the signature is valid, the ticket hasn't expired and it hasn't been used before. */
  redeem(ticket: string, now = Date.now()): TicketUser | null {
    const [body, signature] = ticket.split(".");
    if (!body || !signature) return null;
    const expected = Buffer.from(this.sign(body));
    const actual = Buffer.from(signature);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;

    let payload: unknown;
    try {
      payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    } catch {
      return null;
    }
    const p = payload as Partial<TicketPayload>;
    if (typeof p.uid !== "string" || typeof p.name !== "string" || typeof p.exp !== "number" || typeof p.nonce !== "string") return null;
    if (p.exp < now || this.used.has(p.nonce)) return null;

    this.used.set(p.nonce, p.exp);
    for (const [nonce, exp] of this.used) if (exp < now) this.used.delete(nonce); // forget expired ones
    return { id: p.uid, name: p.name };
  }
}
