// The Mind real-time service: rooms, presence, reconnection, and the game itself.
// The API owns the live state of every room; browsers only send intentions.
import { randomBytes } from "node:crypto";
import type { Server } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import {
  MIND_SLUG,
  MIN_PLAYERS,
  MAX_PLAYERS,
  newGame,
  startLevel,
  playCard,
  removePlayer,
  isGameOver,
  parseClientMessage,
  type MindState,
  type MindPhase,
  type PlayerView,
  type RoomInfo,
  type ServerMessage,
} from "@peterho0101/arcade-core";
import type { TicketUser, Tickets } from "./tickets.ts";
import type { Db } from "./db.ts";

interface Player {
  id: string; // user id, from the ticket
  name: string;
  socket: WebSocket | null; // null = disconnected
  leaveTimer: NodeJS.Timeout | null;
}

interface Room {
  id: string;
  players: Map<string, Player>;
  game: MindState | null; // null = still in the lobby
  participants: string[]; // user ids dealt in at the start, for the saved record
  saved: boolean;
}

export interface RealtimeOptions {
  db: Db;
  tickets: Tickets;
  reconnectGraceMs: number;
  allowedOrigins: string[]; // empty = allow any origin (local development)
}

export class RoomService {
  private readonly rooms = new Map<string, Room>();
  private readonly opts: RealtimeOptions;

  constructor(opts: RealtimeOptions) {
    this.opts = opts;
  }

  // ---------- used by the HTTP routes ----------

  createRoom(): { roomId: string; url: string } {
    let id: string;
    do id = randomBytes(3).toString("hex");
    while (this.rooms.has(id));
    this.rooms.set(id, { id, players: new Map(), game: null, participants: [], saved: false });
    // A room nobody ever joins would otherwise stay in memory forever
    setTimeout(() => {
      if (this.rooms.get(id)?.players.size === 0) this.rooms.delete(id);
    }, 30 * 60_000).unref();
    return { roomId: id, url: `/games/${MIND_SLUG}/${id}` };
  }

  /** 404 if unknown; 409 if the game started and this user isn't one of its players. */
  roomInfo(roomId: string, userId: string): { status: 200; info: RoomInfo } | { status: 404 | 409; error: string } {
    const room = this.rooms.get(roomId);
    if (!room) return { status: 404, error: "Room not found" };
    if (room.game && !room.players.has(userId)) return { status: 409, error: "Game already started" };
    return {
      status: 200,
      info: { roomId: room.id, phase: phaseOf(room), players: [...room.players.values()].map((p) => p.name) },
    };
  }

  // ---------- sending ----------

