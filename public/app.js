"use strict";

/* ---------------------------------------------------------------- helpers */
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e4 ? (n / 1e3).toFixed(0) + "k" : n >= 1e3 ? (n / 1e3).toFixed(1) + "k" : String(n ?? 0));
const when = (ts) => {
  if (!ts) return "—";
  const d = Date.now() - ts;
  if (d < 60e3) return "только что";
  if (d < 3600e3) return Math.round(d / 60e3) + " мин";
  if (d < 86400e3) return Math.round(d / 3600e3) + " ч";
  if (d < 30 * 86400e3) return Math.round(d / 86400e3) + " дн";
  return new Date(ts).toLocaleDateString("ru-RU");
};
const dateOnly = (ts) => (ts ? new Date(ts).toLocaleDateString("ru-RU", { day: "2-digit", month: "short", year: "numeric" }) : "—");

const state = { tab: "overview", providers: [], models: [], settings: {}, info: {}, logs: [] };

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.remove("show"), 2800);
}

async function api(path, method = "GET", body) {
  const res = await fetch("/admin/api" + path, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== "/login") { showLogin(); throw new Error("нужен вход"); }
  if (!res.ok) {
    const raw = data.error || res.statusText;
    throw new Error(
      raw === "wrong password"
        ? "Пароль не совпадает. Сверь ADMIN_PASSWORD в Cloudflare → Settings → Variables and secrets"
        : raw === "no password configured"
          ? "ADMIN_PASSWORD вообще не виден воркеру — проверь /healthz (adminConfigured) и что секрет сохранён"
          : raw === "unauthorized"
            ? "Сессия истекла, войди заново"
            : raw,
    );
  }
  return data;
}

const showLogin = () => { $("#app").classList.add("hidden"); $("#login").classList.remove("hidden"); };
const showApp = () => { $("#login").classList.add("hidden"); $("#app").classList.remove("hidden"); };

/* ------------------------------------------------------------------ modal */
function fieldHtml(f) {
  const v = f.value ?? "";
  if (f.type === "checkbox") {
    return `<label style="display:flex;align-items:center;gap:8px;text-transform:none;letter-spacing:0;font-size:13.5px;color:var(--fg)">
      <input type="checkbox" name="${f.name}" style="width:auto" ${v ? "checked" : ""} />${esc(f.label)}</label>`;
  }
  if (f.type === "select") {
    return `<label>${esc(f.label)}</label><select name="${f.name}">${
      (f.options || []).map((o) => `<option value="${esc(o.value)}" ${String(o.value) === String(v) ? "selected" : ""}>${esc(o.label)}</option>`).join("")
    }</select>`;
  }
  if (f.type === "textarea") {
    return `<label>${esc(f.label)}</label><textarea name="${f.name}" rows="${f.rows || 3}" placeholder="${esc(f.placeholder || "")}">${esc(v)}</textarea>`;
  }
  return `<label>${esc(f.label)}</label><input name="${f.name}" type="${f.type || "text"}" value="${esc(v)}" placeholder="${esc(f.placeholder || "")}" ${f.step ? `step="${f.step}"` : ""} />`;
}

function modal(title, fields, onSave, hint) {
  const backdrop = document.createElement("div");
  backdrop.className = "backdrop";
  backdrop.innerHTML = `<form class="modal">
    <h3>${esc(title)}</h3>
    ${hint ? `<p class="hint" style="margin:0 0 6px">${esc(hint)}</p>` : ""}
    ${fields.map(fieldHtml).join("")}
    <div class="actions">
      <button class="btn" type="submit">Сохранить</button>
      <button class="btn ghost" type="button" data-close>Отмена</button>
    </div>
  </form>`;
  const form = backdrop.querySelector("form");
  backdrop.querySelector("[data-close]").onclick = () => backdrop.remove();
  backdrop.onclick = (e) => { if (e.target === backdrop) backdrop.remove(); };
  form.onsubmit = async (e) => {
    e.preventDefault();
    const data = {};
    for (const f of fields) {
      const input = form.elements[f.name];
      data[f.name] = f.type === "checkbox" ? input.checked : input.value;
    }
    try { await onSave(data); backdrop.remove(); } catch (err) { toast(err.message); }
  };
  document.body.appendChild(backdrop);
  const first = form.querySelector("input,select,textarea");
  if (first) first.focus();
}

/* ------------------------------------------------------------------- tabs */
const TABS = [
  ["overview", "Обзор"],
  ["providers", "Провайдеры"],
  ["models", "Модели"],
  ["users", "Юзеры"],
  ["logs", "Логи"],
  ["settings", "Настройки"],
];

function renderTabs() {
  $("#tabs").innerHTML = TABS.map(([id, label]) => `<div class="tab ${id === state.tab ? "on" : ""}" data-tab="${id}">${label}</div>`).join("");
}

async function render() {
  renderTabs();
  const view = $("#view");
  view.innerHTML = `<div class="card dim">Загрузка…</div>`;
  try {
    if (state.tab === "overview") await viewOverview(view);
    else if (state.tab === "providers") await viewProviders(view);
    else if (state.tab === "models") await viewModels(view);
    else if (state.tab === "users") await viewUsers(view);
    else if (state.tab === "logs") await viewLogs(view);
    else if (state.tab === "settings") await viewSettings(view);
  } catch (e) {
    if (e.message !== "нужен вход") view.innerHTML = `<div class="card">Ошибка: ${esc(e.message)}</div>`;
  }
}

function refresh() { render(); toast("Обновлено"); }

