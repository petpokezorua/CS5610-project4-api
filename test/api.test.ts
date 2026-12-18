// Integration tests: start the real API on a throwaway PGlite database and call it with fetch.
// Run: npm test
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthResponse, GameList, GameView } from "@peterho0101/arcade-core";

const PORT = 4124;
const BASE = `http://localhost:${PORT}`;
const dataDir = mkdtempSync(join(tmpdir(), "arcade-api-p3-"));
let server: ChildProcess | null = null;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function startServer(): Promise<void> {
  server = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(import.meta.dirname, "..", "src", "index.ts")], {
    env: { ...process.env, PORT: String(PORT), PGLITE_DIR: dataDir, DATABASE_URL: "", TICKET_SECRET: "test-secret-test-secret-test-secret-1234" },
    stdio: ["ignore", "ignore", "inherit"],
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
  const s = server;
  server = null;
  if (!s) return;
  await new Promise<void>((resolve) => {
    s.once("exit", () => resolve());
    s.kill();
  });
}

async function call<T>(method: string, path: string, opts: { token?: string; body?: unknown; raw?: string } = {}): Promise<{ status: number; body: T }> {
  const res = await fetch(BASE + path, {
    method,
    headers: { "Content-Type": "application/json", ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}) },
    body: opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
}

const tests: Array<[string, () => Promise<void>]> = [];
const test = (name: string, fn: () => Promise<void>) => tests.push([name, fn]);

let A: AuthResponse, B: AuthResponse, C: AuthResponse;
let gameId = "";

test("signup: 201, email unique (any case), bad input is 400, no password in the response", async () => {
  const a = await call<AuthResponse>("POST", "/api/auth/signup", { body: { email: "alice@example.com", password: "password123", name: "Alice" } });
  assert.equal(a.status, 201);
  assert.deepEqual(Object.keys(a.body.user).sort(), ["email", "id", "name"]);
  A = a.body;
  B = (await call<AuthResponse>("POST", "/api/auth/signup", { body: { email: "bob@example.com", password: "password123" } })).body;
  C = (await call<AuthResponse>("POST", "/api/auth/signup", { body: { email: "carol@example.com", password: "password123" } })).body;
  assert.equal(B.user.name, "bob", "name defaults to the email's first part");
  assert.equal((await call("POST", "/api/auth/signup", { body: { email: "ALICE@example.com", password: "password123" } })).status, 409);
  assert.equal((await call("POST", "/api/auth/signup", { body: { email: "not-an-email", password: "password123" } })).status, 400);
  assert.equal((await call("POST", "/api/auth/signup", { body: { email: "dan@example.com", password: "short" } })).status, 400);
  assert.equal((await call("POST", "/api/auth/signup", { raw: "{nope" })).status, 400);
});

test("login / me / logout: sessions work and logging out invalidates the token", async () => {
  assert.equal((await call("POST", "/api/auth/login", { body: { email: "alice@example.com", password: "wrong-password" } })).status, 401);
  const login = await call<AuthResponse>("POST", "/api/auth/login", { body: { email: "Alice@Example.com", password: "password123" } });
  assert.equal(login.status, 200);
  const t = login.body.token;
  assert.equal((await call("GET", "/api/auth/me")).status, 401);
  assert.equal((await call<{ email: string }>("GET", "/api/auth/me", { token: t })).body.email, "alice@example.com");
  assert.equal((await call("POST", "/api/auth/logout", { token: t })).status, 200);
  assert.equal((await call("GET", "/api/auth/me", { token: t })).status, 401, "token is dead after logout");
  assert.equal((await call("GET", "/api/auth/me", { token: A.token })).status, 200, "other sessions unaffected");
});

test("create + list: fleets placed by the server; waiting games are listed for others", async () => {
  assert.equal((await call("GET", "/api/games")).status, 401);
  const created = await call<GameView>("POST", "/api/games", { token: A.token });
  assert.equal(created.status, 201);
  assert.equal(created.body.status, "waiting");
  assert.equal(created.body.myBoard?.ships.length, 5);
  assert.equal(created.body.enemyBoard, null);
  gameId = created.body.id;

  const bList = (await call<GameList>("GET", "/api/games", { token: B.token })).body;
  assert.ok(bList.waiting.some((g) => g.id === gameId));
  const aList = (await call<GameList>("GET", "/api/games", { token: A.token })).body;
  assert.ok(aList.mine.some((g) => g.id === gameId) && !aList.waiting.some((g) => g.id === gameId));
  assert.equal((await call("GET", `/api/games/${gameId}`)).status, 401, "logged out: unfinished game is 401");
});

test("join: creator can't join (409), second player joins (201), a third gets 409", async () => {
  assert.equal((await call("POST", `/api/games/${gameId}/players`, { token: A.token })).status, 409);
  const joined = await call<GameView>("POST", `/api/games/${gameId}/players`, { token: B.token });
  assert.equal(joined.status, 201);
  assert.equal(joined.body.status, "active");
  assert.equal(joined.body.turn, A.user.id, "creator fires first");
  assert.equal((await call("POST", `/api/games/${gameId}/players`, { token: C.token })).status, 409);
  assert.equal((await call("POST", `/api/games/zzzzzzzzzzzz/players`, { token: C.token })).status, 404);
});

