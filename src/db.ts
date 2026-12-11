import Database from "better-sqlite3";
import { config } from "./config.js";

export const db = new Database(config.dbFile);

db.pragma("journal_mode = WAL");
db.pragma("synchronous = NORMAL");
db.pragma("foreign_keys = ON");
db.pragma("busy_timeout = 5000");

db.exec(`
CREATE TABLE IF NOT EXISTS providers (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  slug          TEXT    NOT NULL UNIQUE,
  name          TEXT    NOT NULL,
  base_url      TEXT    NOT NULL,
  protocols     TEXT    NOT NULL DEFAULT 'openai',
  enabled       INTEGER NOT NULL DEFAULT 1,
  note          TEXT,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS provider_keys (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_id   INTEGER NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  label         TEXT,
  secret        TEXT    NOT NULL,
  enabled       INTEGER NOT NULL DEFAULT 1,
  weight        INTEGER NOT NULL DEFAULT 1,
  state         TEXT    NOT NULL DEFAULT 'ok',
  cooldown_until INTEGER NOT NULL DEFAULT 0,
  strikes       INTEGER NOT NULL DEFAULT 0,
  last_error    TEXT,
  success_count INTEGER NOT NULL DEFAULT 0,
  error_count   INTEGER NOT NULL DEFAULT 0,
  last_used_at  INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS models (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  public_name   TEXT    NOT NULL UNIQUE,
  provider_id   INTEGER NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  upstream_name TEXT    NOT NULL,
  enabled       INTEGER NOT NULL DEFAULT 1,
  context_len   INTEGER NOT NULL DEFAULT 0,
  max_output    INTEGER NOT NULL DEFAULT 0,
  description   TEXT,
  sort_order    INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id         INTEGER UNIQUE,
  tg_username   TEXT,
  label         TEXT,
  key_hash      TEXT    NOT NULL UNIQUE,
  key_prefix    TEXT    NOT NULL,
  key_enc       TEXT    NOT NULL,
  status        TEXT    NOT NULL DEFAULT 'active',
  quota_tokens  INTEGER NOT NULL DEFAULT 0,
  used_tokens   INTEGER NOT NULL DEFAULT 0,
  rpm_limit     INTEGER NOT NULL DEFAULT 0,
  note          TEXT,
  created_at    INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS request_logs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  ts            INTEGER NOT NULL,
  user_id       INTEGER,
  model         TEXT,
  provider_id   INTEGER,
  key_id        INTEGER,
  endpoint      TEXT,
  protocol      TEXT,
  status        INTEGER,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens  INTEGER NOT NULL DEFAULT 0,
  latency_ms    INTEGER NOT NULL DEFAULT 0,
  stream        INTEGER NOT NULL DEFAULT 0,
  error         TEXT,
  ip            TEXT
);

CREATE TABLE IF NOT EXISTS settings (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_logs_ts      ON request_logs(ts);
CREATE INDEX IF NOT EXISTS idx_logs_user    ON request_logs(user_id, ts);
CREATE INDEX IF NOT EXISTS idx_logs_model   ON request_logs(model, ts);
CREATE INDEX IF NOT EXISTS idx_keys_prov    ON provider_keys(provider_id, enabled);
CREATE INDEX IF NOT EXISTS idx_models_prov  ON models(provider_id);
`);

export interface ProviderRow {
  id: number;
  slug: string;
  name: string;
  base_url: string;
  protocols: string;
  enabled: number;
  note: string | null;
  created_at: number;
}

export interface ProviderKeyRow {
  id: number;
  provider_id: number;
  label: string | null;
  secret: string;
  enabled: number;
  weight: number;
  state: string;
  cooldown_until: number;
  strikes: number;
  last_error: string | null;
  success_count: number;
  error_count: number;
  last_used_at: number;
  created_at: number;
}

export interface ModelRow {
  id: number;
  public_name: string;
  provider_id: number;
  upstream_name: string;
  enabled: number;
  context_len: number;
  max_output: number;
  description: string | null;
  sort_order: number;
  created_at: number;
}

export interface UserRow {
  id: number;
  tg_id: number | null;
  tg_username: string | null;
  label: string | null;
  key_hash: string;
  key_prefix: string;
  key_enc: string;
  status: string;
  quota_tokens: number;
  used_tokens: number;
  rpm_limit: number;
  note: string | null;
  created_at: number;
  last_seen_at: number;
}

export const now = (): number => Date.now();

export function getSetting(key: string): string | null {
  const row = db.prepare("SELECT v FROM settings WHERE k = ?").get(key) as
    | { v: string }
    | undefined;
  return row?.v ?? null;
}

export function setSetting(key: string, value: string): void {
  db.prepare(
    "INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
  ).run(key, value);
}

/** Deletes old request logs. Called on boot and then daily. */
export function pruneLogs(): number {
  const cutoff = now() - config.logRetentionDays * 86_400_000;
  const res = db.prepare("DELETE FROM request_logs WHERE ts < ?").run(cutoff);
  return res.changes;
}
