import { db, now, type ProviderRow, type ProviderKeyRow } from "./db.js";
import { decryptSecret } from "./crypto.js";

export type Protocol = "openai" | "claude" | "gemini";

export const PROTOCOL_LABEL: Record<Protocol, string> = {
  openai: "OpenAI",
  claude: "Claude",
  gemini: "Gemini",
};

const RETRYABLE = new Set([401, 402, 403, 408, 409, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 529]);

/** Least-recently-used healthy key, weighted. */
export function pickKey(providerId: number, exclude: Set<number>): ProviderKeyRow | null {
  const rows = db
    .prepare(
      `SELECT * FROM provider_keys
        WHERE provider_id = ? AND enabled = 1 AND state != 'dead' AND cooldown_until <= ?
        ORDER BY weight DESC, last_used_at ASC, id ASC`,
    )
    .all(providerId, now()) as ProviderKeyRow[];
  for (const row of rows) {
    if (exclude.has(row.id)) continue;
    db.prepare("UPDATE provider_keys SET last_used_at = ? WHERE id = ?").run(now(), row.id);
    return row;
  }
  return null;
}

export function markKeySuccess(id: number): void {
  db.prepare(
    `UPDATE provider_keys
        SET success_count = success_count + 1, strikes = 0, state = 'ok',
            cooldown_until = 0, last_error = NULL
      WHERE id = ?`,
  ).run(id);
}

/**
 * Escalating cooldown so a broken key does not get hammered, without a human
 * having to notice. Success resets it back to zero.
 */
export function markKeyFailure(id: number, status: number | null, message: string): void {
  const row = db.prepare("SELECT * FROM provider_keys WHERE id = ?").get(id) as
    | ProviderKeyRow
    | undefined;
  if (!row) return;
  const strikes = row.strikes + 1;
  const authFailure = status === 401 || status === 403;
  const minutes = authFailure ? Math.min(strikes * 30, 360) : [1, 5, 15, 30, 60][Math.min(strikes - 1, 4)] ?? 60;
  const dead = authFailure && strikes >= 3;
  db.prepare(
    `UPDATE provider_keys
        SET error_count = error_count + 1, strikes = ?, last_error = ?, cooldown_until = ?,
            state = ?
      WHERE id = ?`,
  ).run(
    strikes,
    `${status ?? "network"}: ${message}`.slice(0, 400),
    dead ? 0 : now() + minutes * 60_000,
    dead ? "dead" : "cooling",
    id,
  );
}

/** Some upstreams (notably one-api forks) count a key as broken after repeated 401s; a human reset helps. */
export function reviveKey(id: number): void {
  db.prepare(
    "UPDATE provider_keys SET state = 'ok', strikes = 0, cooldown_until = 0, last_error = NULL WHERE id = ?",
  ).run(id);
}

export function buildUpstreamUrl(baseUrl: string, path: string, search: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  return base + path + (search ? `?${search.replace(/^\?/, "")}` : "");
}

export function protocolPath(protocol: Protocol, rest: string): string {
  switch (protocol) {
    case "openai":
      return `/v1${rest}`;
    case "claude":
      return `/v1${rest}`;
    case "gemini":
      return `/v1beta${rest}`;
  }
}

export function upstreamHeaders(
  protocol: Protocol,
  secret: string,
  opts: { stream: boolean; clientHeaders: Record<string, unknown> },
): Headers {
  const h = new Headers();
  h.set("content-type", "application/json");
  if (opts.stream) h.set("accept", "text/event-stream");
  switch (protocol) {
    case "openai":
      h.set("authorization", `Bearer ${secret}`);
      break;
    case "claude": {
      h.set("x-api-key", secret);
      const version = opts.clientHeaders["anthropic-version"];
      h.set("anthropic-version", typeof version === "string" ? version : "2023-06-01");
      const beta = opts.clientHeaders["anthropic-beta"];
      if (typeof beta === "string") h.set("anthropic-beta", beta);
      break;
    }
    case "gemini":
      h.set("x-goog-api-key", secret);
      break;
  }
  h.set("user-agent", "MargyGate/0.1");
  return h;
}

export interface FailoverResult {
  response: Response;
  key: ProviderKeyRow;
  attempts: number;
}

/**
 * Calls the upstream, rotating through the provider's keys on retryable errors.
 * Returns the first non-retryable response (success or genuine client error).
 */
export async function callWithFailover(args: {
  provider: ProviderRow;
  protocol: Protocol;
  path: string;
  search: string;
  body: string;
  stream: boolean;
  clientHeaders: Record<string, unknown>;
  signal: AbortSignal;
  maxAttempts?: number;
}): Promise<FailoverResult> {
  const tried = new Set<number>();
  const maxAttempts = Math.min(args.maxAttempts ?? 3, 6);
  let lastError = "no usable key";
  let lastStatus: number | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const key = pickKey(args.provider.id, tried);
    if (!key) break;
    tried.add(key.id);

    const url = buildUpstreamUrl(args.provider.base_url, args.path, args.search);
    let secret: string;
    try {
      secret = decryptSecret(key.secret);
    } catch (err) {
      markKeyFailure(key.id, null, `cannot decrypt stored key: ${(err as Error).message}`);
      lastError = "cannot decrypt stored key";
      continue;
    }

    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: upstreamHeaders(args.protocol, secret, {
          stream: args.stream,
          clientHeaders: args.clientHeaders,
        }),
        body: args.body,
        signal: args.signal,
      });
    } catch (err) {
      const message = (err as Error).name === "AbortError" ? "client aborted" : (err as Error).message;
      if ((err as Error).name === "AbortError") throw err;
      markKeyFailure(key.id, null, message);
      lastError = message;
      continue;
    }

    if (!response.ok && RETRYABLE.has(response.status)) {
      // Retryable: cool this key down and try the next one.
      const text = await response.text().catch(() => "");
      markKeyFailure(key.id, response.status, text.slice(0, 300) || response.statusText);
      lastError = `upstream ${response.status}: ${text.slice(0, 200)}`;
      lastStatus = response.status;
      continue;
    }

    // Success, or a genuine client-side error (400/404/422) that another key will not fix.
    markKeySuccess(key.id);
    return { response, key, attempts: attempt };
  }

  const detail = lastStatus ? `${lastStatus} ${lastError}` : lastError;
  throw new UpstreamExhausted(detail, tried.size);
}

export class UpstreamExhausted extends Error {
  constructor(
    message: string,
    public readonly keysTried: number,
  ) {
    super(message);
    this.name = "UpstreamExhausted";
  }
}
