// Integration tests: start the real API (on a throwaway PGlite database) and talk to it
// with fetch and real WebSocket clients. Run: npm test
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import type { AuthResponse, CreateRoomResponse, MindGameRecord as GameRecord, PlayerView, ServerMessage, TicketResponse } from "@peterho0101/arcade-core";

const PORT = 4125;
const BASE = `http://localhost:${PORT}`;
const GRACE_MS = 600;
const dataDir = mkdtempSync(join(tmpdir(), "arcade-api-mind-"));

// ---------- helpers ----------

let server: ChildProcess | null = null;

async function startServer(): Promise<void> {
  server = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(import.meta.dirname, "..", "src", "index.ts")], {
    env: { ...process.env, PORT: String(PORT), TICKET_SECRET: "test-secret-test-secret-test-secret-1234", PGLITE_DIR: dataDir, DATABASE_URL: "", RECONNECT_GRACE_MS: String(GRACE_MS), ALLOWED_ORIGINS: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${BASE}/health`)).ok) return;
    } catch {
      /* not up yet */
    }
    await sleep(100);
  }
  throw new Error("API did not start");
}

async function stopServer(): Promise<void> {
  if (!server) return;
  const s = server;
  server = null;
  await new Promise<void>((resolve) => {
    s.once("exit", () => resolve());
    s.kill();
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function api<T>(path: string, init: { method?: string; token?: string; body?: unknown } = {}): Promise<{ status: number; body: T }> {
  const res = await fetch(BASE + path, {
    method: init.method ?? "GET",
    headers: { "Content-Type": "application/json", ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
}

async function signup(username: string): Promise<AuthResponse> {
  const res = await api<AuthResponse>("/api/auth/signup", { method: "POST", body: { email: `${username}@example.com`, password: "password123", name: username } });
  assert.equal(res.status, 201, `signup ${username}`);
  return res.body;
}

/** A WebSocket client that keeps every message so tests can wait for one. */
class Client {
  readonly ws: WebSocket;
  readonly messages: ServerMessage[] = [];
  last: PlayerView | null = null; // most recent state, even if already consumed
  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (d) => {
      const msg = JSON.parse(d.toString()) as ServerMessage;
      if (msg.type === "state") this.last = msg.payload;
      this.messages.push(msg);
    });
  }
  static async open(): Promise<Client> {
    const ws = new WebSocket(`ws://localhost:${PORT}/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    return new Client(ws);
  }
  /** Fetch a ticket with the session token, authenticate, optionally join a room. */
  static async as(token: string, roomId?: string): Promise<Client> {
    const t = await api<TicketResponse>("/api/tickets", { method: "POST", token });
    const c = await Client.open();
    c.send({ type: "auth", payload: { ticket: t.body.ticket } });
    await c.next("authed");
    if (roomId) {
      c.send({ type: "join", payload: { roomId } });
      await c.next("joined");
    }
    return c;
  }
  send(msg: unknown): void {
    this.ws.send(JSON.stringify(msg));
  }
  async next<K extends ServerMessage["type"]>(type: K, where: (m: Extract<ServerMessage, { type: K }>) => boolean = () => true): Promise<Extract<ServerMessage, { type: K }>> {
    for (let i = 0; i < 100; i++) {
      const index = this.messages.findIndex((m) => m.type === type && where(m as Extract<ServerMessage, { type: K }>));
      if (index >= 0) return this.messages.splice(0, index + 1)[index] as Extract<ServerMessage, { type: K }>;
      await sleep(20);
    }
    throw new Error(`timed out waiting for "${type}"`);
  }
  async state(where: (v: PlayerView) => boolean = () => true): Promise<PlayerView> {
    return (await this.next("state", (m) => where(m.payload))).payload;
  }
  close(): Promise<void> {
    return new Promise((resolve) => {
      this.ws.once("close", () => resolve());
      this.ws.close();
    });
  }
}

const tests: Array<[string, () => Promise<void>]> = [];
const test = (name: string, fn: () => Promise<void>) => tests.push([name, fn]);

// ---------- tests ----------

let A: AuthResponse, B: AuthResponse, C: AuthResponse, D: AuthResponse;

test("setup: four accounts", async () => {
  [A, B, C, D] = [await signup("alice"), await signup("bob"), await signup("carol"), await signup("dave")];
});

test("login: right password works, wrong password is 401, routes need a session", async () => {
  assert.equal((await api<AuthResponse>("/api/auth/login", { method: "POST", body: { email: "alice@example.com", password: "password123" } })).status, 200);
  assert.equal((await api("/api/auth/login", { method: "POST", body: { email: "alice@example.com", password: "nope-nope" } })).status, 401);
  assert.equal((await api("/api/auth/me")).status, 401);
  assert.equal((await api<{ name: string }>("/api/auth/me", { token: A.token })).body.name, "alice");
});