/* --------------------------------------------------------------- overview */
function sparkline(series) {
  const max = Math.max(1, ...series.map((s) => s.requests));
  if (!series.length) return "";
  return `<div class="spark">${series.map((s) =>
    `<i style="height:${Math.max(3, (s.requests / max) * 34)}px" title="${s.requests} запросов"></i>`).join("")}</div>`;
}

/* ---------------------------------------------------------------- cache */
function cacheRows(c) {
  if (!c) return `<div class="empty">нет данных</div>`;
  const g = c.gateway || {};
  const p = c.prompt || {};
  const line = (title, hint, value, rate) => `
    <div style="display:flex;justify-content:space-between;gap:10px;padding:7px 0;border-bottom:1px solid var(--line)">
      <div><div style="font-weight:600;font-size:13.5px">${title}</div><div class="meta">${hint}</div></div>
      <div style="text-align:right"><div style="font-weight:600">${value}</div><div class="meta">${rate}%</div></div>
    </div>`;
  return line("Наш кэш", "готовый ответ без обращения к модели", fmt(g.hits || 0) + " из " + fmt(g.requests || 0), g.rate || 0)
    + line("Кэш провайдера", "совпал префикс промпта, ответ всё равно генерился", fmt(p.saved || 0) + " ток.", p.rate || 0)
    + `<p class="meta" style="margin:8px 0 0">Первый экономит время и квоту целиком, второй — только входные токены.</p>`;
}

async function viewOverview(view) {
  const [d, prov, errs] = await Promise.all([
    api("/overview"),
    api("/providers").catch(() => ({ providers: [] })),
    api("/logs?only_errors=1&limit=6").catch(() => ({ logs: [] })),
  ]);
  state.providers = prov.providers;
  const u = d.usage || {};
  const totalKeys = state.providers.reduce((n, p) => n + p.keys.length, 0);
  const badKeys = state.providers.reduce((n, p) => n + p.keys.filter((k) => k.state !== "ok").length, 0);

  view.innerHTML = `
    <div class="grid g4" style="margin-bottom:12px">
      <div class="stat"><div class="k">Запросов 24ч</div><div class="v">${fmt(u.requests)}</div>
        <div class="s">${d.errors ? d.errors + " с ошибкой" : "без ошибок"}</div></div>
      <div class="stat"><div class="k">Токенов 24ч</div><div class="v">${fmt(u.tokens)}</div>
        <div class="s">всего ${fmt(d.totals.used)}</div></div>
      <div class="stat"><div class="k">Задержка</div><div class="v">${Math.round(u.latency || 0)}<span class="small dim"> мс</span></div>
        <div class="s">средняя</div></div>
      <div class="stat"><div class="k">Ключи</div><div class="v">${totalKeys}<span class="small dim"> шт</span></div>
        <div class="s" style="color:${badKeys ? "var(--warn)" : "var(--ok)"}">${badKeys ? badKeys + " не в строю" : "все живые"}</div></div>
    </div>

    <div class="card flat">
      <div class="cardhead"><h2>Кэш</h2><span class="meta">за 24 часа</span></div>
      ${cacheRows(d.cache)}
    </div>

    <div class="card">
      <div class="cardhead"><h2>Запросы по часам</h2><span class="meta">24 часа</span></div>
      ${sparkline(d.series || [])}
      <p class="meta" style="margin:8px 0 0">Юзеров: ${d.totals.n} · моделей: ${state.models.length || "—"}</p>
    </div>

    <div class="grid g2">
      <div class="card flat">
        <div class="cardhead"><h2>Провайдеры</h2></div>
        ${state.providers.length ? state.providers.map((p) => {
          const ok = p.keys.filter((k) => k.state === "ok").length;
          return `<div style="display:flex;justify-content:space-between;gap:8px;padding:7px 0;border-bottom:1px solid var(--line)">
            <div><div style="font-weight:600;font-size:13.5px">${esc(p.name)}</div>
              <div class="meta">${p.keys.length} ключей · ${ok} живых</div></div>
            <span class="pill ${p.enabled ? (ok ? "ok" : "warn") : "off"}">${p.enabled ? (ok ? "работает" : "нет ключей") : "выкл"}</span>
          </div>`;
        }).join("") : `<div class="empty">Провайдеров нет</div>`}
      </div>
      <div class="card flat">
        <div class="cardhead"><h2>Топ моделей</h2></div>
        ${(d.topModels || []).length ? d.topModels.map((m) => `
          <div style="display:flex;justify-content:space-between;gap:8px;padding:7px 0;border-bottom:1px solid var(--line)">
            <span class="mono">${esc(m.model)}</span><span class="meta">${fmt(m.requests)} зап · ${fmt(m.tokens)} ток</span>
          </div>`).join("") : `<div class="empty">Пока пусто</div>`}
      </div>
    </div>

    <div class="card">
      <div class="cardhead"><h2>Последние ошибки</h2>
        <button class="btn ghost sm" data-act="openLogs">все логи</button></div>
      ${errs.logs.length ? `<div class="scroll"><table>
        <tr><th>Время</th><th>Модель</th><th>Код</th><th>Ошибка</th></tr>
        ${errs.logs.map((l) => `<tr><td class="meta">${when(l.ts)}</td>
          <td class="mono">${esc(l.model || "—")}</td>
          <td style="color:var(--bad)">${l.status}</td>
          <td class="meta" style="max-width:220px">${esc((l.error || "").slice(0, 90))}</td></tr>`).join("")}
      </table></div>` : `<div class="empty">Ошибок нет</div>`}
    </div>`;
}