  private send(socket: WebSocket, msg: ServerMessage): void {
    if (msg.type === "error") console.log(`[ws error] ${msg.payload.code} ${msg.payload.message}`);
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg));
  }

  /** Build what ONE player may see: their own hand + only card COUNTS for others. */
  private viewFor(room: Room, userId: string): PlayerView {
    const g = room.game;
    return {
      roomId: room.id,
      phase: phaseOf(room),
      level: g?.level ?? 0,
      maxLevel: g?.maxLevel ?? 0,
      lives: g?.lives ?? 0,
      pile: g?.pile ?? [],
      discarded: g?.discarded ?? [],
      myHand: g?.hands[userId] ?? [],
      players: [...room.players.values()].map((p) => ({
        id: p.id,
        name: p.name,
        connected: p.socket !== null,
        cardCount: g?.hands[p.id]?.length ?? 0, // only the count, the values stay on the server
      })),
      lastEvent: g?.lastEvent ?? "Waiting for players…",
    };
  }

  /** Send every player in the room their own personalised view. */
  private broadcastState(room: Room): void {
    for (const p of room.players.values()) {
      if (p.socket) this.send(p.socket, { type: "state", payload: this.viewFor(room, p.id) });
    }
  }

  /** Completed games go to the database, so restarting the API doesn't lose them. */
  private async saveIfOver(room: Room): Promise<void> {
    const g = room.game;
    if (!g || !isGameOver(g) || room.saved) return;
    room.saved = true;
    try {
      const rows = await this.opts.db.query<{ id: number }>(
        `INSERT INTO mind_games (room_id, result, level, max_level) VALUES ($1, $2, $3, $4) RETURNING id`,
        [room.id, g.status, g.level, g.maxLevel],
      );
      const gameId = rows[0]?.id;
      for (const userId of room.participants) {
        await this.opts.db.query(`INSERT INTO mind_game_players (game_id, user_id) VALUES ($1, $2)`, [gameId, Number(userId)]);
      }
      console.log(`Room ${room.id} finished (${g.status}), saved as game ${gameId}`);
    } catch (err) {
      room.saved = false; // try again on the next event in this room
      console.error(`Could not save room ${room.id}:`, err);
    }
  }

  private connectedCount(room: Room): number {
    return [...room.players.values()].filter((p) => p.socket !== null).length;
  }

  // ---------- WebSocket ----------

  attach(server: Server): WebSocketServer {
    const wss = new WebSocketServer({
      server,
      path: "/ws",
      verifyClient: ({ origin }: { origin: string }) => this.opts.allowedOrigins.length === 0 || this.opts.allowedOrigins.includes(origin),
    });

    // Detect connections that died without a close frame (wifi off, laptop lid shut)
    const alive = new WeakMap<WebSocket, boolean>();
    const heartbeat = setInterval(() => {
      for (const socket of wss.clients) {
        if (alive.get(socket) === false) socket.terminate();
        else {
          alive.set(socket, false);
          socket.ping();
        }
      }
    }, 15_000);
    wss.on("close", () => clearInterval(heartbeat));

    wss.on("connection", (socket) => {
      alive.set(socket, true);
      socket.on("pong", () => alive.set(socket, true));
      this.handleConnection(socket);
    });
    return wss;
  }

  private handleConnection(socket: WebSocket): void {
    // Who this socket is (set by "auth") and where it is (set by "join")
    let user: TicketUser | null = null;
    let room: Room | null = null;
    let player: Player | null = null;

    // The first message must be a valid ticket, and it must come quickly
    const authTimer = setTimeout(() => {
      if (!user) socket.close(4001, "No ticket");
    }, 10_000);

    // Node runs one message handler at a time (single-threaded event loop),
    // so two "play" messages arriving at the same moment are applied one after
    // another, in arrival order. The result is always the same.
    socket.on("message", (data) => {
      const msg = parseClientMessage(data.toString());
      if (!msg) return this.send(socket, { type: "error", payload: { code: 400, message: "Invalid message" } });

      if (msg.type === "auth") {
        if (user) return this.send(socket, { type: "error", payload: { code: 400, message: "Already authenticated" } });
        const who = this.opts.tickets.redeem(msg.payload.ticket);
        if (!who) {
          this.send(socket, { type: "error", payload: { code: 401, message: "Invalid or expired ticket" } });
          return socket.close(4001, "Bad ticket");
        }
        clearTimeout(authTimer);
        user = who;
        return this.send(socket, { type: "authed", payload: { userId: who.id, name: who.name } });
      }

      if (!user) return this.send(socket, { type: "error", payload: { code: 401, message: "Send a ticket first" } });

      if (msg.type === "join") {
        if (room) return this.send(socket, { type: "error", payload: { code: 400, message: "Already in a room" } });
        const r = this.rooms.get(msg.payload.roomId);
        if (!r) return this.send(socket, { type: "error", payload: { code: 404, message: "Room not found" } });

        const existing = r.players.get(user.id);
        if (existing) {
          // Reconnection: same user comes back (new tab, reload, dropped wifi) -> same seat, same hand
          if (existing.leaveTimer) clearTimeout(existing.leaveTimer);
          existing.leaveTimer = null;
          if (existing.socket && existing.socket !== socket) existing.socket.close(4000, "Opened in another tab");
          existing.socket = socket;
          player = existing;
        } else {
          if (r.game) return this.send(socket, { type: "error", payload: { code: 409, message: "Game already started" } });
          if (r.players.size >= MAX_PLAYERS) return this.send(socket, { type: "error", payload: { code: 409, message: "Room is full" } });
          player = { id: user.id, name: user.name, socket, leaveTimer: null };
          r.players.set(player.id, player);
        }
        room = r;
        this.send(socket, { type: "joined", payload: { roomId: r.id } });
        this.broadcastState(r);
        return;
      }

      // Every other message requires being in a room
      if (!room || !player) return this.send(socket, { type: "error", payload: { code: 401, message: "Join a room first" } });

      switch (msg.type) {
        case "start": {
          if (room.game) return this.send(socket, { type: "error", payload: { code: 409, message: "Already started" } });
          if (room.players.size < MIN_PLAYERS) {
            return this.send(socket, { type: "error", payload: { code: 400, message: `Need at least ${MIN_PLAYERS} players` } });
          }
          if (this.connectedCount(room) < room.players.size) {
            return this.send(socket, { type: "error", payload: { code: 400, message: "Wait until everyone is connected" } });
          }
          room.participants = [...room.players.keys()];
          room.game = newGame(room.participants, Math.random);
          break;
        }
        case "play": { // simultaneous plays end up here one by one
          if (!room.game || room.game.status !== "playing") {
            return this.send(socket, { type: "error", payload: { code: 400, message: "Not playing right now" } });
          }
          room.game = playCard(room.game, player.id);
          break;
        }
        case "nextLevel": {
          const g = room.game;
          if (!g || g.status !== "levelComplete") {
            return this.send(socket, { type: "error", payload: { code: 400, message: "Level not complete" } });
          }
          room.game = startLevel([...Object.keys(g.hands)], g.level + 1, g.lives, Math.random, g.maxLevel);
          break;
        }
      }
      void this.saveIfOver(room);
      this.broadcastState(room);
    });

    socket.on("close", () => {
      clearTimeout(authTimer);
      if (!room || !player || player.socket !== socket) return;
      const r = room;
      const p = player;
      p.socket = null;
      this.broadcastState(r); // presence: everyone sees "disconnected" right away

      // Don't deadlock: if they don't come back in time, their seat is removed
      p.leaveTimer = setTimeout(() => { // grace window: seat is kept until this fires
        p.leaveTimer = null;
        if (p.socket) return;
        if (!r.game) {
          r.players.delete(p.id); // lobby: just remove them
        } else if (!isGameOver(r.game)) {
          // Drop their cards and remove them, so coming back later gets a 409 like any newcomer
          r.game = removePlayer(r.game, p.id);
          r.players.delete(p.id);
          if (this.connectedCount(r) < MIN_PLAYERS) {
            r.game = { ...r.game, status: "lost", lastEvent: "Not enough players left — game ended" };
          }
          void this.saveIfOver(r);
        }
        if (this.connectedCount(r) === 0 && (!r.game || isGameOver(r.game))) {
          this.rooms.delete(r.id); // nobody left to see it: free the memory
          return;
        }
        this.broadcastState(r);
      }, this.opts.reconnectGraceMs);
    });
  }
}

function phaseOf(room: Room): MindPhase {
  return room.game ? room.game.status : "lobby";
}
