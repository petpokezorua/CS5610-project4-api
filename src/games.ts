// Battleship game storage and the per-viewer projection.
// The server is the source of truth for ship positions, turns, hits/misses and the winner.
import { randomBytes } from "node:crypto";
import {
  createRandomBoard,
  isGameComplete,
  isValidShot,
  opponentView,
  updateBoard,
  type BattleshipBoard,
  type GameStatus,
  type GameSummary,
  type GameView,
  type PlayerInfo,
  type Shot,
} from "@peterho0101/arcade-core";
import type { Db } from "./db.ts";

interface GameRow {
  id: string;
  status: GameStatus;
  player1: number;
  player2: number | null;
  turn: number | null;
  winner: number | null;
  last_shot: (Shot & { by: number }) | null;
  created_at: Date | string;
  p1_name: string;
  p2_name: string | null;
}

const GAME_SELECT = `
  SELECT g.id, g.status, g.player1, g.player2, g.turn, g.winner, g.last_shot, g.created_at,
         u1.name AS p1_name, u2.name AS p2_name
  FROM battleship_games g
  JOIN users u1 ON u1.id = g.player1
  LEFT JOIN users u2 ON u2.id = g.player2`;

const str = (id: number | null) => (id === null ? null : String(id));

function players(row: GameRow): PlayerInfo[] {
  const list: PlayerInfo[] = [{ id: String(row.player1), name: row.p1_name }];
  if (row.player2 !== null && row.p2_name !== null) list.push({ id: String(row.player2), name: row.p2_name });
  return list;
}

function summary(row: GameRow): GameSummary {
  return {
    id: row.id,
    status: row.status,
    players: players(row),
    turn: str(row.turn),
    winner: str(row.winner),
    createdAt: new Date(row.created_at).toISOString(),
  };
}

export function seatOf(row: { player1: number; player2: number | null }, userId: number): 1 | 2 | null {
  return row.player1 === userId ? 1 : row.player2 === userId ? 2 : null;
}

export class GameStore {
  private readonly db: Db;
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(db: Db) {
    this.db = db;
  }

  /**
   * Run one change to a game at a time. Node handles requests concurrently around each await, so two
   * shots for the same game could otherwise both read the old board; this queue makes them take turns.
   */
  withLock<T>(gameId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(gameId) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const settled = run.catch(() => undefined);
    this.locks.set(gameId, settled);
    void settled.then(() => {
      if (this.locks.get(gameId) === settled) this.locks.delete(gameId);
    });
    return run;
  }

  async find(id: string): Promise<GameRow | null> {
    const rows = await this.db.query<GameRow>(`${GAME_SELECT} WHERE g.id = $1`, [id]);
    return rows[0] ?? null;
  }

  private async boards(id: string): Promise<Record<1 | 2, BattleshipBoard>> {
    const rows = await this.db.query<{ seat: 1 | 2; board: BattleshipBoard }>(`SELECT seat, board FROM battleship_boards WHERE game_id = $1`, [id]);
    const bySeat = Object.fromEntries(rows.map((r) => [r.seat, r.board])) as Partial<Record<1 | 2, BattleshipBoard>>;
    if (!bySeat[1] || !bySeat[2]) throw new Error(`Game ${id} is missing a board`);
    return { 1: bySeat[1], 2: bySeat[2] };
  }

  async list(userId: number): Promise<{ waiting: GameSummary[]; mine: GameSummary[] }> {
    const waiting = await this.db.query<GameRow>(`${GAME_SELECT} WHERE g.status = 'waiting' AND g.player1 <> $1 ORDER BY g.created_at DESC LIMIT 50`, [userId]);
    const mine = await this.db.query<GameRow>(
      `${GAME_SELECT} WHERE g.player1 = $1 OR g.player2 = $1
       ORDER BY CASE g.status WHEN 'active' THEN 0 WHEN 'waiting' THEN 1 ELSE 2 END, g.updated_at DESC LIMIT 50`,
      [userId],
    );
    return { waiting: waiting.map(summary), mine: mine.map(summary) };
  }

  /** Both fleets are placed randomly, by the server, when the game is created. */
  async create(userId: number): Promise<string> {
    const id = randomBytes(6).toString("hex");
    await this.db.query(`INSERT INTO battleship_games (id, status, player1) VALUES ($1, 'waiting', $2)`, [id, userId]);
    await this.db.query(`INSERT INTO battleship_boards (game_id, seat, board) VALUES ($1, 1, $2), ($1, 2, $3)`, [
      id,
      JSON.stringify(createRandomBoard()),
      JSON.stringify(createRandomBoard()),
    ]);
    return id;
  }

  async join(row: GameRow, userId: number): Promise<void> {
    // The creator shoots first once the second player arrives
    await this.db.query(`UPDATE battleship_games SET player2 = $2, status = 'active', turn = player1, updated_at = now() WHERE id = $1`, [row.id, userId]);
  }

  /**
   * Fire at the opponent of `userId`. Returns an error string when the shot is not allowed.
   * Seat N's board holds seat N's ships, so a shot by seat 1 lands on board 2.
   */
  async shoot(row: GameRow, userId: number, x: number, y: number): Promise<"not-your-turn" | "repeat" | null> {
    if (row.turn !== userId) return "not-your-turn";
    const seat = seatOf(row, userId)!;
    const targetSeat = seat === 1 ? 2 : 1;
    const target = (await this.boards(row.id))[targetSeat];
    if (!isValidShot(target, x, y)) return "repeat";

    const next = updateBoard(target, x, y);
    const shot = next.shots.at(-1)!;
    const over = isGameComplete(next);
    const opponent = targetSeat === 1 ? row.player1 : row.player2!;

    await this.db.query(`UPDATE battleship_boards SET board = $3 WHERE game_id = $1 AND seat = $2`, [row.id, targetSeat, JSON.stringify(next)]);
    await this.db.query(
      `UPDATE battleship_games SET status = $2, turn = $3, winner = $4, last_shot = $5, updated_at = now() WHERE id = $1`,
      [row.id, over ? "finished" : "active", over ? null : opponent, over ? userId : null, JSON.stringify({ ...shot, by: userId })],
    );
    return null;
  }

  /** What ONE viewer may see. The opponent's afloat ships never leave the server. */
  async view(row: GameRow, viewerId: number | null): Promise<GameView> {
    const seat = viewerId === null ? null : seatOf(row, viewerId);
    const needsBoards = row.status !== "waiting" || seat !== null;
    const boards = needsBoards ? await this.boards(row.id) : null;
    const other = seat === 1 ? 2 : 1;

    return {
      ...summary(row),
      you: seat === null ? null : String(viewerId),
      myBoard: seat !== null && boards ? boards[seat] : null,
      enemyBoard: seat !== null && boards && row.status !== "waiting" ? opponentView(boards[other]) : null,
      revealed: row.status === "finished" && boards ? { players: players(row), boards: [boards[1], boards[2]] } : null,
      lastShot: row.last_shot ? { ...row.last_shot, by: String(row.last_shot.by) } : null,
    };
  }
}