/* -------------------------------------------------------------- providers */
const keyState = (k) => {
  if (!k.enabled) return `<span class="pill off">выкл</span>`;
  if (k.state === "ok") return `<span class="pill ok">ok</span>`;
  if (k.state === "dead") return `<span class="pill bad">мёртв</span>`;
  return `<span class="pill warn">кулдаун ${k.cooldown_until > Date.now() ? Math.max(1, Math.round((k.cooldown_until - Date.now()) / 60000)) + "м" : ""}</span>`;
};

function keyRow(k) {
  return `<tr>
    <td><div class="mono">${esc(k.hint)}</div>
      <div class="meta">${esc(k.label || "без метки")}</div></td>
    <td>${keyState(k)}</td>
    <td class="small dim">${k.success_count} ok<br>${k.error_count} err<br>вес ${k.weight}</td>
    <td class="meta">${k.last_used_at ? when(k.last_used_at) : "никогда"}<div class="small" style="color:var(--dim2)">с ${dateOnly(k.created_at)}</div></td>
    <td><div class="actions" style="margin:0">
      <button class="btn ghost sm" data-act="testKey" data-id="${k.id}">Тест</button>
      <button class="btn ghost sm" data-act="editKey" data-id="${k.id}" data-provider="${k.provider_id}">⚙</button>
      <button class="btn ghost sm" data-act="reviveKey" data-id="${k.id}">↻</button>
      <button class="btn danger sm" data-act="delKey" data-id="${k.id}">✕</button>
    </div></td></tr>`;
}