test("tickets: first message must be a valid ticket, and a ticket works only once", async () => {
  const early = await Client.open();
  early.send({ type: "join", payload: { roomId: "abc123" } });
  assert.equal((await early.next("error")).payload.code, 401);
  await early.close();

  const t = (await api<TicketResponse>("/api/tickets", { method: "POST", token: A.token })).body;
  assert.ok(t.expiresInSeconds <= 30);
  const first = await Client.open();
  first.send({ type: "auth", payload: { ticket: t.ticket } });
  assert.equal((await first.next("authed")).payload.name, "alice");
  await first.close();

  const replay = await Client.open();
  replay.send({ type: "auth", payload: { ticket: t.ticket } });
  assert.equal((await replay.next("error")).payload.code, 401);

  const forged = await Client.open();
  forged.send({ type: "auth", payload: { ticket: t.ticket.replace(/.$/, (ch) => (ch === "A" ? "B" : "A")) } });
  assert.equal((await forged.next("error")).payload.code, 401);
});

test("garbage over the socket gets a 400, unknown room gets a 404", async () => {
  const c = await Client.as(A.token);
  c.ws.send("{not json");
  assert.equal((await c.next("error")).payload.code, 400);
  c.send({ type: "join", payload: { roomId: "zzzzzz" } });
  assert.equal((await c.next("error")).payload.code, 404);
  assert.equal((await api("/api/mind/rooms/zzzzzz", { token: A.token })).status, 404);
  await c.close();
});

let roomId = "";
let a: Client, b: Client, c: Client;

test("rooms: three players join, start, and each sees only their own cards", async () => {
  roomId = (await api<CreateRoomResponse>("/api/mind/rooms", { method: "POST", token: A.token })).body.roomId;
  a = await Client.as(A.token, roomId);
  b = await Client.as(B.token, roomId);
  c = await Client.as(C.token, roomId);
  a.send({ type: "start", payload: {} });
  const view = await a.state((v) => v.phase === "playing");
  assert.equal(view.myHand.length, 1);
  assert.equal(view.players.length, 3);
  assert.ok(view.players.every((p) => p.cardCount === 1 && p.connected));
  // others are described by a count only: no field could carry their card values
  assert.ok(view.players.every((p) => Object.keys(p).sort().join() === "cardCount,connected,id,name"));
});

test("409: a newcomer can't join a started game (REST and socket)", async () => {
  assert.equal((await api("/api/mind/rooms/" + roomId, { token: D.token })).status, 409);
  const d = await Client.as(D.token);
  d.send({ type: "join", payload: { roomId } });
  const err = await d.next("error");
  assert.equal(err.payload.code, 409);
  assert.equal(err.payload.message, "Game already started");
  await d.close();
  assert.equal((await api("/api/mind/rooms/" + roomId, { token: A.token })).status, 200); // members still can
});

test("reconnection: A drops, everyone sees it, A comes back to the same hand", async () => {
  const before = a.last?.myHand ?? [];
  assert.equal(before.length, 1);
  await a.close();
  await b.state((v) => v.players.some((p) => p.name === "alice" && !p.connected));
  a = await Client.as(A.token, roomId);
  const view = await a.state();
  assert.deepEqual(view.myHand, before);
  await b.state((v) => v.players.every((p) => p.connected));
});

test("no deadlock: after the grace window the seat is gone and rejoining is a 409", async () => {
  await c.close();
  await b.state((v) => v.players.length === 2); // carol removed after GRACE_MS
  const again = await Client.as(C.token);
  again.send({ type: "join", payload: { roomId } });
  assert.equal((await again.next("error")).payload.code, 409);
  await again.close();
});

test("completed games are saved and survive an API restart", async () => {
  // Drop below the minimum: bob leaves for good -> game lost -> saved
  await b.close();
  await a.state((v) => v.phase === "lost");
  await sleep(200);
  const mine = (await api<GameRecord[]>("/api/mind/games?mine=true", { token: A.token })).body;
  assert.equal(mine.length, 1);
  assert.equal(mine[0]?.result, "lost");
  assert.deepEqual(mine[0]?.players, ["alice", "bob", "carol"]);
  await a.close();

  await stopServer();
  await startServer();
  const after = (await api<GameRecord[]>("/api/mind/games", { token: A.token })).body;
  assert.equal(after.length, 1, "game still there after restart");
  assert.equal((await api("/api/auth/me", { token: A.token })).status, 200, "sessions survive too");
});

test("race: two plays sent at the same moment are applied one after the other", async () => {
  const room = (await api<CreateRoomResponse>("/api/mind/rooms", { method: "POST", token: A.token })).body.roomId;
  const p1 = await Client.as(A.token, room);
  const p2 = await Client.as(B.token, room);
  p1.send({ type: "start", payload: {} });
  await p1.state((v) => v.phase === "playing");
  await p2.state((v) => v.phase === "playing");
  p1.send({ type: "play", payload: {} });
  p2.send({ type: "play", payload: {} });
  const end = await p1.state((v) => v.pile.length + v.discarded.length === 2);
  assert.ok(end.lives === 2 || end.lives === 1, "one life lost at most, never a half-applied state");
  assert.equal(end.phase, end.lives > 0 ? "levelComplete" : "lost");
  await p1.close();
  await p2.close();
});

// ---------- run ----------

try {
  await startServer();
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`  ✔ ${name}`);
    } catch (err) {
      failed++;
      console.log(`  ✘ ${name}\n    ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  console.log(failed ? `\n${failed} test(s) failed` : `\nAll ${tests.length} API tests passed ✔`);
  process.exitCode = failed ? 1 : 0;
} finally {
  await stopServer();
  rmSync(dataDir, { recursive: true, force: true });
}
