// Request bodies arrive as unknown and are checked field by field before use.
import type { Context } from "hono";

export type Check<T> = { ok: true; value: T } | { ok: false; error: string };

export async function readJson(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await c.req.json();
    return typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function checkSignup(body: Record<string, unknown> | null): Check<{ email: string; password: string; name: string }> {
  if (!body) return { ok: false, error: "Body must be a JSON object" };
  const { email, password, name } = body;
  if (typeof email !== "string" || !EMAIL.test(email.trim()) || email.length > 254) return { ok: false, error: "A valid email is required" };
  if (typeof password !== "string" || password.length < 8 || password.length > 72) {
    return { ok: false, error: "Password must be 8–72 characters" }; // bcrypt only uses the first 72 bytes
  }
  const cleanEmail = email.trim().toLowerCase();
  const displayName = typeof name === "string" && name.trim() ? name.trim() : cleanEmail.split("@")[0]!;
  if (displayName.length > 30) return { ok: false, error: "Name must be at most 30 characters" };
  return { ok: true, value: { email: cleanEmail, password, name: displayName } };
}

export function checkLogin(body: Record<string, unknown> | null): Check<{ email: string; password: string }> {
  if (!body || typeof body.email !== "string" || typeof body.password !== "string" || !body.email.trim() || !body.password) {
    return { ok: false, error: "email and password are required" };
  }
  return { ok: true, value: { email: body.email.trim().toLowerCase(), password: body.password } };
}

export function checkShot(body: Record<string, unknown> | null): Check<{ x: number; y: number }> {
  if (!body) return { ok: false, error: "Body must be a JSON object" };
  const { x, y } = body;
  if (!Number.isInteger(x) || !Number.isInteger(y)) return { ok: false, error: "x and y must be integers" };
  if ((x as number) < 0 || (x as number) > 9 || (y as number) < 0 || (y as number) > 9) return { ok: false, error: "x and y must be between 0 and 9" };
  return { ok: true, value: { x: x as number, y: y as number } };
}

export const GAME_ID = /^[a-z0-9]{6,32}$/;
