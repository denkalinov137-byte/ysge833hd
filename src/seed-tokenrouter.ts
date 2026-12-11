/**
 * One-shot setup for TokenRouter: creates the provider, loads API keys and
 * imports every model the upstream advertises.
 *
 *   TOKENROUTER_KEYS="sk-a,sk-b" node dist/seed-tokenrouter.js
 *   node dist/seed-tokenrouter.js sk-a sk-b --only free
 */
import { db, now } from "./db.js";
import { decryptSecret, encryptSecret } from "./crypto.js";

const BASE_URL = process.env["TOKENROUTER_BASE_URL"] ?? "https://api.tokenrouter.com";

const args = process.argv.slice(2);
const onlyIdx = args.indexOf("--only");
const only = onlyIdx >= 0 ? args[onlyIdx + 1]?.toLowerCase() : undefined;
const rawKeys = (
  process.env["TOKENROUTER_KEYS"] ??
  args.filter((a, i) => !a.startsWith("--") && i !== onlyIdx + 1).join("\n")
)
  .split(/[\s,]+/)
  .map((s) => s.trim())
  .filter((s) => s.length > 8);

function ensureProvider(): number {
  const existing = db.prepare("SELECT id FROM providers WHERE slug = 'tokenrouter'").get() as
    | { id: number }
    | undefined;
  if (existing) return existing.id;
  const info = db
    .prepare(
      `INSERT INTO providers (slug, name, base_url, protocols, enabled, note, created_at)
       VALUES ('tokenrouter', 'TokenRouter', ?, 'openai,claude,gemini', 1, ?, ?)`,
    )
    .run(BASE_URL, "Unified hub (one-api fork). Free models live here.", now());
  console.log(`provider created: TokenRouter (${BASE_URL})`);
  return Number(info.lastInsertRowid);
}

function addKeys(providerId: number, keys: string[]): number {
  const existing = db
    .prepare("SELECT secret FROM provider_keys WHERE provider_id = ?")
    .all(providerId) as { secret: string }[];
  const known = new Set(
    existing.map((row) => {
      try {
        return decryptSecret(row.secret);
      } catch {
        return "";
      }
    }),
  );
  const insert = db.prepare(
    `INSERT INTO provider_keys (provider_id, label, secret, enabled, weight, state, created_at)
     VALUES (?, ?, ?, 1, 1, 'ok', ?)`,
  );
  let added = 0;
  for (const key of keys) {
    if (known.has(key)) continue;
    insert.run(providerId, `imported ${new Date().toISOString().slice(0, 10)}`, encryptSecret(key), now());
    known.add(key);
    added += 1;
  }
  return added;
}

interface UpstreamModel {
  id?: string;
  name?: string;
  owned_by?: string;
  [k: string]: unknown;
}

async function importModels(providerId: number, key: string): Promise<void> {
  const probe = new AbortController();
  const timer = setTimeout(() => probe.abort(), 30_000);
  const res = await fetch(`${BASE_URL}/v1/models`, {
    headers: { authorization: `Bearer ${key}`, accept: "application/json" },
    signal: probe.signal,
  });
  clearTimeout(timer);
  if (!res.ok) {
    console.warn(`could not fetch model list: HTTP ${res.status} ${await res.text()}`);
    return;
  }
  const json = (await res.json()) as { data?: UpstreamModel[]; models?: UpstreamModel[] };
  const list = json.data ?? json.models ?? [];
  const upsert = db.prepare(
    `INSERT INTO models (public_name, provider_id, upstream_name, enabled, context_len, max_output, description, sort_order, created_at)
     VALUES (?, ?, ?, 1, 0, 0, ?, 0, ?)
     ON CONFLICT(public_name) DO UPDATE SET upstream_name = excluded.upstream_name`,
  );
  let count = 0;
  let skipped = 0;
  for (const item of list) {
    const id = String(item.id ?? item.name ?? "");
    if (!id) continue;
    if (only && !id.toLowerCase().includes(only)) {
      skipped += 1;
      continue;
    }
    upsert.run(id, providerId, id, "imported from TokenRouter", now());
    count += 1;
  }
  console.log(`models imported: ${count}${only ? ` (filtered by "${only}", skipped ${skipped})` : ""}`);
}

async function main(): Promise<void> {
  const providerId = ensureProvider();
  if (rawKeys.length === 0) {
    console.log("No keys given. Provider ready; add keys in the panel or pass them here.");
  } else {
    console.log(`keys added: ${addKeys(providerId, rawKeys)}`);
    await importModels(providerId, rawKeys[0] as string);
  }
  const models = db.prepare("SELECT COUNT(*) AS n FROM models WHERE provider_id = ?").get(providerId) as {
    n: number;
  };
  const keys = db.prepare("SELECT COUNT(*) AS n FROM provider_keys WHERE provider_id = ?").get(providerId) as {
    n: number;
  };
  console.log(`\nTokenRouter now has ${keys.n} key(s) and ${models.n} model(s).`);
  console.log("Turn off the models you do not want in the panel: /admin → Модели");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
