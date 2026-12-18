# hoangho-arcade-api (Project 4)

The **Hono** HTTP API **and the WebSocket server** for Hoang Ho's arcade, on one port. It owns accounts
and sessions, every Battleship game (ship positions, turns, hits, the winner), and the live state of
every room of **The Mind**. Rules come from
[`@peterho0101/arcade-core`](../arcade-core), the same package the frontend uses.

Only the SvelteKit server ([`hoangho-arcade`](../hoangho-arcade)) calls this API; browsers never do.

## Run locally

```bash
npm install
cp .env.example .env
npm start          # http://localhost:4000
npm test           # 9 Battleship + 10 real-time integration tests against a real server
npm run typecheck  # tsc --noEmit
```

With `DATABASE_URL` empty, the API uses **PGlite** (Postgres compiled to WebAssembly, stored in
`./.data`), so no database install is needed. On Render, set `DATABASE_URL` to a Postgres database.

| Variable | Meaning |
|---|---|
| `PORT` | Port to listen on (Render sets it) |
| `DATABASE_URL` | Postgres connection string; empty = PGlite |
| `DATABASE_SSL` | `true` when the URL is an external one that needs TLS |
| `TICKET_SECRET` | HMAC key for socket tickets, at least 32 characters |
| `ALLOWED_ORIGINS` | Comma-separated origins allowed to open a WebSocket (the frontend URL) |
| `RECONNECT_GRACE_MS` | How long a dropped player keeps their seat in The Mind (default 30000) |

## Auth

- Signup with **email + password**; the email is unique at the database level (`UNIQUE INDEX ON lower(email)`).
- Passwords are hashed with **bcrypt** (12 rounds) before they reach the database (`src/auth.ts`).
- Login returns a random **session token**. The SvelteKit server stores it in an httpOnly cookie and
  sends it back as `Authorization: Bearer <token>`. Only the token's SHA-256 is stored.
- Logout deletes the session row, so the token stops working immediately.
- User objects in responses are `{ id, email, name }`: never the password hash.

## Endpoints

All bodies are JSON. Errors are always `{ "error": string }`.

| Method & path | Auth | Body | Success | Errors |
|---|---|---|---|---|
| `POST /api/auth/signup` | – | `{ email, password, name? }` | `201 { token, user }` | `400` invalid, `409` email taken |
| `POST /api/auth/login` | – | `{ email, password }` | `200 { token, user }` | `400` missing fields, `401` wrong credentials |
| `POST /api/auth/logout` | ✓ | – | `200 { ok: true }` | `401` |
| `GET /api/auth/me` | ✓ | – | `200 user` | `401` |
| `GET /api/games` | ✓ | – | `200 { waiting, mine }` | `401` |
| `POST /api/games` | ✓ | – | `201 GameView` (both fleets placed randomly) | `401` |
| `GET /api/games/:id` | see below | – | `200 GameView` | `400` bad id, `401`, `403`, `404` |
| `POST /api/games/:id/players` | ✓ | – | `201 GameView` (joined as player 2) | `401`, `404`, `409` own game / already full |
| `POST /api/games/:id/shots` | ✓ | `{ x, y }` (0–9) | `201 GameView` | `400` invalid coords, `401`, `403` not a player, `404`, `409` not your turn / repeat / not active |
| `POST /api/tickets` | ✓ | – | `201 { ticket, expiresInSeconds: 15 }` | `401` |
| `POST /api/mind/rooms` | ✓ | – | `201 { roomId, url: "/games/the-mind/<id>" }` | `401` |
| `GET /api/mind/rooms/:id` | ✓ | – | `200 RoomInfo` | `401`, `404` unknown, `409` started without you |
| `GET /api/mind/games[?mine=true]` | ✓ | – | `200 MindGameRecord[]` (completed games) | `401` |
| `GET /health` | – | – | `200 { ok: true }` | – |

**Who may see `GET /api/games/:id`:** a waiting game: any logged-in user (so they can join); an
active game: only its two players (`403` for others, `401` when logged out); a finished game:
everyone, including logged-out visitors.

### GameView (from `@peterho0101/arcade-core`)

