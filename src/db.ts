// Database access. On Render, DATABASE_URL points at Postgres. Locally, with no DATABASE_URL,
// the same SQL runs on PGlite (Postgres compiled to WebAssembly, stored in ./.data), so you
// don't need Docker or a database install to run the API.
import pg from "pg";
import { PGlite } from "@electric-sql/pglite";

export interface Db {
  query<T>(sql: string, params?: unknown[]): Promise<T[]>;
  close(): Promise<void>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            SERIAL PRIMARY KEY,
  email         TEXT NOT NULL,
  name          TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique ON users (lower(email));

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS battleship_games (
  id         TEXT PRIMARY KEY,
  status     TEXT NOT NULL CHECK (status IN ('waiting', 'active', 'finished')),
  player1    INTEGER NOT NULL REFERENCES users(id),
  player2    INTEGER REFERENCES users(id),
  turn       INTEGER REFERENCES users(id),
  winner     INTEGER REFERENCES users(id),
  last_shot  JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Each player's board is its own row, so one player's ships are never loaded into
-- the other player's response by accident.
CREATE TABLE IF NOT EXISTS battleship_boards (
  game_id TEXT NOT NULL REFERENCES battleship_games(id) ON DELETE CASCADE,
  seat    SMALLINT NOT NULL CHECK (seat IN (1, 2)),
  board   JSONB NOT NULL,
  PRIMARY KEY (game_id, seat)
);

-- The Mind: live rooms stay in memory; finished games are saved here
CREATE TABLE IF NOT EXISTS mind_games (
  id          SERIAL PRIMARY KEY,
  room_id     TEXT NOT NULL,
  result      TEXT NOT NULL CHECK (result IN ('won', 'lost')),
  level       INTEGER NOT NULL,
  max_level   INTEGER NOT NULL,
  finished_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS mind_game_players (
  game_id INTEGER NOT NULL REFERENCES mind_games(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (game_id, user_id)
);
`;

export async function openDb(databaseUrl: string | undefined, localDir: string): Promise<Db> {
  let db: Db;
  if (databaseUrl) {
    const pool = new pg.Pool({
      connectionString: databaseUrl,
      ssl: process.env.DATABASE_SSL === "true" ? { rejectUnauthorized: false } : undefined,
    });
    db = {
      async query<T>(sql: string, params: unknown[] = []) {
        return (await pool.query(sql, params)).rows as T[];
      },
      close: () => pool.end(),
    };
  } else {
    const lite = new PGlite(localDir);
    db = {
      async query<T>(sql: string, params: unknown[] = []) {
        return (await lite.query<T>(sql, params)).rows;
      },
      close: () => lite.close(),
    };
  }
  for (const statement of SCHEMA.replace(/--.*$/gm, "").split(";").map((s) => s.trim()).filter(Boolean)) {
    await db.query(statement);
  }
  return db;
}
