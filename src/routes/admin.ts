import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { db, getSetting, now, pruneLogs, setSetting, type ModelRow, type ProviderKeyRow, type ProviderRow, type UserRow } from "../db.js";
import {
  adminCookieName,
  adminCookieOptions,
  adminLogin,
  createUser,
  isAdminRequest,
  parseCookies,
  revealKey,
  rotateKey,
} from "../auth.js";
import { encryptSecret, decryptSecret } from "../crypto.js";
import { config } from "../config.js";

const SETTING_DEFAULTS: Record<string, string> = {
  site_name: "MargyGate",
  site_tagline: "Панель управления шлюзом",
  accent: "#5b8cff",
  support_url: "",
  welcome_text: "",
  default_quota_tokens: String(config.defaultQuotaTokens),
  default_rpm: String(config.defaultRpm),
  log_retention_days: String(config.logRetentionDays),
  signup_open: "1",
};

function guard(request: FastifyRequest, reply: FastifyReply): boolean {
  const cookies = parseCookies(request.headers.cookie);
  if (isAdminRequest(request.headers as Record<string, unknown>, cookies)) return true;
  reply.code(401).send({ error: "unauthorized" });
  return false;
}

const num = (v: unknown, fallback = 0): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};
const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);
const bool = (v: unknown, fallback: boolean): boolean =>
  typeof v === "boolean" ? v : typeof v === "number" ? v !== 0 : fallback;

