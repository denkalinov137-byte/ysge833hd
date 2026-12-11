import { Bot } from "grammy";
import { config } from "./config.js";
import { db, getSetting, now, type UserRow } from "./db.js";
import { createUser, findUserByTg, revealKey, rotateKey } from "./auth.js";

const esc = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const isAdmin = (tgId: number | undefined): boolean =>
  typeof tgId === "number" && config.adminTgIds.includes(tgId);

function modelsList(): string {
  const rows = db
    .prepare(
      `SELECT m.public_name, m.context_len FROM models m JOIN providers p ON p.id = m.provider_id
        WHERE m.enabled = 1 AND p.enabled = 1 ORDER BY m.sort_order, m.public_name`,
    )
    .all() as { public_name: string; context_len: number }[];
  if (rows.length === 0) return "Моделей пока нет — админ ещё не добавил.";
  return rows.map((r) => `• <code>${esc(r.public_name)}</code>`).join("\n");
}

function usage(user: UserRow): string {
  const quota = user.quota_tokens > 0 ? `${user.used_tokens} / ${user.quota_tokens}` : `${user.used_tokens} (безлимит)`;
  return `Токенов использовано: <b>${quota}</b>\nЛимит запросов: ${user.rpm_limit ? user.rpm_limit + "/мин" : "безлимит"}`;
}

function welcome(user: UserRow, apiKey: string): string {
  const site = getSetting("site_name") || "MargyGate";
  const greet = getSetting("welcome_text");
  return [
    greet ? esc(greet) : "",
    greet ? "" : "",
    `<b>${esc(site)}</b> — доступ к моделям по одному ключу.`,
    "",
    "Твой ключ:",
    `<code>${esc(apiKey)}</code>`,
    "",
    "Base URL:",
    `<code>${esc(config.publicBaseUrl)}/v1</code>`,
    "",
    usage(user),
    "",
    "Команды: /key — ключ, /models — модели, /stats — расход, /revoke — перевыпустить ключ.",
    "",
    "Пример (OpenAI SDK):",
    `<pre>base_url="${esc(config.publicBaseUrl)}/v1"
api_key="${esc(apiKey.slice(0, 12))}…"</pre>`,
  ].join("\n");
}

export function startBot(): void {
  if (!config.tgBotToken) {
    console.log("[margygate] TG_BOT_TOKEN is empty, bot not started.");
    return;
  }
  const bot = new Bot(config.tgBotToken);

  const getUser = (ctx: { from?: { id: number; username?: string } }): UserRow | null => {
    if (!ctx.from) return null;
    const existing = findUserByTg(ctx.from.id);
    if (existing) return existing;
    const { user } = createUser({
      tgId: ctx.from.id,
      tgUsername: ctx.from.username ?? null,
      label: ctx.from.username ?? String(ctx.from.id),
    });
    return user;
  };

  bot.command("start", async (ctx) => {
    const user = getUser(ctx);
    if (!user) return;
    const apiKey = revealKey(user);
    await ctx.reply(welcome(user, apiKey), { parse_mode: "HTML", link_preview_options: { is_disabled: true } });
    if (isAdmin(ctx.from?.id)) {
      await ctx.reply("Ты админ. Команды: /users, /grant &lt;tg_id&gt; &lt;tokens&gt;, /ban &lt;tg_id&gt;, /broadcast &lt;текст&gt;", {
        parse_mode: "HTML",
      });
    }
  });

  bot.command("key", async (ctx) => {
    const user = getUser(ctx);
    if (!user) return;
    await ctx.reply(`<code>${esc(revealKey(user))}</code>`, { parse_mode: "HTML" });
  });

  bot.command("models", async (ctx) => {
    await ctx.reply(modelsList(), { parse_mode: "HTML" });
  });

  bot.command("stats", async (ctx) => {
    const user = getUser(ctx);
    if (!user) return;
    const since = now() - 86_400_000;
    const agg = db
      .prepare(
        "SELECT COUNT(*) AS n, COALESCE(SUM(total_tokens),0) AS t FROM request_logs WHERE user_id = ? AND ts >= ?",
      )
      .get(user.id, since) as { n: number; t: number };
    await ctx.reply(
      `${usage(user)}\n\nЗа сутки: <b>${agg.n}</b> запросов, <b>${agg.t}</b> токенов.`,
      { parse_mode: "HTML" },
    );
  });

  bot.command("revoke", async (ctx) => {
    const user = getUser(ctx);
    if (!user) return;
    const key = rotateKey(user.id);
    if (!key) return;
    await ctx.reply(
      `Старый ключ больше не работает.\n\nНовый:\n<code>${esc(key)}</code>\n\nBase URL: <code>${esc(config.publicBaseUrl)}/v1</code>`,
      { parse_mode: "HTML" },
    );
  });

  bot.command("help", async (ctx) => {
    await ctx.reply(
      "/key — показать ключ\n/models — список моделей\n/stats — расход\n/revoke — перевыпустить ключ",
    );
  });

  // ------------------------------------------------------------------ admin
  bot.command("users", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return;
    const rows = db.prepare("SELECT * FROM users ORDER BY id DESC LIMIT 30").all() as UserRow[];
    const text = rows
      .map(
        (u) =>
          `${u.id}. ${esc(u.tg_username ?? "—")} ${u.tg_id ?? ""} · ${u.status} · ${u.used_tokens}${u.quota_tokens ? "/" + u.quota_tokens : ""}`,
      )
      .join("\n");
    await ctx.reply(text || "Пусто.", { parse_mode: "HTML" });
  });

  bot.command("grant", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return;
    const [, tgId, tokens] = (ctx.match ?? "").split(/\s+/);
    const id = Number(tgId);
    const quota = Number(tokens);
    if (!Number.isFinite(id) || !Number.isFinite(quota)) {
      await ctx.reply("Использование: /grant <tg_id> <tokens>  (0 = безлимит)");
      return;
    }
    const res = db.prepare("UPDATE users SET quota_tokens = ? WHERE tg_id = ?").run(quota, id);
    await ctx.reply(res.changes ? `Квота обновлена: ${tgId} → ${quota}` : "Юзер не найден.");
  });

  bot.command("ban", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return;
    const id = Number((ctx.match ?? "").trim());
    if (!Number.isFinite(id)) {
      await ctx.reply("Использование: /ban <tg_id>");
      return;
    }
    const user = findUserByTg(id);
    if (!user) {
      await ctx.reply("Юзер не найден.");
      return;
    }
    const next = user.status === "active" ? "banned" : "active";
    db.prepare("UPDATE users SET status = ? WHERE id = ?").run(next, user.id);
    await ctx.reply(`Статус: ${next}`);
  });

  bot.command("broadcast", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return;
    const text = (ctx.match ?? "").trim();
    if (!text) {
      await ctx.reply("Использование: /broadcast <текст>");
      return;
    }
    const ids = db
      .prepare("SELECT tg_id FROM users WHERE tg_id IS NOT NULL AND status = 'active'")
      .all() as { tg_id: number }[];
    let sent = 0;
    for (const row of ids) {
      try {
        await bot.api.sendMessage(row.tg_id, text);
        sent += 1;
      } catch {
        /* user blocked the bot - ignore */
      }
    }
    await ctx.reply(`Отправлено: ${sent} из ${ids.length}`);
  });

  bot.catch((err) => {
    console.error("[margygate:bot]", err.error);
  });

  bot.start({ onStart: (info) => console.log(`[margygate:bot] @${info.username} is running`) });
}

startBot();
