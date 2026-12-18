// hoangho-arcade-api: the Hono HTTP API and the WebSocket server, on one port.
// REST for accounts and Battleship; WebSocket (/ws) for The Mind.
import type { Server } from "node:http";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { openDb } from "./db.ts";
import { createApp } from "./http.ts";
import { RoomService } from "./rooms.ts";
import { Tickets } from "./tickets.ts";

const PORT = Number(process.env.PORT ?? 4000);
const TICKET_SECRET = process.env.TICKET_SECRET;
const RECONNECT_GRACE_MS = Number(process.env.RECONNECT_GRACE_MS ?? 30_000); // how long a dropped player keeps their seat
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);

if (!TICKET_SECRET || TICKET_SECRET.length < 32) {
  console.error("Set TICKET_SECRET (at least 32 characters) in the environment or in .env");
  process.exit(1);
}

const db = await openDb(process.env.DATABASE_URL, process.env.PGLITE_DIR ?? join(import.meta.dirname, "..", ".data"));
const tickets = new Tickets(TICKET_SECRET);
const rooms = new RoomService({ db, tickets, reconnectGraceMs: RECONNECT_GRACE_MS, allowedOrigins: ALLOWED_ORIGINS });
const app = createApp(db, tickets, rooms);

const server = serve({ fetch: app.fetch, port: PORT }, (info) => {
  console.log(`arcade-api listening on http://localhost:${info.port} (WebSocket at /ws, ${process.env.DATABASE_URL ? "Postgres" : "PGlite"})`);
});
rooms.attach(server as Server);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    server.close();
    void db.close().finally(() => process.exit(0));
  });
}
