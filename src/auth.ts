// Accounts and sessions.
// - Passwords are hashed with bcrypt before they touch the database.
// - A session is a random token. The SvelteKit server keeps it in an httpOnly cookie and sends it
//   as "Authorization: Bearer <token>"; the database stores only its SHA-256, so a leaked table
//   can't be used to log in. Logging out deletes the row, which invalidates the token.
import { createHash, randomBytes } from "node:crypto";
import bcrypt from "bcrypt";
import type { User } from "@peterho0101/arcade-core";
import type { Db } from "./db.ts";

const BCRYPT_ROUNDS = 12;
const SESSION_DAYS = 7;

export function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, BCRYPT_ROUNDS);
}

export function checkPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

export interface UserRow {
  id: number;
  email: string;
  name: string;
}

/** The only user shape that leaves the API: never the password hash. */
export const toUser = (row: UserRow): User => ({ id: String(row.id), email: row.email, name: row.name });

export async function createSession(db: Db, userId: number): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await db.query(
    `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '${SESSION_DAYS} days')`,
    [sha256(token), userId],
  );
  return token;
}

export async function userForSession(db: Db, token: string): Promise<User | null> {
  const rows = await db.query<UserRow>(
    `SELECT u.id, u.email, u.name FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [sha256(token)],
  );
  return rows[0] ? toUser(rows[0]) : null;
}

export async function deleteSession(db: Db, token: string): Promise<void> {
  await db.query(`DELETE FROM sessions WHERE token_hash = $1`, [sha256(token)]);
}

/** Reads "Authorization: Bearer <token>" */
export function bearerToken(header: string | undefined): string | null {
  return header?.startsWith("Bearer ") ? header.slice(7) || null : null;
}
