import { randomBytes } from "node:crypto";
import { db, getSetting, now, type UserRow } from "./db.js";
import { decryptSecret, encryptSecret, hmac, safeEqual, sha256 } from "./crypto.js";
import { config } from "./config.js";

const KEY_PREFIX = "sk-mg-";

export function generateKey(): string {
  return KEY_PREFIX + randomBytes(28).toString("base64url");
}

export function revealKey(user: UserRow): string {
  return decryptSecret(user.key_enc);
}

export interface CreateUserInput {
  tgId?: number | null;
  tgUsername?: string | null;
  label?: string | null;
  quotaTokens?: number;
  rpmLimit?: number;
  note?: string | null;
}

export function createUser(input: CreateUserInput): { user: UserRow; apiKey: string } {
  const apiKey = generateKey();
  const ts = now();
  const info = db
    .prepare(
      `INSERT INTO users (tg_id, tg_username, label, key_hash, key_prefix, key_enc,
                          status, quota_tokens, used_tokens, rpm_limit, note, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, 0, ?, ?, ?, 0)`,
    )
    .run(
      input.tgId ?? null,
      input.tgUsername ?? null,
      input.label ?? null,
      sha256(apiKey),
      apiKey.slice(0, KEY_PREFIX.length + 6),
      encryptSecret(apiKey),
      input.quotaTokens ?? Number(getSetting("default_quota_tokens") ?? config.defaultQuotaTokens),
      input.rpmLimit ?? Number(getSetting("default_rpm") ?? config.defaultRpm),
      input.note ?? null,
      ts,
    );
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(info.lastInsertRowid) as UserRow;
  return { user, apiKey };
}

export function rotateKey(userId: number): string | null {
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(userId) as UserRow | undefined;
  if (!user) return null;
  const apiKey = generateKey();
  db.prepare(
    "UPDATE users SET key_hash = ?, key_prefix = ?, key_enc = ? WHERE id = ?",
  ).run(sha256(apiKey), apiKey.slice(0, KEY_PREFIX.length + 6), encryptSecret(apiKey), userId);
  return apiKey;
}

export function findUserByKey(rawKey: string): UserRow | null {
  const hash = sha256(rawKey.trim());
  const user = db.prepare("SELECT * FROM users WHERE key_hash = ?").get(hash) as
    | UserRow
    | undefined;
  return user ?? null;
}

export function findUserByTg(tgId: number): UserRow | null {
  const user = db.prepare("SELECT * FROM users WHERE tg_id = ?").get(tgId) as UserRow | undefined;
  return user ?? null;
}

/** Extracts whatever credential the client sent. */
export function extractCredential(headers: Record<string, unknown>, query: Record<string, unknown>): string | null {
  const auth = headers["authorization"];
  if (typeof auth === "string") {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (m?.[1]) return m[1].trim();
    if (auth.trim()) return auth.trim();
  }
  for (const h of ["x-api-key", "x-goog-api-key", "api-key"]) {
    const v = headers[h];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  const qk = query["key"];
  if (typeof qk === "string" && qk.trim()) return qk.trim();
  return null;
}

// ------------------------------------------------------------------ admin auth

const ADMIN_COOKIE = "mg_admin";
const ADMIN_TTL_MS = 7 * 86_400_000;

export function adminLogin(password: string): string | null {
  if (!config.adminPassword) return null;
  if (!safeEqual(password.trim(), config.adminPassword.trim())) return null;
  const expires = Date.now() + ADMIN_TTL_MS;
  return `${expires}.${hmac(`admin:${expires}`)}`;
}

export function adminCookieName(): string {
  return ADMIN_COOKIE;
}

export function adminCookieOptions(): { httpOnly: true; sameSite: "lax"; path: "/"; maxAge: number; secure: boolean } {
  return {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: Math.floor(ADMIN_TTL_MS / 1000),
    secure: config.publicBaseUrl.startsWith("https://"),
  };
}

export function isAdminRequest(headers: Record<string, unknown>, cookies: Record<string, string | undefined>): boolean {
  const token = headers["x-admin-token"];
  if (config.adminToken) {
    if (typeof token === "string" && safeEqual(token, config.adminToken)) return true;
    const auth = headers["authorization"];
    if (typeof auth === "string") {
      const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
      if (m?.[1] && safeEqual(m[1].trim(), config.adminToken)) return true;
    }
  }
  const cookie = cookies[ADMIN_COOKIE];
  if (!cookie) return false;
  const dot = cookie.lastIndexOf(".");
  if (dot < 1) return false;
  const expiresRaw = cookie.slice(0, dot);
  const sig = cookie.slice(dot + 1);
  const expires = Number(expiresRaw);
  if (!Number.isFinite(expires) || expires < Date.now()) return false;
  return safeEqual(sig, hmac(`admin:${expires}`));
}

export function parseCookies(header: string | undefined): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 1) continue;
    out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}