test("data hygiene: a player's response never contains the opponent's afloat ships", async () => {
  const view = (await call<GameView>("GET", `/api/games/${gameId}`, { token: B.token })).body;
  assert.equal(view.myBoard?.ships.length, 5);
  assert.ok(view.enemyBoard && !("ships" in view.enemyBoard), "enemy board has shots and sunk ships only");
  assert.deepEqual(view.enemyBoard?.sunk, []);
  assert.equal(view.revealed, null);
  assert.equal((await call("GET", `/api/games/${gameId}`, { token: C.token })).status, 403, "outsiders can't watch an active game");
});

test("shots: validation, turns, permissions and repeats", async () => {
  assert.equal((await call("POST", `/api/games/${gameId}/shots`, { token: A.token, body: { x: 10, y: 0 } })).status, 400);
  assert.equal((await call("POST", `/api/games/${gameId}/shots`, { token: A.token, body: { x: "1", y: 0 } })).status, 400);
  assert.equal((await call("POST", `/api/games/${gameId}/shots`, { body: { x: 0, y: 0 } })).status, 401);
  assert.equal((await call("POST", `/api/games/${gameId}/shots`, { token: C.token, body: { x: 0, y: 0 } })).status, 403);
  assert.equal((await call("POST", `/api/games/${gameId}/shots`, { token: B.token, body: { x: 0, y: 0 } })).status, 409, "not B's turn");

  const first = await call<GameView>("POST", `/api/games/${gameId}/shots`, { token: A.token, body: { x: 0, y: 0 } });
  assert.equal(first.status, 201);
  assert.equal(first.body.enemyBoard?.shots.length, 1);
  assert.equal(first.body.turn, B.user.id, "turn passes to B");
  assert.equal((await call("POST", `/api/games/${gameId}/shots`, { token: B.token, body: { x: 0, y: 0 } })).status, 201);
  assert.equal((await call("POST", `/api/games/${gameId}/shots`, { token: A.token, body: { x: 0, y: 0 } })).status, 409, "repeat shot");
});

test("race: two shots sent at once by the player on turn are applied one at a time", async () => {
  const [r1, r2] = await Promise.all([
    call("POST", `/api/games/${gameId}/shots`, { token: A.token, body: { x: 1, y: 0 } }),
    call("POST", `/api/games/${gameId}/shots`, { token: A.token, body: { x: 2, y: 0 } }),
  ]);
  assert.deepEqual([r1.status, r2.status].sort(), [201, 409], "exactly one shot counts; the other is 'not your turn'");
});

test("finish: play until a fleet is sunk; winner set, game frozen, visible to logged-out visitors", async () => {
  let view = (await call<GameView>("GET", `/api/games/${gameId}`, { token: A.token })).body;
  const players = { [A.user.id]: A.token, [B.user.id]: B.token };
  for (let guard = 0; view.status === "active" && guard < 400; guard++) {
    const token = players[view.turn!]!;
    const mine = (await call<GameView>("GET", `/api/games/${gameId}`, { token })).body;
    const fired = new Set(mine.enemyBoard!.shots.map((s) => `${s.x},${s.y}`));
    let target = { x: 0, y: 0 };
    for (let i = 0; i < 100; i++) if (!fired.has(`${i % 10},${Math.floor(i / 10)}`)) { target = { x: i % 10, y: Math.floor(i / 10) }; break; }
    const res = await call<GameView>("POST", `/api/games/${gameId}/shots`, { token, body: target });
    assert.equal(res.status, 201);
    view = res.body;
  }
  assert.equal(view.status, "finished");
  assert.ok(view.winner === A.user.id || view.winner === B.user.id);
  assert.equal(view.turn, null);
  assert.ok(view.enemyBoard!.sunk.length === 5 || view.myBoard!.shots.filter((s) => s.hit).length === 17);

  const loser = view.winner === A.user.id ? B.token : A.token;
  assert.equal((await call("POST", `/api/games/${gameId}/shots`, { token: loser, body: { x: 9, y: 9 } })).status, 409, "no moves after the end");
  const publicView = await call<GameView>("GET", `/api/games/${gameId}`);
  assert.equal(publicView.status, 200, "logged out can see a finished game");
  assert.equal(publicView.body.revealed?.boards.length, 2);
  assert.equal(publicView.body.myBoard, null);
});

test("errors: 404 for unknown games and routes, 400 for a malformed id; data survives a restart", async () => {
  assert.equal((await call("GET", "/api/games/doesnotexist1", { token: A.token })).status, 404);
  assert.equal((await call("GET", "/api/games/BAD!", { token: A.token })).status, 400);
  assert.equal((await call<{ error: string }>("GET", "/api/nothing-here")).status, 404);
  await stopServer();
  await startServer();
  assert.equal((await call<GameView>("GET", `/api/games/${gameId}`)).body.status, "finished");
  assert.equal((await call("GET", "/api/auth/me", { token: A.token })).status, 200);
});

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