export function registerAdmin(app: FastifyInstance): void {
  app.post<{ Body: { password?: string } }>("/admin/api/login", async (request, reply) => {
    const cookie = adminLogin(str(request.body?.password));
    if (!cookie) {
      reply.code(401).send({ error: "wrong password" });
      return;
    }
    const opts = adminCookieOptions();
    const attrs = [
      `${adminCookieName()}=${encodeURIComponent(cookie)}`,
      `Path=${opts.path}`,
      `Max-Age=${opts.maxAge}`,
      "HttpOnly",
      "SameSite=Lax",
    ];
    if (opts.secure) attrs.push("Secure");
    reply.header("set-cookie", attrs.join("; ")).send({ ok: true });
  });

  app.post("/admin/api/logout", async (_request, reply) => {
    reply
      .header("set-cookie", `${adminCookieName()}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`)
      .send({ ok: true });
  });

  // ---------------------------------------------------------------- overview
  app.get("/admin/api/overview", async (request, reply) => {
    if (!guard(request, reply)) return;
    const dayAgo = now() - 86_400_000;
    const usage = db
      .prepare(
        `SELECT COUNT(*) AS requests, COALESCE(SUM(total_tokens),0) AS tokens,
                COALESCE(AVG(latency_ms),0) AS latency,
                COALESCE(SUM(total_tokens) FILTER (WHERE total_tokens > 0),0) AS working
           FROM request_logs WHERE ts >= ?`,
      )
      .get(dayAgo) as { requests: number; tokens: number; latency: number; working: number };
    const totals = db
      .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(used_tokens),0) AS used FROM users")
      .get() as { n: number; used: number };
    const topModels = db
      .prepare(
        `SELECT model, COUNT(*) AS requests, COALESCE(SUM(total_tokens),0) AS tokens
           FROM request_logs WHERE ts >= ? AND model IS NOT NULL
          GROUP BY model ORDER BY requests DESC LIMIT 8`,
      )
      .all(dayAgo) as { model: string; requests: number; tokens: number }[];
    const keys = db
      .prepare(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN enabled = 1 AND state = 'ok' THEN 1 ELSE 0 END),0) AS healthy,
                COALESCE(SUM(CASE WHEN state != 'ok' THEN 1 ELSE 0 END),0) AS unhealthy
           FROM provider_keys`,
      )
      .get() as { total: number; healthy: number; unhealthy: number };
    const errors = db
      .prepare("SELECT COUNT(*) AS n FROM request_logs WHERE ts >= ? AND status >= 400")
      .get(dayAgo) as { n: number };
    const series = db
      .prepare(
        `SELECT CAST(ts / 3600000 AS INTEGER) AS hour, COUNT(*) AS requests, COALESCE(SUM(total_tokens),0) AS tokens
           FROM request_logs WHERE ts >= ? GROUP BY hour ORDER BY hour`,
      )
      .all(now() - 24 * 3600_000) as { hour: number; requests: number; tokens: number }[];
    reply.send({ usage, totals, topModels, keys, errors: errors.n, series });
  });

  // --------------------------------------------------------------- providers
  app.get("/admin/api/providers", async (request, reply) => {
    if (!guard(request, reply)) return;
    const providers = db.prepare("SELECT * FROM providers ORDER BY id").all() as ProviderRow[];
    const keys = db.prepare("SELECT * FROM provider_keys ORDER BY provider_id, id").all() as ProviderKeyRow[];
    reply.send({
      providers: providers.map((p) => ({
        ...p,
        keys: keys
          .filter((k) => k.provider_id === p.id)
          .map((k) => ({
            id: k.id,
            label: k.label,
            enabled: k.enabled,
            weight: k.weight,
            state: k.state,
            cooldown_until: k.cooldown_until,
            strikes: k.strikes,
            last_error: k.last_error,
            success_count: k.success_count,
            error_count: k.error_count,
            last_used_at: k.last_used_at,
            created_at: k.created_at,
            hint: safeHint(k.secret),
          })),
      })),
    });
  });

  app.post("/admin/api/providers", async (request, reply) => {
    if (!guard(request, reply)) return;
    const body = (request.body ?? {}) as Record<string, unknown>;
    const name = str(body["name"]).trim();
    const baseUrl = str(body["base_url"]).trim().replace(/\/+$/, "");
    if (!name || !/^https?:\/\//.test(baseUrl)) {
      reply.code(400).send({ error: "name and a http(s) base_url are required" });
      return;
    }
    const slug =
      str(body["slug"]).trim() ||
      name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") ||
      `provider-${Date.now()}`;
    try {
      const info = db
        .prepare(
          "INSERT INTO providers (slug, name, base_url, protocols, enabled, note, created_at) VALUES (?,?,?,?,1,?,?)",
        )
        .run(slug, name, baseUrl, str(body["protocols"], "openai"), str(body["note"]) || null, now());
      reply.send({ id: info.lastInsertRowid });
    } catch (err) {
      reply.code(400).send({ error: (err as Error).message });
    }
  });

  app.patch<{ Params: { id: string } }>("/admin/api/providers/:id", async (request, reply) => {
    if (!guard(request, reply)) return;
    const body = (request.body ?? {}) as Record<string, unknown>;
    const current = db.prepare("SELECT * FROM providers WHERE id = ?").get(request.params.id) as
      | ProviderRow
      | undefined;
    if (!current) {
      reply.code(404).send({ error: "not found" });
      return;
    }
    db.prepare("UPDATE providers SET name = ?, base_url = ?, protocols = ?, enabled = ?, note = ? WHERE id = ?").run(
      str(body["name"], current.name),
      str(body["base_url"], current.base_url).replace(/\/+$/, ""),
      str(body["protocols"], current.protocols),
      bool(body["enabled"], current.enabled === 1) ? 1 : 0,
      str(body["note"], current.note ?? "") || null,
      current.id,
    );
    reply.send({ ok: true });
  });

  app.delete<{ Params: { id: string } }>("/admin/api/providers/:id", async (request, reply) => {
    if (!guard(request, reply)) return;
    db.prepare("DELETE FROM providers WHERE id = ?").run(request.params.id);
    reply.send({ ok: true });
  });

  // -------------------------------------------------------------------- keys
  app.post<{ Params: { id: string } }>("/admin/api/providers/:id/keys", async (request, reply) => {
    if (!guard(request, reply)) return;
    const body = (request.body ?? {}) as Record<string, unknown>;
    const rawList = Array.isArray(body["keys"])
      ? (body["keys"] as unknown[]).map((v) => str(v))
      : [str(body["keys"]), str(body["key"])];
    const secrets = rawList
      .flatMap((s) => s.split(/[\s,]+/))
      .map((s) => s.trim())
      .filter((s) => s.length > 6);
    if (secrets.length === 0) {
      reply.code(400).send({ error: "no keys given" });
      return;
    }
    const providerId = Number(request.params.id);
    const exists = db.prepare("SELECT id FROM providers WHERE id = ?").get(providerId);
    if (!exists) {
      reply.code(404).send({ error: "provider not found" });
      return;
    }
    const stmt = db.prepare(
      `INSERT INTO provider_keys (provider_id, label, secret, enabled, weight, state, created_at)
       VALUES (?, ?, ?, 1, ?, 'ok', ?)`,
    );
    let added = 0;
    db.transaction(() => {
      for (const secret of secrets) {
        const dup = db.prepare("SELECT id FROM provider_keys WHERE provider_id = ? AND secret = ?").get(
          providerId,
          encryptSecret(secret),
        );
        if (dup) continue;
        stmt.run(providerId, str(body["label"]) || null, encryptSecret(secret), num(body["weight"], 1), now());
        added += 1;
      }
    })();
    reply.send({ added, skipped: secrets.length - added });
  });

  app.patch<{ Params: { id: string } }>("/admin/api/keys/:id", async (request, reply) => {
    if (!guard(request, reply)) return;
    const body = (request.body ?? {}) as Record<string, unknown>;
    const current = db.prepare("SELECT * FROM provider_keys WHERE id = ?").get(request.params.id) as
      | ProviderKeyRow
      | undefined;
    if (!current) {
      reply.code(404).send({ error: "not found" });
      return;
    }
    const revive = bool(body["revive"], false);
    db.prepare(
      `UPDATE provider_keys SET label = ?, enabled = ?, weight = ?,
              state = CASE WHEN ? THEN 'ok' ELSE state END,
              cooldown_until = CASE WHEN ? THEN 0 ELSE cooldown_until END,
              strikes = CASE WHEN ? THEN 0 ELSE strikes END
        WHERE id = ?`,
    ).run(
      str(body["label"], current.label ?? "") || null,
      bool(body["enabled"], current.enabled === 1) ? 1 : 0,
      num(body["weight"], current.weight),
      revive ? 1 : 0,
      revive ? 1 : 0,
      revive ? 1 : 0,
      current.id,
    );
    reply.send({ ok: true });
  });

  app.delete<{ Params: { id: string } }>("/admin/api/keys/:id", async (request, reply) => {
    if (!guard(request, reply)) return;
    db.prepare("DELETE FROM provider_keys WHERE id = ?").run(request.params.id);
    reply.send({ ok: true });
  });

  app.post<{ Params: { id: string } }>("/admin/api/keys/:id/test", async (request, reply) => {
    if (!guard(request, reply)) return;
    const key = db.prepare("SELECT * FROM provider_keys WHERE id = ?").get(request.params.id) as
      | ProviderKeyRow
      | undefined;
    const provider = key
      ? (db.prepare("SELECT * FROM providers WHERE id = ?").get(key.provider_id) as ProviderRow | undefined)
      : undefined;
    if (!key || !provider) {
      reply.code(404).send({ error: "not found" });
      return;
    }
    const base = provider.base_url.replace(/\/+$/, "");
    const url = `${base}/v1/models`;
    const started = Date.now();
    const probe = new AbortController();
    const probeTimer = setTimeout(() => probe.abort(), 20_000);
    try {
      const res = await fetch(url, {
        headers: { authorization: `Bearer ${decryptSecret(key.secret)}`, "x-api-key": decryptSecret(key.secret) },
        signal: probe.signal,
      });
      const text = (await res.text()).slice(0, 400);
      clearTimeout(probeTimer);
      reply.send({ ok: res.ok, status: res.status, ms: Date.now() - started, body: text });
    } catch (err) {
      clearTimeout(probeTimer);
      reply.send({ ok: false, status: 0, ms: Date.now() - started, body: (err as Error).message });
    }
  });

  // ------------------------------------------------------------------ models
  app.get("/admin/api/models", async (request, reply) => {
    if (!guard(request, reply)) return;
    const rows = db
      .prepare(
        `SELECT m.*, p.name AS provider_name FROM models m
           LEFT JOIN providers p ON p.id = m.provider_id
          ORDER BY m.sort_order, m.public_name`,
      )
      .all();
    reply.send({ models: rows });
  });

  app.post("/admin/api/models", async (request, reply) => {
    if (!guard(request, reply)) return;
    const body = (request.body ?? {}) as Record<string, unknown>;
    const publicName = str(body["public_name"]).trim();
    const upstream = str(body["upstream_name"]).trim();
    const providerId = num(body["provider_id"]);
    if (!publicName || !upstream || !providerId) {
      reply.code(400).send({ error: "public_name, upstream_name and provider_id are required" });
      return;
    }
    try {
      const info = db
        .prepare(
          `INSERT INTO models (public_name, provider_id, upstream_name, enabled, context_len, max_output, description, sort_order, created_at)
           VALUES (?,?,?,1,?,?,?,?,?)`,
        )
        .run(
          publicName,
          providerId,
          upstream,
          num(body["context_len"]),
          num(body["max_output"]),
          str(body["description"]) || null,
          num(body["sort_order"]),
          now(),
        );
      reply.send({ id: info.lastInsertRowid });
    } catch (err) {
      reply.code(400).send({ error: (err as Error).message });
    }
  });

  app.patch<{ Params: { id: string } }>("/admin/api/models/:id", async (request, reply) => {
    if (!guard(request, reply)) return;
    const body = (request.body ?? {}) as Record<string, unknown>;
    const current = db.prepare("SELECT * FROM models WHERE id = ?").get(request.params.id) as
      | ModelRow
      | undefined;
    if (!current) {
      reply.code(404).send({ error: "not found" });
      return;
    }
    db.prepare(
      `UPDATE models SET public_name = ?, upstream_name = ?, provider_id = ?, enabled = ?,
              context_len = ?, max_output = ?, description = ?, sort_order = ? WHERE id = ?`,
    ).run(
      str(body["public_name"], current.public_name),
      str(body["upstream_name"], current.upstream_name),
      num(body["provider_id"], current.provider_id),
      bool(body["enabled"], current.enabled === 1) ? 1 : 0,
      num(body["context_len"], current.context_len),
      num(body["max_output"], current.max_output),
      str(body["description"], current.description ?? "") || null,
      num(body["sort_order"], current.sort_order),
      current.id,
    );
    reply.send({ ok: true });
  });

  app.delete<{ Params: { id: string } }>("/admin/api/models/:id", async (request, reply) => {
    if (!guard(request, reply)) return;
    db.prepare("DELETE FROM models WHERE id = ?").run(request.params.id);
    reply.send({ ok: true });
  });

  // ------------------------------------------------------------------- users
  app.get("/admin/api/users", async (request, reply) => {
    if (!guard(request, reply)) return;
    const rows = db.prepare("SELECT * FROM users ORDER BY id DESC LIMIT 500").all() as UserRow[];
    reply.send({
      users: rows.map((u) => ({
        id: u.id,
        tg_id: u.tg_id,
        tg_username: u.tg_username,
        label: u.label,
        key_prefix: u.key_prefix,
        status: u.status,
        quota_tokens: u.quota_tokens,
        used_tokens: u.used_tokens,
        rpm_limit: u.rpm_limit,
        note: u.note,
        created_at: u.created_at,
        last_seen_at: u.last_seen_at,
      })),
    });
  });

  app.post("/admin/api/users", async (request, reply) => {
    if (!guard(request, reply)) return;
    const body = (request.body ?? {}) as Record<string, unknown>;
    const tgId = num(body["tg_id"]) || null;
    const { user, apiKey } = createUser({
      tgId,
      label: str(body["label"]) || null,
      quotaTokens: num(body["quota_tokens"], 0),
      rpmLimit: num(body["rpm_limit"], 0),
      note: str(body["note"]) || null,
    });
    reply.send({ id: user.id, apiKey });
  });

  app.patch<{ Params: { id: string } }>("/admin/api/users/:id", async (request, reply) => {
    if (!guard(request, reply)) return;
    const body = (request.body ?? {}) as Record<string, unknown>;
    const current = db.prepare("SELECT * FROM users WHERE id = ?").get(request.params.id) as UserRow | undefined;
    if (!current) {
      reply.code(404).send({ error: "not found" });
      return;
    }
    db.prepare("UPDATE users SET status = ?, quota_tokens = ?, rpm_limit = ?, note = ?, label = ? WHERE id = ?").run(
      str(body["status"], current.status),
      num(body["quota_tokens"], current.quota_tokens),
      num(body["rpm_limit"], current.rpm_limit),
      str(body["note"], current.note ?? "") || null,
      str(body["label"], current.label ?? "") || null,
      current.id,
    );
    reply.send({ ok: true });
  });

  app.post<{ Params: { id: string } }>("/admin/api/users/:id/rotate", async (request, reply) => {
    if (!guard(request, reply)) return;
    const key = rotateKey(Number(request.params.id));
    if (!key) {
      reply.code(404).send({ error: "not found" });
      return;
    }
    reply.send({ apiKey: key });
  });

  app.get<{ Params: { id: string } }>("/admin/api/users/:id/key", async (request, reply) => {
    if (!guard(request, reply)) return;
    const user = db.prepare("SELECT * FROM users WHERE id = ?").get(request.params.id) as UserRow | undefined;
    if (!user) {
      reply.code(404).send({ error: "not found" });
      return;
    }
    reply.send({ apiKey: revealKey(user) });
  });

  app.delete<{ Params: { id: string } }>("/admin/api/users/:id", async (request, reply) => {
    if (!guard(request, reply)) return;
    db.prepare("DELETE FROM users WHERE id = ?").run(request.params.id);
    reply.send({ ok: true });
  });

  app.post<{ Params: { id: string } }>("/admin/api/providers/:id/import-models", async (request, reply) => {
    if (!guard(request, reply)) return;
    const providerId = Number(request.params.id);
    const provider = db.prepare("SELECT * FROM providers WHERE id = ?").get(providerId) as ProviderRow | undefined;
    if (!provider) {
      reply.code(404).send({ error: "not found" });
      return;
    }
    const body = (request.body ?? {}) as Record<string, unknown>;
    const only = str(body["only"]).trim().toLowerCase();
    let secret = str(body["key"]).trim();
    if (!secret) {
      const key = db
        .prepare(
          "SELECT * FROM provider_keys WHERE provider_id = ? AND enabled = 1 AND state != 'dead' ORDER BY weight DESC, id ASC LIMIT 1",
        )
        .get(providerId) as ProviderKeyRow | undefined;
      if (!key) {
        reply.code(400).send({ error: "no usable key on this provider - add one first" });
        return;
      }
      secret = decryptSecret(key.secret);
    }
    const base = provider.base_url.replace(/\/+$/, "");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    let payload: { data?: { id?: string }[]; models?: { id?: string; name?: string }[] };
    try {
      const res = await fetch(`${base}/v1/models`, {
        headers: { authorization: `Bearer ${secret}`, "x-api-key": secret, accept: "application/json" },
        signal: controller.signal,
      });
      if (!res.ok) {
        clearTimeout(timer);
        reply.code(502).send({ error: `upstream ${res.status}: ${(await res.text()).slice(0, 300)}` });
        return;
      }
      payload = (await res.json()) as typeof payload;
    } catch (err) {
      clearTimeout(timer);
      reply.code(502).send({ error: (err as Error).message });
      return;
    }
    clearTimeout(timer);
    const list = payload.data ?? payload.models ?? [];
    const upsert = db.prepare(
      `INSERT INTO models (public_name, provider_id, upstream_name, enabled, context_len, max_output, description, sort_order, created_at)
       VALUES (?, ?, ?, 1, 0, 0, ?, 0, ?)
       ON CONFLICT(public_name) DO UPDATE SET upstream_name = excluded.upstream_name`,
    );
    let imported = 0;
    let skipped = 0;
    db.transaction(() => {
      for (const item of list) {
        const id = String(item.id ?? (item as { name?: string }).name ?? "").replace(/^models\//, "");
        if (!id) continue;
        if (only && !id.toLowerCase().includes(only)) {
          skipped += 1;
          continue;
        }
        upsert.run(id, providerId, id, `imported from ${provider.name}`, now());
        imported += 1;
      }
    })();
    reply.send({ imported, skipped, total: list.length });
  });

  // -------------------------------------------------------------------- logs
  app.get<{ Querystring: { limit?: string; user_id?: string; model?: string; only_errors?: string } }>(
    "/admin/api/logs",
    async (request, reply) => {
      if (!guard(request, reply)) return;
      const limit = Math.min(num(request.query.limit, 200), 1000);
      const where: string[] = [];
      const params: unknown[] = [];
      if (request.query.user_id) {
        where.push("user_id = ?");
        params.push(num(request.query.user_id));
      }
      if (request.query.model) {
        where.push("model = ?");
        params.push(request.query.model);
      }
      if (request.query.only_errors === "1") where.push("status >= 400");
      const sql = `SELECT * FROM request_logs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`;
      reply.send({ logs: db.prepare(sql).all(...params, limit) });
    },
  );

  // ---------------------------------------------------------------- settings
  app.get("/admin/api/settings", async (request, reply) => {
    if (!guard(request, reply)) return;
    const out: Record<string, string> = {};
    for (const [key, fallback] of Object.entries(SETTING_DEFAULTS)) {
      out[key] = getSetting(key) ?? fallback;
    }
    reply.send({
      settings: out,
      info: {
        publicBaseUrl: config.publicBaseUrl,
        dataDir: config.dataDir,
        botEnabled: Boolean(config.tgBotToken),
        adminTgIds: config.adminTgIds,
        logRetentionDays: config.logRetentionDays,
      },
    });
  });

  app.patch("/admin/api/settings", async (request, reply) => {
    if (!guard(request, reply)) return;
    const body = (request.body ?? {}) as Record<string, unknown>;
    let changed = 0;
    for (const key of Object.keys(SETTING_DEFAULTS)) {
      if (!(key in body)) continue;
      setSetting(key, str(body[key]));
      changed += 1;
    }
    reply.send({ ok: true, changed });
  });

  app.post("/admin/api/maintenance/prune", async (request, reply) => {
    if (!guard(request, reply)) return;
    reply.send({ removed: pruneLogs() });
  });
}

function safeHint(encrypted: string): string {
  try {
    const plain = decryptSecret(encrypted);
    return plain.length <= 8 ? "***" : `${plain.slice(0, 4)}…${plain.slice(-4)}`;
  } catch {
    return "unreadable";
  }
}
