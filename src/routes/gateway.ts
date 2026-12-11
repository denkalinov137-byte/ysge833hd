import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { db, type ModelRow, type ProviderRow, type UserRow } from "../db.js";
import { extractCredential, findUserByKey } from "../auth.js";
import { proxyRequest } from "../proxy.js";
import type { Protocol } from "../upstream.js";

interface ModelJoin {
  model: ModelRow;
  provider: ProviderRow;
}

const rpmWindows = new Map<number, { start: number; count: number }>();

function overRateLimit(user: UserRow): boolean {
  if (!user.rpm_limit || user.rpm_limit <= 0) return false;
  const t = Date.now();
  const slot = rpmWindows.get(user.id);
  if (!slot || t - slot.start >= 60_000) {
    rpmWindows.set(user.id, { start: t, count: 1 });
    return false;
  }
  slot.count += 1;
  return slot.count > user.rpm_limit;
}

function fail(reply: FastifyReply, status: number, message: string, code = "invalid_request_error"): void {
  void reply.code(status).header("content-type", "application/json").send({
    error: { message, type: code, code: status },
  });
}

function authenticate(request: FastifyRequest, reply: FastifyReply): UserRow | null {
  const credential = extractCredential(
    request.headers as Record<string, unknown>,
    (request.query ?? {}) as Record<string, unknown>,
  );
  if (!credential) {
    fail(reply, 401, "Missing API key. Send it as 'Authorization: Bearer sk-mg-...'.");
    return null;
  }
  const user = findUserByKey(credential);
  if (!user) {
    fail(reply, 401, "Invalid API key.");
    return null;
  }
  if (user.status !== "active") {
    fail(reply, 403, "This API key is disabled.");
    return null;
  }
  if (user.quota_tokens > 0 && user.used_tokens >= user.quota_tokens) {
    fail(reply, 429, "Token quota exhausted for this key.");
    return null;
  }
  if (overRateLimit(user)) {
    fail(reply, 429, `Rate limit: ${user.rpm_limit} requests per minute.`);
    return null;
  }
  return user;
}

function resolveModel(name: string): ModelJoin | null {
  const row = db
    .prepare(
      `SELECT m.*, p.id AS p_id FROM models m
         JOIN providers p ON p.id = m.provider_id
        WHERE m.enabled = 1 AND p.enabled = 1 AND lower(m.public_name) = lower(?)`,
    )
    .get(name) as (ModelRow & { p_id: number }) | undefined;
  if (!row) return null;
  const provider = db.prepare("SELECT * FROM providers WHERE id = ?").get(row.provider_id) as
    | ProviderRow
    | undefined;
  if (!provider) return null;
  return { model: row, provider };
}

function providerSupports(provider: ProviderRow, protocol: Protocol): boolean {
  return provider.protocols
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .includes(protocol);
}

function searchString(request: FastifyRequest): string {
  const raw = request.url.includes("?") ? request.url.slice(request.url.indexOf("?") + 1) : "";
  if (!raw) return "";
  const params = new URLSearchParams(raw);
  params.delete("key");
  return params.toString();
}

async function handleProxy(
  request: FastifyRequest,
  reply: FastifyReply,
  protocol: Protocol,
  restPathTemplate: string,
  modelNameFromUrl?: string,
  extraSearch?: string,
  forceStream?: boolean,
): Promise<void> {
  const user = authenticate(request, reply);
  if (!user) return;

  const body = (request.body ?? {}) as Record<string, unknown>;
  const requested =
    modelNameFromUrl ?? (typeof body["model"] === "string" ? (body["model"] as string) : "");
  if (!requested) {
    fail(reply, 400, "Missing 'model' in the request body.");
    return;
  }

  const resolved = resolveModel(requested);
  if (!resolved) {
    fail(reply, 404, `Unknown model '${requested}'. Call GET /v1/models for the current list.`, "model_not_found");
    return;
  }
  if (!providerSupports(resolved.provider, protocol)) {
    fail(
      reply,
      400,
      `Model '${resolved.model.public_name}' is not available over the ${protocol} API. ` +
        `Supported here: ${resolved.provider.protocols}.`,
    );
    return;
  }

  const upstreamBody = { ...body };
  if (modelNameFromUrl) delete upstreamBody["model"];
  else upstreamBody["model"] = resolved.model.upstream_name;

  const baseSearch = searchString(request);
  const search = extraSearch && !new URLSearchParams(baseSearch).has("alt")
    ? [baseSearch, extraSearch].filter(Boolean).join("&")
    : baseSearch || extraSearch || "";

  await proxyRequest({
    protocol,
    restPath: restPathTemplate.replace("{model}", encodeURIComponent(resolved.model.upstream_name)),
    search,
    body: upstreamBody,
    user,
    model: resolved.model,
    provider: resolved.provider,
    ip: request.ip,
    clientHeaders: request.headers as Record<string, unknown>,
    reply,
    forceStream,
  });
}