async function viewProviders(view) {
  const [d, m] = await Promise.all([api("/providers"), api("/models").catch(() => ({ models: [] }))]);
  state.providers = d.providers;
  state.models = m.models;
  const modelCount = (pid) => state.models.filter((x) => x.provider_id === pid).length;

  view.innerHTML = `
    <details class="card flat">
      <summary>+ Добавить провайдера (API)</summary>
      <form id="providerForm">
        <div class="inline">
          <div><label>Название</label><input name="name" placeholder="TokenRouter" required></div>
          <div><label>Slug</label><input name="slug" placeholder="tokenrouter"></div>
        </div>
        <label>Base URL — без /v1</label>
        <input name="base_url" placeholder="https://api.tokenrouter.com" required>
        <div class="inline">
          <div><label>Протоколы</label><input name="protocols" value="openai,claude,gemini"></div>
          <div><label>Заметка</label><input name="note" placeholder="необязательно"></div>
        </div>
        <div class="hint">Протоколы: какие форматы понимает этот API — openai, claude, gemini (через запятую).</div>
        <div class="actions"><button class="btn">Добавить</button></div>
      </form>
    </details>

    ${state.providers.length ? "" : `<div class="card"><div class="empty">Провайдеров пока нет.<br>Начни с TokenRouter: <span class="mono">https://api.tokenrouter.com</span></div></div>`}

    ${state.providers.map((p) => `
      <div class="card">
        <div class="prov">
          <div class="head">
            <div style="flex:1;min-width:0">
              <div class="name">${esc(p.name)} ${p.enabled ? "" : '<span class="pill off">выключен</span>'}</div>
              <div class="url">${esc(p.base_url)}</div>
              <div class="chips">
                ${p.protocols.split(",").map((x) => `<span class="chip">${esc(x.trim())}</span>`).join("")}
                <span class="chip">${p.keys.length} ключей</span>
                <span class="chip">${modelCount(p.id)} моделей</span>
              </div>
              <div class="meta" style="margin-top:6px">добавлен ${dateOnly(p.created_at)}${p.note ? " · " + esc(p.note) : ""}</div>
            </div>
          </div>
          <div class="actions">
            <button class="btn ghost sm" data-act="editProvider" data-id="${p.id}">⚙ Настройки</button>
            <button class="btn ghost sm" data-act="addKeys" data-id="${p.id}">+ Ключи</button>
            <button class="btn ghost sm" data-act="importModels" data-id="${p.id}">Импорт моделей</button>
            <button class="btn ghost sm" data-act="toggleProvider" data-id="${p.id}" data-on="${p.enabled}">${p.enabled ? "Выключить" : "Включить"}</button>
            <button class="btn danger sm" data-act="delProvider" data-id="${p.id}" data-name="${esc(p.name)}">Удалить</button>
          </div>
        </div>
        <div class="scroll">
          <table>
            <tr><th>Ключ</th><th>Статус</th><th>Счёт</th><th>Использован</th><th></th></tr>
            ${p.keys.length ? p.keys.map((k) => keyRow({ ...k, provider_id: p.id })).join("") : `<tr><td colspan="5"><div class="empty">Нет ключей — добавь, иначе модели не работают</div></td></tr>`}
          </table>
        </div>
      </div>`).join("")}`;
}

/* ----------------------------------------------------------------- models */
function modelRows(list) {
  if (!list.length) return `<tr><td colspan="5"><div class="empty">Моделей нет</div></td></tr>`;
  return list.map((x) => `<tr>
    <td><span class="mono">${esc(x.public_name)}</span></td>
    <td class="mono dim">${esc(x.upstream_name)}</td>
    <td class="small dim">${esc(x.provider_name || "—")}</td>
    <td class="small dim">${x.context_len ? fmt(x.context_len) : "—"}</td>
    <td><div class="actions" style="margin:0">
      <button class="btn ghost sm" data-act="toggleModel" data-id="${x.id}" data-on="${x.enabled}">${x.enabled ? "вкл" : "выкл"}</button>
      <button class="btn ghost sm" data-act="editModel" data-id="${x.id}">⚙</button>
      <button class="btn danger sm" data-act="delModel" data-id="${x.id}">✕</button>
    </div></td></tr>`).join("");
}

async function viewModels(view) {
  const [m, p] = await Promise.all([api("/models"), api("/providers")]);
  state.models = m.models;
  state.providers = p.providers;
  const opts = state.providers.map((x) => `<option value="${x.id}">${esc(x.name)}</option>`).join("");

  view.innerHTML = `
    <div class="card" style="padding:11px 13px">
      <input id="modelSearch" placeholder="Поиск по имени модели…" />
    </div>
    <details class="card flat">
      <summary>+ Добавить модель вручную</summary>
      <form id="modelForm">
        <div class="inline">
          <div><label>Имя для клиентов</label><input name="public_name" placeholder="gpt-5-free" required></div>
          <div><label>Имя у провайдера</label><input name="upstream_name" placeholder="gpt-5" required></div>
        </div>
        <div class="inline">
          <div><label>Провайдер</label><select name="provider_id">${opts}</select></div>
          <div><label>Контекст</label><input name="context_len" type="number" placeholder="128000"></div>
          <div><label>Макс. выход</label><input name="max_output" type="number" placeholder="8192"></div>
        </div>
        <div class="actions"><button class="btn">Добавить</button></div>
      </form>
    </details>
    <div class="card">
      <div class="cardhead"><h2>Модели</h2><span class="meta" id="modelCount">${state.models.length}</span></div>
      <div class="scroll"><table>
        <tr><th>Имя</th><th>Апстрим</th><th>Провайдер</th><th>Контекст</th><th></th></tr>
        <tbody id="modelTable">${modelRows(state.models)}</tbody>
      </table></div>
    </div>`;

  const input = $("#modelSearch");
  input.oninput = () => {
    const q = input.value.trim().toLowerCase();
    const list = state.models.filter((x) => x.public_name.toLowerCase().includes(q) || x.upstream_name.toLowerCase().includes(q));
    $("#modelTable").innerHTML = modelRows(list);
    $("#modelCount").textContent = `${list.length} из ${state.models.length}`;
  };
}

/* ------------------------------------------------------------------ users */
function quotaBar(u) {
  if (!u.quota_tokens) return `<span class="meta">${fmt(u.used_tokens)} · ∞</span>`;
  const pct = Math.min(100, Math.round((u.used_tokens / u.quota_tokens) * 100));
  const cls = pct > 90 ? "bad" : pct > 70 ? "warn" : "";
  return `<span class="small">${fmt(u.used_tokens)} / ${fmt(u.quota_tokens)}</span><div class="bar ${cls}"><i style="width:${pct}%"></i></div>`;
}

function userRows(list) {
  if (!list.length) return `<tr><td colspan="5"><div class="empty">Юзеров нет</div></td></tr>`;
  return list.map((u) => `<tr>
    <td>${u.id}<div class="meta">${esc(u.label || "")}${u.login ? " · " + esc(u.login) : ""}${u.tg_id ? " · tg " + u.tg_id : " · бот не привязан"}</div></td>
    <td class="mono">${esc(u.key_prefix)}…</td>
    <td>${u.status === "active" ? '<span class="pill ok">active</span>' : '<span class="pill bad">бан</span>'}</td>
    <td>${quotaBar(u)}${u.daily_tokens ? `<div class="meta">в сутки ${fmt(u.daily_tokens)}</div>` : ""}</td>
    <td class="meta">${when(u.last_seen_at)}</td>
    <td><div class="actions" style="margin:0">
      <button class="btn ghost sm" data-act="showKey" data-id="${u.id}">Ключ</button>
      <button class="btn ghost sm" data-act="rotate" data-id="${u.id}">Сменить</button>
      <button class="btn ghost sm" data-act="resetPassword" data-id="${u.id}">Пароль</button>
      ${u.tg_id ? `<button class="btn ghost sm" data-act="unlink" data-id="${u.id}">Отвязать TG</button>` : ""}
      <button class="btn ghost sm" data-act="ban" data-id="${u.id}" data-status="${u.status}">${u.status === "active" ? "Бан" : "Разбан"}</button>
      <button class="btn danger sm" data-act="delUser" data-id="${u.id}">✕</button>
    </div></td></tr>`).join("");
}

async function viewUsers(view) {
  const d = await api("/users");
  state.users = d.users;
  view.innerHTML = `
    <div class="card" style="padding:11px 13px">
      <input id="userSearch" placeholder="Поиск по метке, tg id или ключу…" />
    </div>
    <div class="card flat">
      <div class="cardhead"><h2>Новый юзер</h2></div>
      <form id="userForm">
        <div class="inline">
          <div><label>Логин в боте</label><input name="login" placeholder="авто" autocomplete="off" autocapitalize="off" spellcheck="false"></div>
          <div><label>Пароль</label><input name="password" placeholder="авто, 8+ символов" autocomplete="new-password"></div>
        </div>
        <div class="inline">
          <div><label>Telegram ID (необязательно)</label><input name="tg_id" placeholder="123456789"></div>
          <div><label>Метка</label><input name="label" placeholder="вася"></div>
        </div>
        <div class="inline">
          <div><label>Квота токенов (0 = ∞)</label><input name="quota_tokens" type="number" value="0"></div>
          <div><label>Токенов в сутки (0 = ∞)</label><input name="daily_tokens" type="number" value="0"></div>
          <div><label>RPM (0 = ∞)</label><input name="rpm_limit" type="number" value="20"></div>
        </div>
        <div class="actions"><button class="btn">Создать доступ</button></div>
      </form>
    </div>
    <div class="card">
      <div class="cardhead"><h2>Пользователи</h2><span class="meta" id="userCount">${d.users.length}</span></div>
      <div class="scroll"><table>
        <tr><th>#</th><th>Ключ</th><th>Статус</th><th>Токены</th><th>Был</th><th></th></tr>
        <tbody id="userTable">${userRows(d.users)}</tbody>
      </table></div>
    </div>`;
  const input = $("#userSearch");
  input.oninput = () => {
    const q = input.value.trim().toLowerCase();
    const list = state.users.filter((u) =>
      String(u.id).includes(q) || (u.label || "").toLowerCase().includes(q) ||
      String(u.tg_id || "").includes(q) || u.key_prefix.toLowerCase().includes(q));
    $("#userTable").innerHTML = userRows(list);
    $("#userCount").textContent = `${list.length} из ${state.users.length}`;
  };
}

/* ------------------------------------------------------------------- logs */
async function viewLogs(view, filters) {
  const f = filters || state.logFilters || { only_errors: false, limit: "150", model: "", provider_id: "", user_id: "", status: "", hours: "", min_ms: "" };
  state.logFilters = f;
  const qs = new URLSearchParams({ limit: f.limit });
  for (const [key, value] of Object.entries(f)) {
    if (key === "limit" || !value) continue;
    if (key === "only_errors") { if (value) qs.set("only_errors", "1"); continue; }
    qs.set(key, value);
  }
  if (!state.providers || !state.providers.length) {
    state.providers = (await api("/providers").catch(() => ({ providers: [] }))).providers || [];
  }
  const d = await api("/logs?" + qs.toString());
  state.logs = d.logs || [];
  const sum = d.summary || {};
  const rows = state.logs;
  const providers = (state.providers || []);
  const provName = (id) => (providers.find((p) => p.id === id) || {}).name || (id ? "p" + id : "—");
  const statusPill = (st) => st < 300 ? `<span class="pill ok">${st}</span>`
    : st < 500 ? `<span class="pill warn">${st}</span>` : `<span class="pill bad">${st}</span>`;
  const msColor = (ms) => ms >= 60000 ? "var(--bad)" : ms >= 20000 ? "var(--warn)" : "var(--fg)";

  view.innerHTML = `
    <div class="card flat">
      <div class="inline" style="align-items:flex-end">
        <div style="flex:2"><label>Модель</label><input id="logModel" value="${esc(f.model || "")}" placeholder="любая" list="logModels">
          <datalist id="logModels">${[...new Set(rows.map((l) => l.model).filter(Boolean))].map((m) => `<option value="${esc(m)}">`).join("")}</datalist></div>
        <div style="flex:1"><label>Провайдер</label><select id="logProvider">
          <option value="">все</option>
          ${providers.map((p) => `<option value="${p.id}" ${String(f.provider_id) === String(p.id) ? "selected" : ""}>${esc(p.name)}</option>`).join("")}
        </select></div>
        <div style="flex:1"><label>Юзер</label><input id="logUser" value="${esc(f.user_id || "")}" placeholder="id"></div>
      </div>
      <div class="inline" style="align-items:flex-end">
        <div style="flex:1"><label>Статус</label><select id="logStatus">
          ${[["", "все"], ["ok", "только 200"], ["4xx", "ошибки клиента"], ["5xx", "ошибки сервера"]].map(([v, t]) => `<option value="${v}" ${f.status === v ? "selected" : ""}>${t}</option>`).join("")}
        </select></div>
        <div style="flex:1"><label>Период</label><select id="logHours">
          ${[["", "всё"], ["1", "час"], ["6", "6 часов"], ["24", "сутки"]].map(([v, t]) => `<option value="${v}" ${String(f.hours) === v ? "selected" : ""}>${t}</option>`).join("")}
        </select></div>
        <div style="flex:1"><label>Медленнее, мс</label><input id="logMinMs" type="number" value="${esc(f.min_ms || "")}" placeholder="0"></div>
        <div style="flex:1"><label>Строк</label><select id="logLimit">
          ${["50", "150", "500", "1000"].map((n) => `<option ${n === f.limit ? "selected" : ""}>${n}</option>`).join("")}
        </select></div>
        <div style="flex:0 0 auto;padding-bottom:9px">
          <label style="margin:0">Только ошибки</label>
          <input id="logErrors" type="checkbox" style="width:auto" ${f.only_errors ? "checked" : ""} />
        </div>
      </div>
      <div class="actions"><button class="btn sm" id="logApply">Применить</button><button class="btn ghost sm" id="logReset">Сбросить</button></div>
    </div>

    <div class="grid g4" style="margin-bottom:12px">
      <div class="stat"><div class="k">Запросов</div><div class="v">${fmt(sum.total || 0)}</div><div class="s">в выборке</div></div>
      <div class="stat"><div class="k">Токенов</div><div class="v">${fmt(sum.tokens || 0)}</div><div class="s">промпт ${fmt(sum.prompt || 0)}</div></div>
      <div class="stat"><div class="k">Ошибок</div><div class="v" style="color:${(sum.failed || 0) ? "var(--bad)" : "var(--ok)"}">${fmt(sum.failed || 0)}</div><div class="s">5xx: ${fmt(sum.server_errors || 0)}</div></div>
      <div class="stat"><div class="k">Задержка</div><div class="v">${Math.round(sum.avg_ms || 0)}<span class="small dim"> мс</span></div><div class="s">макс ${fmt(sum.max_ms || 0)} · ⚡ ${fmt(sum.cache_hits || 0)}</div></div>
    </div>

    <div class="card">
      <div class="cardhead"><h2>Запросы</h2><span class="meta">${rows.length} строк · нажми на строку, чтобы увидеть ошибку</span></div>
      <div class="scroll"><table>
        <tr><th>Время</th><th>Юзер</th><th>Провайдер</th><th>Модель</th><th>Код</th><th>Токены</th><th>Кэш</th><th>мс</th></tr>
        ${rows.length ? rows.map((l, i) => `<tr class="logrow" data-i="${i}" style="cursor:pointer">
          <td class="meta">${new Date(l.ts).toLocaleTimeString("ru-RU")}</td>
          <td>${l.user_id ?? "—"}</td>
          <td class="meta">${esc(provName(l.provider_id))}</td>
          <td class="mono">${esc(l.model || "—")}${l.stream ? ' <span class="meta">поток</span>' : ""}</td>
          <td>${statusPill(l.status)}</td>
          <td>${fmt(l.total_tokens)}<div class="meta">${fmt(l.prompt_tokens)} + ${fmt(l.completion_tokens)}</div></td>
          <td>${l.gw_cache ? '<span class="pill ok">⚡</span>' : (l.cached_tokens ? `<span class="meta">${fmt(l.cached_tokens)}</span>` : '<span class="meta">—</span>')}</td>
          <td style="color:${msColor(l.latency_ms)}">${l.latency_ms}</td></tr>
          <tr class="logerr" data-for="${i}" style="display:none"><td colspan="8">
            <div class="meta" style="margin:2px 0 6px">id ${l.id} · ${esc(l.endpoint || "")} · ${esc(l.protocol || "")}${l.ip ? " · " + esc(l.ip) : ""}</div>
            <div class="code" style="white-space:pre-wrap">${esc(l.error || "ошибок нет")}</div></td></tr>`).join("") : `<tr><td colspan="8"><div class="empty">Пусто</div></td></tr>`}
      </table></div>
    </div>`;

  view.querySelectorAll("tr.logrow").forEach((tr) => {
    tr.onclick = () => {
      const detail = view.querySelector(`tr.logerr[data-for="${tr.dataset.i}"]`);
      if (detail) detail.style.display = detail.style.display === "none" ? "" : "none";
    };
  });
  const apply = () => viewLogs(view, {
    only_errors: $("#logErrors").checked,
    limit: $("#logLimit").value,
    model: $("#logModel").value.trim(),
    provider_id: $("#logProvider").value,
    user_id: $("#logUser").value.trim(),
    status: $("#logStatus").value,
    hours: $("#logHours").value,
    min_ms: $("#logMinMs").value.trim(),
  });
  $("#logApply").onclick = apply;
  $("#logReset").onclick = () => viewLogs(view, { only_errors: false, limit: "150", model: "", provider_id: "", user_id: "", status: "", hours: "", min_ms: "" });
}

/* --------------------------------------------------------------- settings */
async function viewSettings(view) {
  const d = await api("/settings");
  state.settings = d.settings;
  state.info = d.info;
  const s = d.settings;
  view.innerHTML = `
    <div class="card">
      <div class="cardhead"><h2>Общие</h2></div>
      <form id="settingsForm">
        <label>Название сервиса</label>
        <input name="site_name" value="${esc(s.site_name)}">
        <label>Подпись (на экране входа)</label>
        <input name="site_tagline" value="${esc(s.site_tagline || "")}" placeholder="Панель управления шлюзом">
        <div class="inline">
          <div><label>Акцентный цвет</label><input name="accent" value="${esc(s.accent || "#5b8cff")}" placeholder="#5b8cff"></div>
          <div><label>Ссылка поддержки</label><input name="support_url" value="${esc(s.support_url || "")}" placeholder="https://t.me/..."></div>
        </div>
        <label>Приветствие в боте</label>
        <textarea name="welcome_text" rows="3" placeholder="Необязательно. Показывается первым сообщением новому юзеру.">${esc(s.welcome_text)}</textarea>
        <div class="inline">
          <div><label>Квота новому (токенов)</label><input name="default_quota_tokens" type="number" value="${esc(s.default_quota_tokens)}"></div>
          <div><label>RPM новому</label><input name="default_rpm" type="number" value="${esc(s.default_rpm)}"></div>
        </div>
        <div class="inline">
          <div><label>Хранить логи (дней)</label><input name="log_retention_days" type="number" value="${esc(s.log_retention_days)}"></div>
          <div style="display:flex;align-items:flex-end;padding-bottom:4px">
            <label style="display:flex;align-items:center;gap:8px;text-transform:none;letter-spacing:0;font-size:13.5px;color:var(--fg)">
              <input type="checkbox" name="signup_open" style="width:auto" ${s.signup_open === "1" ? "checked" : ""}> Регистрация в боте открыта</label>
          </div>
        </div>
        <div class="actions"><button class="btn">Сохранить</button></div>
      </form>
    </div>

    <div class="card flat">
      <div class="cardhead"><h2>Адрес для клиентов</h2></div>
      <div class="code">${esc(state.info.publicBaseUrl)}/v1</div>
      <p class="hint">Этот адрес и ключ <span class="mono">sk-mg-…</span> вставляются в любой OpenAI-совместимый клиент.</p>
      <div class="chips" style="margin-top:8px">
        <span class="chip">чат: ${state.info.botEnabled ? "бот включён" : "бот выключен"}</span>
        <span class="chip">логи: ${state.info.logRetentionDays} дн</span>
      </div>
    </div>

    <div class="card flat">
      <div class="cardhead"><h2>Обслуживание</h2></div>
      <div class="actions" style="margin:0">
        <button class="btn ghost sm" data-act="prune">Почистить старые логи</button>
      </div>
      <p class="hint">Удаляет записи старше срока хранения. Ключи и юзеры не трогаются.</p>
    </div>`;
}

/* ------------------------------------------------------------- key reveal */
function showSecret(title, key, note) {
  const backdrop = document.createElement("div");
  backdrop.className = "backdrop";
  backdrop.innerHTML = `<div class="modal">
    <h3>${esc(title)}</h3>
    <div class="code" id="secretBox">${esc(key)}</div>
    <p class="hint">${esc(note || "")}</p>
    <div class="actions">
      <button class="btn" id="copySecret">Скопировать</button>
      <button class="btn ghost" data-close>Закрыть</button>
    </div></div>`;
  backdrop.querySelector("[data-close]").onclick = () => backdrop.remove();
  backdrop.onclick = (e) => { if (e.target === backdrop) backdrop.remove(); };
  backdrop.querySelector("#copySecret").onclick = async () => {
    try {
      await navigator.clipboard.writeText(key);
      toast("Ключ скопирован");
    } catch {
      const box = backdrop.querySelector("#secretBox");
      const range = document.createRange();
      range.selectNodeContents(box);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      toast("Выдели и скопируй вручную");
    }
  };
  document.body.appendChild(backdrop);
}

/* ----------------------------------------------------------------- events */
document.addEventListener("click", async (ev) => {
  const tabEl = ev.target.closest("[data-tab]");
  if (tabEl) { state.tab = tabEl.dataset.tab; state.logFilters = undefined; render(); return; }

  const btn = ev.target.closest("[data-act]");
  if (!btn || btn.tagName === "FORM") return;
  const act = btn.dataset.act;
  const id = Number(btn.dataset.id);

  try {
    if (act === "openLogs") { state.tab = "logs"; return render(); }
    if (act === "prune") {
      const r = await api("/maintenance/prune", "POST");
      toast(`Удалено строк: ${r.removed}`);
      return;
    }
    if (act === "toggleProvider") await api("/providers/" + id, "PATCH", { enabled: btn.dataset.on !== "1" });
    if (act === "delProvider") {
      if (!confirm(`Удалить «${btn.dataset.name}» со всеми ключами и моделями?`)) return;
      await api("/providers/" + id, "DELETE");
    }
    if (act === "editProvider") {
      const p = state.providers.find((x) => x.id === id);
      if (!p) return;
      modal("Настройки провайдера", [
        { name: "name", label: "Название", value: p.name },
        { name: "base_url", label: "Base URL (без /v1)", value: p.base_url },
        { name: "protocols", label: "Протоколы", value: p.protocols },
        { name: "note", label: "Заметка", value: p.note || "" },
        { name: "enabled", label: "Включён", type: "checkbox", value: p.enabled === 1 },
      ], async (data) => { await api("/providers/" + id, "PATCH", data); toast("Сохранено"); render(); });
      return;
    }
    if (act === "addKeys") {
      modal("Добавить ключи", [
        { name: "keys", label: "Ключи", type: "textarea", rows: 6, placeholder: "sk-...\nsk-..." },
        { name: "label", label: "Метка (необязательно)", value: "", placeholder: "например: аккаунт №2" },
        { name: "weight", label: "Вес (приоритет)", type: "number", value: 1 },
      ], async (data) => {
        const r = await api(`/providers/${id}/keys`, "POST", data);
        toast(`Добавлено в резерв ${r.added}, дублей ${r.skipped}`);
        render();
      }, "Новые ключи добавляются выключенными. Включить можно только один ключ на провайдера: сначала выключи текущий, затем включи резервный.");
      return;
    }
    if (act === "importModels") {
      modal("Импорт моделей", [
        { name: "only", label: "Фильтр по имени", value: "free", placeholder: "free" },
        { name: "key", label: "Ключ (пусто — взять из пула)", value: "" },
      ], async (data) => {
        const r = await api(`/providers/${id}/import-models`, "POST", data);
        toast(`Импортировано ${r.imported} из ${r.total}, отфильтровано ${r.skipped}`);
        state.tab = "models";
        render();
      }, "Подтягивает список моделей с провайдера и добавляет их. Существующие имена обновляются.");
      return;
    }
    if (act === "testKey") {
      toast("Проверяю ключ…");
      const r = await api("/keys/" + id + "/test", "POST");
      showSecret(r.ok ? "✅ Ключ работает" : "❌ Ключ не отвечает",
        (r.ok ? "HTTP " + r.status : "HTTP " + r.status) + " · " + r.ms + " мс",
        String(r.body || "").slice(0, 300));
      return;
    }
    if (act === "editKey") {
      const p = state.providers.find((x) => x.id === Number(btn.dataset.provider));
      const k = p && p.keys.find((x) => x.id === id);
      if (!k) return;
      modal("Настройки ключа", [
        { name: "label", label: "Метка", value: k.label || "" },
        { name: "weight", label: "Вес (приоритет)", type: "number", value: k.weight },
        { name: "enabled", label: "Включён", type: "checkbox", value: k.enabled === 1 },
      ], async (data) => { await api("/keys/" + id, "PATCH", data); toast("Сохранено"); render(); },
        `${k.hint} · ok ${k.success_count} / err ${k.error_count}`);
      return;
    }
    if (act === "reviveKey") await api("/keys/" + id, "PATCH", { revive: true });
    if (act === "delKey") { if (!confirm("Удалить ключ?")) return; await api("/keys/" + id, "DELETE"); }
    if (act === "toggleModel") await api("/models/" + id, "PATCH", { enabled: btn.dataset.on !== "1" });
    if (act === "delModel") { if (!confirm("Удалить модель?")) return; await api("/models/" + id, "DELETE"); }
    if (act === "editModel") {
      const m = state.models.find((x) => x.id === id);
      if (!m) return;
      modal("Настройки модели", [
        { name: "public_name", label: "Имя для клиентов", value: m.public_name },
        { name: "upstream_name", label: "Имя у провайдера", value: m.upstream_name },
        { name: "provider_id", label: "Провайдер", type: "select",
          options: state.providers.map((p) => ({ value: p.id, label: p.name })), value: m.provider_id },
        { name: "context_len", label: "Контекст", type: "number", value: m.context_len },
        { name: "max_output", label: "Макс. выход", type: "number", value: m.max_output },
        { name: "enabled", label: "Включена", type: "checkbox", value: m.enabled === 1 },
      ], async (data) => { await api("/models/" + id, "PATCH", data); toast("Сохранено"); render(); });
      return;
    }
    if (act === "showKey") {
      const r = await api("/users/" + id + "/key");
      showSecret("Ключ пользователя", r.apiKey, "Отдавать только владельцу.");
      return;
    }
    if (act === "rotate") {
      if (!confirm("Старый ключ перестанет работать. Продолжить?")) return;
      const r = await api("/users/" + id + "/rotate", "POST");
      showSecret("Новый ключ", r.apiKey, "Старый больше не действует.");
      return;
    }
    if (act === "resetPassword") {
      if (!confirm("Старый пароль перестанет работать. Продолжить?")) return;
      const r = await api("/users/" + id + "/password", "POST");
      showSecret("Новый пароль", `Логин: ${r.login}\nПароль: ${r.password}`, "Передай владельцу. Старый пароль больше не действует.");
      return;
    }
    if (act === "unlink") {
      if (!confirm("Отвязать Telegram? Аккаунт и ключ останутся, привязаться сможет другой.")) return;
      await api("/users/" + id + "/unlink", "POST");
    }
    if (act === "ban") await api("/users/" + id, "PATCH", { status: btn.dataset.status === "active" ? "banned" : "active" });
    if (act === "delUser") { if (!confirm("Удалить юзера и его ключ?")) return; await api("/users/" + id, "DELETE"); }
    render();
  } catch (e) {
    toast(e.message);
  }
});

document.addEventListener("submit", async (ev) => {
  const form = ev.target;
  ev.preventDefault();
  const data = Object.fromEntries(new FormData(form).entries());
  try {
    if (form.id === "loginForm") {
      // Read the field directly: a missing name attribute must not turn the
      // password into an empty string again.
      const password = String($("#password")?.value ?? data.password ?? "").trim();
      await api("/login", "POST", { password });
      await boot();
      return;
    }
    if (form.id === "providerForm") {
      await api("/providers", "POST", data);
      toast("Провайдер добавлен");
      form.reset();
      return render();
    }
    if (form.id === "modelForm") {
      await api("/models", "POST", data);
      toast("Модель добавлена");
      form.reset();
      return render();
    }
    if (form.id === "userForm") {
      const r = await api("/users", "POST", data);
      showSecret(
        "Доступ создан",
        `Логин: ${r.login}\nПароль: ${r.password}\nКлюч: ${r.apiKey}`,
        "Отдай логин и пароль: человек входит в бота и видит там свой ключ. Ключ показывается здесь один раз.",
      );
      form.reset();
      return render();
    }
    if (form.id === "settingsForm") {
      const payload = { ...data };
      payload.signup_open = data.signup_open ? "1" : "0";
      await api("/settings", "PATCH", payload);
      toast("Настройки сохранены");
      return render();
    }
  } catch (e) {
    toast(e.message);
  }
});

$("#togglePass").onclick = () => {
  const input = $("#password");
  const btn = $("#togglePass");
  const show = input.type === "password";
  input.type = show ? "text" : "password";
  btn.textContent = show ? "Скрыть пароль" : "Показать пароль";
};

async function logout() {  await fetch("/admin/api/logout", { method: "POST" });
  showLogin();
}

async function publicBranding() {
  try {
    const r = await fetch("/public/info");
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

function applyBrand(b) {
  if (!b) return;
  const name = b.siteName || "MargyGate";
  $("#siteName").textContent = name;
  document.title = name;
  const tag = $("#tagline");
  if (tag && b.tagline) tag.textContent = b.tagline;
  if (typeof b.accent === "string" && /^#[0-9a-f]{6}$/i.test(b.accent)) {
    document.documentElement.style.setProperty("--acc", b.accent);
  }
  const sup = $("#support");
  if (sup) {
    if (b.support) {
      sup.textContent = "Поддержка";
      sup.href = b.support;
      sup.classList.remove("hidden");
    } else {
      sup.classList.add("hidden");
    }
  }
}

async function boot() {
  const brand = await publicBranding();
  applyBrand(brand);
  try {
    const s = await api("/settings");
    state.settings = s.settings;
    state.info = s.info;
    applyBrand({
      siteName: s.settings.site_name,
      tagline: s.settings.site_tagline,
      accent: s.settings.accent,
      support: s.settings.support_url,
    });
    showApp();
    render();
  } catch {
    showLogin();
  }
}
boot();