```ts
{
  id, status: 'waiting' | 'active' | 'finished', players: [{ id, name }],
  turn: userId | null, winner: userId | null, createdAt,
  you: userId | null,
  myBoard:    { ships, shots } | null,   // the viewer's own board, in full
  enemyBoard: { shots, sunk } | null,    // the opponent's board: shots and SUNK ships only
  revealed:   { players, boards } | null, // finished games only
  lastShot:   { x, y, hit, by } | null
}
```

## Server-authoritative state and data hygiene

- Fleets are placed with `createRandomBoard()` when a game is created; turns, hits/misses and the
  winner are decided here with `isValidShot`, `updateBoard` and `isGameComplete`.
- Each player's board is stored in its **own row** (`battleship_boards`), and responses are built by
  `GameStore.view()`: the opponent's board goes through `opponentView()`, which keeps only shots and
  sunk ships. You can confirm in the browser's Network tab that afloat enemy ships never appear.
- Changes to one game are queued (`withLock`) so two shots arriving together are applied one at a
  time; the second gets `409 It's not your turn`.
- Every response sets its status explicitly (`c.json(data, 200)`), `app.onError` turns unexpected
  errors into `500 { error }`, and `app.notFound` returns a JSON `404`.

## The Mind: real-time service

Browsers connect straight to `wss://<api>/ws`. Everything else goes through the SvelteKit server.

1. The browser asks the frontend's `POST /api/ticket` (+server endpoint); that server calls
   `POST /api/tickets` here with the user's session and passes the ticket back.
2. The browser opens the socket and sends the ticket as its **first message** (within 10 s).
   Tickets are `base64url(payload).HMAC-SHA256`, expire in **15 seconds**, and each works **once**.
3. Then it sends `join` for the room in its URL. A player who already has a seat gets it back (same
   hand); a newcomer gets `409` once the game has started or the room is full.

Every message is `{ "type": ..., "payload": ... }`; the unions `ClientMessage` and `ServerMessage`
live in `@peterho0101/arcade-core` and both services import them.

| Browser → API | payload | |
|---|---|---|
| `auth` | `{ ticket }` | invalid, expired or reused → `error 401` and the socket closes |
| `join` | `{ roomId }` | `404` unknown room, `409` started / full |
| `start` | `{}` | at least 2 players, all connected |
| `play` | `{}` | plays **your lowest card** (you can't choose another) |
| `nextLevel` | `{}` | only after a level is complete |

| API → Browser | payload |
|---|---|
| `authed` | `{ userId, name }` |
| `joined` | `{ roomId }` |
| `state` | `PlayerView`: your hand, everyone else's card **count**, pile, lives, level, phase, presence |
| `error` | `{ code, message }`: 400 invalid, 401 not authenticated / not joined, 404 no room, 409 conflict |

- **Race condition:** Node runs one message handler at a time, so two `play` messages arriving
  together are applied in arrival order; `playCard` is pure, so the same order gives the same result.
- **Hidden information:** `viewFor` builds a separate `PlayerView` per player; the type `PlayerSummary`
  has no field that could hold another player's cards.
- **Presence:** a closed tab shows as disconnected immediately; a ping every 15 s catches dead connections.
- **No deadlock:** a dropped player keeps their seat for `RECONNECT_GRACE_MS`; then their cards are
  discarded and the seat removed. Fewer than 2 players left ends the game.
- **Persistence:** finished games (won or lost) go to `mind_games` + `mind_game_players`.

## Deploy (Render)

`render.yaml` creates the web service with a generated `TICKET_SECRET`. Render allows one free
Postgres database per workspace, so `DATABASE_URL` is set by hand to the Internal Database URL of the
Project 3 database; this API's schema only adds the `mind_*` tables to it. Set `ALLOWED_ORIGINS` to the
frontend's URL. The API installs [`@peterho0101/arcade-core`](https://www.npmjs.com/package/@peterho0101/arcade-core)
3.x from the npm registry.

## Credits

Written with help from Claude (AI), with the instructor's permission; declared in the writeup.
This README was AI-written, which the assignment allows.
