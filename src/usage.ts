import type { Protocol } from "./upstream.js";

export interface Usage {
  prompt: number;
  completion: number;
  total: number;
  /** Prompt tokens the provider served from its prefix cache (free and fast). */
  cached: number;
}

export const emptyUsage = (): Usage => ({ prompt: 0, completion: 0, total: 0, cached: 0 });

function merge(into: Usage, prompt: number, completion: number, total: number, cached = 0): void {
  if (prompt > into.prompt) into.prompt = prompt;
  if (completion > into.completion) into.completion = completion;
  if (cached > into.cached) into.cached = cached;
  // Claude reports input and output tokens in separate frames, so the total has
  // to be recomputed rather than taken from a single chunk.
  const best = Math.max(into.prompt + into.completion, total);
  if (best > into.total) into.total = best;
}

/** Rough fallback when the upstream returns no usage at all. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.round(text.length / 4));
}

interface OpenAiUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  input_tokens?: number;
  output_tokens?: number;
  input_tokens_details?: { cached_tokens?: number };
  prompt_cache_hit_tokens?: number;
  prompt_cache_miss_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
}

interface ClaudeUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

interface GeminiUsage {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  totalTokenCount?: number;
}

/** Collects the payload plus the nested objects that may hold token counters. */
function collectObjects(root: Record<string, unknown>): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const queue: Array<[unknown, number]> = [[root, 0]];
  while (queue.length > 0) {
    const next = queue.shift();
    if (!next) break;
    const [node, depth] = next;
    if (!node || typeof node !== "object" || depth > 3) continue;
    const rec = node as Record<string, unknown>;
    out.push(rec);
    for (const key of ["message", "response", "usageMetadata", "usage", "data", "result"]) {
      const value = rec[key];
      if (value && typeof value === "object") queue.push([value, depth + 1]);
    }
  }
  return out;
}

/** Pulls token counts out of either a streaming SSE frame or a plain JSON body. */
export function extractUsage(protocol: Protocol, text: string, into: Usage): Usage {
  if (!text) return into;
  const payloads: unknown[] = [];

  if (text.includes("data:")) {
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const body = trimmed.slice(5).trim();
      if (!body || body === "[DONE]") continue;
      try {
        payloads.push(JSON.parse(body));
      } catch {
        /* partial frame, ignored on purpose - we re-scan the tail buffer next chunk */
      }
    }
  }
  // A plain JSON body can contain "data:" inside a message; if no SSE frame
  // parsed, read the whole payload instead of throwing the usage away.
  if (payloads.length === 0) {
    try {
      payloads.push(JSON.parse(text));
    } catch {
      return into;
    }
  }

  for (const raw of payloads) {
    if (!raw || typeof raw !== "object") continue;
    const obj = raw as Record<string, unknown>;
    const containers = collectObjects(obj);
    for (const c of containers) {
      const u = c as OpenAiUsage & ClaudeUsage & GeminiUsage;
      if (protocol === "openai") {
        if (typeof u.prompt_tokens === "number" || typeof u.input_tokens === "number" || typeof u.total_tokens === "number") {
          const cached = u.prompt_cache_hit_tokens ?? u.prompt_tokens_details?.cached_tokens ?? u.input_tokens_details?.cached_tokens ?? 0;
          merge(into, u.prompt_tokens ?? u.input_tokens ?? 0, u.completion_tokens ?? u.output_tokens ?? 0, u.total_tokens ?? 0, cached);
        }
      } else if (protocol === "claude") {
        if (typeof u.input_tokens === "number" || typeof u.output_tokens === "number") {
          const prompt = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
          const completion = u.output_tokens ?? 0;
          merge(into, prompt, completion, prompt + completion, u.cache_read_input_tokens ?? 0);
        }
      } else {
        if (typeof u.promptTokenCount === "number" || typeof u.totalTokenCount === "number") {
          merge(into, u.promptTokenCount ?? 0, u.candidatesTokenCount ?? 0, u.totalTokenCount ?? 0);
        }
      }
    }
  }
  return into;
}

/** Asks OpenAI-compatible upstreams to append a usage chunk to the stream. */
export function withStreamUsage(body: unknown, protocol: Protocol, stream: boolean): unknown {
  if (!stream || protocol !== "openai") return body;
  if (!body || typeof body !== "object") return body;
  const clone = { ...(body as Record<string, unknown>) };
  const existing = clone["stream_options"];
  clone["stream_options"] = {
    ...(existing && typeof existing === "object" ? (existing as Record<string, unknown>) : {}),
    include_usage: true,
  };
  return clone;
}
