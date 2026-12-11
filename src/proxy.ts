import type { FastifyReply } from "fastify";
import { db, now, type ModelRow, type ProviderRow, type UserRow } from "./db.js";
import { UpstreamExhausted, callWithFailover, protocolPath, type Protocol } from "./upstream.js";
import { emptyUsage, estimateTokens, extractUsage, withStreamUsage, type Usage } from "./usage.js";

export interface ProxyContext {
  protocol: Protocol;
  restPath: string;
  search: string;
  body: unknown;
  user: UserRow;
  model: ModelRow;
  provider: ProviderRow;
  ip: string;
  clientHeaders: Record<string, unknown>;
  reply: FastifyReply;
  forceStream?: boolean;
}

function logRequest(args: {
  ctx: ProxyContext;
  keyId: number | null;
  status: number;
  usage: Usage;
  latency: number;
  stream: boolean;
  error: string | null;
}): void {
  const { ctx } = args;
  db.prepare(
    `INSERT INTO request_logs
       (ts, user_id, model, provider_id, key_id, endpoint, protocol, status,
        prompt_tokens, completion_tokens, total_tokens, latency_ms, stream, error, ip)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    now(),
    ctx.user.id,
    ctx.model.public_name,
    ctx.provider.id,
    args.keyId,
    ctx.restPath,
    ctx.protocol,
    args.status,
    args.usage.prompt,
    args.usage.completion,
    args.usage.total,
    args.latency,
    args.stream ? 1 : 0,
    args.error,
    ctx.ip,
  );
  db.prepare("UPDATE users SET used_tokens = used_tokens + ?, last_seen_at = ? WHERE id = ?").run(
    args.usage.total,
    now(),
    ctx.user.id,
  );
}

function sendError(reply: FastifyReply, status: number, message: string, type = "api_error"): void {
  reply.code(status).header("content-type", "application/json").send({
    error: { message, type, code: status },
  });
}

export async function proxyRequest(ctx: ProxyContext): Promise<void> {
  const started = Date.now();
  const stream = Boolean(ctx.forceStream ?? (ctx.body as Record<string, unknown> | null)?.["stream"]);
  const body = withStreamUsage(ctx.body, ctx.protocol, stream);
  const bodyText = JSON.stringify(body ?? {});

  const controller = new AbortController();
  const onClose = (): void => controller.abort();
  ctx.reply.raw.on("close", onClose);
  // Safety net: a stuck upstream must not pin a socket forever.
  const watchdog = setTimeout(() => controller.abort(), 600_000);
  watchdog.unref?.();

  let result;
  try {
    result = await callWithFailover({
      provider: ctx.provider,
      protocol: ctx.protocol,
      path: protocolPath(ctx.protocol, ctx.restPath),
      search: ctx.search,
      body: bodyText,
      stream,
      clientHeaders: ctx.clientHeaders,
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(watchdog);
    ctx.reply.raw.off("close", onClose);
    const message =
      err instanceof UpstreamExhausted
        ? `All upstream keys for this model are cooling down or broken (${err.message}). Try again shortly or ping the admin.`
        : `Upstream request failed: ${(err as Error).message}`;
    logRequest({
      ctx,
      keyId: null,
      status: 502,
      usage: emptyUsage(),
      latency: Date.now() - started,
      stream,
      error: message.slice(0, 500),
    });
    sendError(ctx.reply, 502, message);
    return;
  }

  const upstream = result.response;

  if (!upstream.ok) {
    const text = await upstream.text().catch(() => "");
    clearTimeout(watchdog);
    ctx.reply.raw.off("close", onClose);
    logRequest({
      ctx,
      keyId: result.key.id,
      status: upstream.status,
      usage: emptyUsage(),
      latency: Date.now() - started,
      stream,
      error: text.slice(0, 500) || upstream.statusText,
    });
    ctx.reply
      .code(upstream.status)
      .header("content-type", upstream.headers.get("content-type") ?? "application/json")
      .send(text || JSON.stringify({ error: { message: upstream.statusText } }));
    return;
  }

  if (!stream) {
    const text = await upstream.text().catch(() => "");
    clearTimeout(watchdog);
    ctx.reply.raw.off("close", onClose);
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* not JSON - pass through verbatim */
    }
    const usage = extractUsage(ctx.protocol, text, emptyUsage());
    if (usage.total === 0) usage.total = estimateTokens(bodyText);
    if (parsed && typeof parsed === "object") {
      const obj = parsed as Record<string, unknown>;
      if (typeof obj["model"] === "string") obj["model"] = ctx.model.public_name;
    }
    logRequest({
      ctx,
      keyId: result.key.id,
      status: upstream.status,
      usage,
      latency: Date.now() - started,
      stream: false,
      error: null,
    });
    ctx.reply
      .code(upstream.status)
      .header("content-type", upstream.headers.get("content-type") ?? "application/json")
      .send(parsed ?? text);
    return;
  }

  // ---- streaming ----
  const raw = ctx.reply.raw;
  ctx.reply.hijack();
  raw.writeHead(200, {
    "content-type": upstream.headers.get("content-type") ?? "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });

  const usage = emptyUsage();
  let tail = "";
  let outputChars = 0;
  let upstreamBody = upstream.body;
  if (!upstreamBody) {
    raw.end();
    clearTimeout(watchdog);
    ctx.reply.raw.off("close", onClose);
    return;
  }

  const reader = upstreamBody.getReader();
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      raw.write(Buffer.from(value));
      const piece = decoder.decode(value, { stream: true });
      outputChars += piece.length;
      tail = (tail + piece).slice(-16_000);
    }
  } catch (err) {
    const message = (err as Error).name === "AbortError" ? "client disconnected" : (err as Error).message;
    tail += `\n<!-- stream error: ${message} -->`;
  } finally {
    try {
      raw.end();
    } catch {
      /* already closed */
    }
    clearTimeout(watchdog);
    ctx.reply.raw.off("close", onClose);
  }

  extractUsage(ctx.protocol, tail, usage);
  if (usage.total === 0) {
    usage.prompt = estimateTokens(bodyText);
    usage.completion = estimateTokens("x".repeat(outputChars));
    usage.total = usage.prompt + usage.completion;
  }
  logRequest({
    ctx,
    keyId: result.key.id,
    status: 200,
    usage,
    latency: Date.now() - started,
    stream: true,
    error: null,
  });
}