function listModels(protocol: Protocol): unknown[] {
  const rows = db
    .prepare(
      `SELECT m.* FROM models m JOIN providers p ON p.id = m.provider_id
        WHERE m.enabled = 1 AND p.enabled = 1
        ORDER BY m.sort_order ASC, m.public_name ASC`,
    )
    .all() as ModelRow[];
  if (protocol === "gemini") {
    return rows.map((m) => ({
      name: `models/${m.public_name}`,
      displayName: m.public_name,
      description: m.description ?? "",
      inputTokenLimit: m.context_len || 32768,
      outputTokenLimit: m.max_output || 8192,
      supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
    }));
  }
  return rows.map((m) => ({
    id: m.public_name,
    object: "model",
    created: Math.floor(m.created_at / 1000),
    owned_by: "margygate",
    context_length: m.context_len || undefined,
    description: m.description ?? undefined,
  }));
}

export function registerGateway(app: FastifyInstance): void {
  app.get("/v1/models", async (request, reply) => {
    const user = authenticate(request, reply);
    if (!user) return;
    const hasClaudeClient = typeof request.headers["anthropic-version"] === "string";
    const data = listModels("openai") as Record<string, unknown>[];
    if (hasClaudeClient) {
      reply.send({
        data: data.map((m) => ({
          type: "model",
          id: m["id"],
          display_name: m["id"],
          created_at: new Date(Number(m["created"]) * 1000).toISOString(),
        })),
        has_more: false,
      });
      return;
    }
    reply.send({ object: "list", data });
  });

  app.get("/v1beta/models", async (request, reply) => {
    const user = authenticate(request, reply);
    if (!user) return;
    reply.send({ models: listModels("gemini") });
  });

  app.post("/v1/chat/completions", async (request, reply) => {
    await handleProxy(request, reply, "openai", "/chat/completions");
  });

  app.post("/v1/responses", async (request, reply) => {
    await handleProxy(request, reply, "openai", "/responses");
  });

  app.post("/v1/embeddings", async (request, reply) => {
    await handleProxy(request, reply, "openai", "/embeddings");
  });

  // Google's OpenAI-compatible surface: /v1beta/openai/chat/completions
  app.post("/v1beta/openai/chat/completions", async (request, reply) => {
    await handleProxy(request, reply, "openai", "/chat/completions");
  });
  app.get("/v1beta/openai/models", async (request, reply) => {
    const user = authenticate(request, reply);
    if (!user) return;
    reply.send({ object: "list", data: listModels("openai") });
  });

  app.post("/v1/messages", async (request, reply) => {
    await handleProxy(request, reply, "claude", "/messages");
  });

  app.post<{ Params: { tail: string } }>("/v1beta/models/:tail", async (request, reply) => {
    const tail = request.params.tail;
    const sep = tail.lastIndexOf(":");
    if (sep < 1) {
      fail(reply, 404, "Unknown Gemini endpoint. Expected /v1beta/models/{model}:generateContent");
      return;
    }
    const modelName = tail.slice(0, sep);
    const action = tail.slice(sep + 1);
    if (action !== "generateContent" && action !== "streamGenerateContent" && action !== "countTokens") {
      fail(reply, 404, `Unsupported action '${action}'.`);
      return;
    }
    await handleProxy(
      request,
      reply,
      "gemini",
      `/models/{model}:${action}`,
      modelName,
      action === "streamGenerateContent" ? "alt=sse" : undefined,
      action === "streamGenerateContent",
    );
  });
}
