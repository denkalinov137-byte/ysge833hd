import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";

/** Minimal .env loader - keeps the dependency list small. */
function loadDotEnv(): void {
  const file = path.join(process.cwd(), ".env");
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, "utf8");
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Z0-9_]+$/.test(key)) continue;
    if (process.env[key] !== undefined) continue;
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}
loadDotEnv();

const env = (key: string, fallback = ""): string => process.env[key] ?? fallback;
const envInt = (key: string, fallback: number): number => {
  const parsed = Number(env(key, ""));
  return Number.isFinite(parsed) && env(key) !== "" ? parsed : fallback;
};

const dataDir = path.resolve(process.cwd(), env("DATA_DIR", "data"));
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(path.join(dataDir, "logs"), { recursive: true });

/**
 * Master key for AES-256-GCM over upstream provider secrets.
 * If MASTER_KEY is absent we generate data/master.key once and reuse it.
 */
function loadMasterKey(): Buffer {
  const fromEnv = env("MASTER_KEY").trim();
  if (fromEnv) {
    const b64 = Buffer.from(fromEnv, "base64");
    if (b64.length === 32) return b64;
    if (/^[0-9a-f]{64}$/i.test(fromEnv)) return Buffer.from(fromEnv, "hex");
    if (fromEnv.length >= 16) return createHash("sha256").update(fromEnv, "utf8").digest();
    throw new Error("MASTER_KEY is too short - use 16+ characters or 32 bytes base64");
  }
  const file = path.join(dataDir, "master.key");
  if (fs.existsSync(file)) {
    const stored = Buffer.from(fs.readFileSync(file, "utf8").trim(), "base64");
    if (stored.length !== 32) throw new Error(`Corrupt master.key at ${file}`);
    return stored;
  }
  const generated = randomBytes(32);
  fs.writeFileSync(file, generated.toString("base64"), { mode: 0o600 });
  return generated;
}

const adminPassword = env("ADMIN_PASSWORD");

export const config = {
  port: envInt("PORT", 8080),
  host: env("HOST", "127.0.0.1"),
  publicBaseUrl: env("PUBLIC_BASE_URL", "http://localhost:8080").replace(/\/+$/, ""),
  dataDir,
  dbFile: path.join(dataDir, "margygate.db"),
  masterKey: loadMasterKey(),
  adminPassword,
  adminToken: env("ADMIN_TOKEN"),
  tgBotToken: env("TG_BOT_TOKEN"),
  adminTgIds: env("ADMIN_TG_IDS")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0),
  logRetentionDays: envInt("LOG_RETENTION_DAYS", 30),
  defaultQuotaTokens: envInt("DEFAULT_QUOTA_TOKENS", 0),
  defaultRpm: envInt("DEFAULT_RPM", 20),
} as const;

if (!config.adminPassword) {
  console.warn(
    "[margygate] ADMIN_PASSWORD is empty - the web panel and bot admin commands are disabled.\n" +
      "            Set it in .env before exposing the server.",
  );
}
