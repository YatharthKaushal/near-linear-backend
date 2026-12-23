import type { ProviderId } from "./config.ts";
import { SseDecoder } from "./sse.ts";
import type { Usage } from "./types.ts";

// ---------------------------------------------------------------------------
// Routing a request path to a provider
// ---------------------------------------------------------------------------

export interface RouteMatch {
  provider: ProviderId;
  /** Path (and nothing else) sent to the provider, e.g. /v1/messages. The query string is kept separately. */
  upstreamPath: string;
}

const PREFIXES: Array<[string, ProviderId]> = [
  ["/anthropic", "anthropic"],
  ["/openai", "openai"],
  ["/google", "google"],
];

/**
 * Pick the provider for a request. Clients can use an explicit prefix (base URL
 * https://gateway/anthropic) or the provider's own bare path (base URL https://gateway).
 */
export function routeFromPath(pathname: string, headers: Record<string, string | string[] | undefined>): RouteMatch | null {
  for (const [prefix, provider] of PREFIXES) {
    if (pathname === prefix || pathname.startsWith(prefix + "/")) {
      return { provider, upstreamPath: pathname.slice(prefix.length) || "/" };
    }
  }
  if (pathname.startsWith("/v1beta/")) return { provider: "google", upstreamPath: pathname };
  if (pathname === "/v1/messages" || pathname.startsWith("/v1/messages/") || pathname === "/v1/complete") {
    return { provider: "anthropic", upstreamPath: pathname };
  }
  if (
    pathname.startsWith("/v1/responses") ||
    pathname.startsWith("/v1/chat/completions") ||
    pathname.startsWith("/v1/completions") ||
    pathname.startsWith("/v1/embeddings")
  ) {
    return { provider: "openai", upstreamPath: pathname };
  }
  if (pathname === "/v1/models" || pathname.startsWith("/v1/models/")) {
    return { provider: headers["anthropic-version"] !== undefined ? "anthropic" : "openai", upstreamPath: pathname };
  }
  return null;
}

const ALLOWED: Record<ProviderId, string[]> = {
  anthropic: ["/v1/messages", "/v1/complete", "/v1/models"],
  openai: ["/v1/responses", "/v1/chat/completions", "/v1/completions", "/v1/embeddings", "/v1/models"],
  google: ["/v1beta/models", "/v1/models"],
};

/** Only model-inference endpoints are relayed. Admin, billing and key-management APIs are not. */
export function pathAllowed(provider: ProviderId, upstreamPath: string): boolean {
  if (!upstreamPath.startsWith("/") || upstreamPath.startsWith("//")) return false;
  if (upstreamPath.split("/").some((segment) => segment === ".." || segment === ".")) return false;
  if (upstreamPath.includes("\\") || upstreamPath.includes("%2e") || upstreamPath.includes("%2E")) return false;
  return ALLOWED[provider].some((prefix) => upstreamPath === prefix || upstreamPath.startsWith(prefix + "/") || upstreamPath.startsWith(prefix + ":"));
}

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

export function upstreamAuthHeaders(provider: ProviderId, secret: string): Record<string, string> {
  switch (provider) {
    case "anthropic":
      return { "x-api-key": secret };
    case "openai":
      return { authorization: `Bearer ${secret}` };
    case "google":
      return { "x-goog-api-key": secret };
  }
}

/** Headers that identify who is calling. They are removed before a request leaves the gateway. */
export const CLIENT_AUTH_HEADERS = ["authorization", "x-api-key", "x-goog-api-key", "proxy-authorization", "cookie"];

// ---------------------------------------------------------------------------
// Failure classification
// ---------------------------------------------------------------------------

export type FailureReason = "rate_limited" | "overloaded" | "server_error" | "auth" | "forbidden" | "network";

/** Whether an upstream status means "try the next credential" (only ever before the first byte is relayed). */
export function failureReason(status: number): FailureReason | null {
  if (status === 429) return "rate_limited";
  if (status === 529 || status === 503) return "overloaded";
  if (status === 500 || status === 502 || status === 504 || status === 408) return "server_error";
  if (status === 401) return "auth";
  if (status === 403) return "forbidden";
  return null;
}

// ---------------------------------------------------------------------------
// Errors the gateway itself returns, in the shape each client expects
// ---------------------------------------------------------------------------

export type GatewayErrorKind = "auth" | "forbidden" | "rate_limit" | "not_found" | "too_large" | "unavailable" | "bad_request";

const STATUS: Record<GatewayErrorKind, number> = {
  auth: 401,
  forbidden: 403,
  rate_limit: 429,
  not_found: 404,
  too_large: 413,
  unavailable: 503,
  bad_request: 400,
};

const ANTHROPIC_TYPE: Record<GatewayErrorKind, string> = {
  auth: "authentication_error",
  forbidden: "permission_error",
  rate_limit: "rate_limit_error",
  not_found: "not_found_error",
  too_large: "request_too_large",
  unavailable: "overloaded_error",
  bad_request: "invalid_request_error",
};

export function errorStatus(kind: GatewayErrorKind): number {
  return STATUS[kind];
}

export function errorBody(provider: ProviderId | "agent", kind: GatewayErrorKind, message: string, requestId: string): string {
  if (provider === "anthropic") {
    return JSON.stringify({ type: "error", error: { type: ANTHROPIC_TYPE[kind], message }, request_id: requestId });
  }
  if (provider === "google") {
    return JSON.stringify({ error: { code: STATUS[kind], message, status: ANTHROPIC_TYPE[kind].toUpperCase() } });
  }
  return JSON.stringify({ error: { message, type: ANTHROPIC_TYPE[kind], param: null, code: kind } });
}

// ---------------------------------------------------------------------------
// Reading the model out of a request
// ---------------------------------------------------------------------------

export function modelFromRequest(provider: ProviderId, upstreamPath: string, body: unknown): string | undefined {
  if (provider === "google") {
    const m = /\/models\/([^/:]+)/.exec(upstreamPath);
    if (m?.[1] === undefined) return undefined;
    try {
      return decodeURIComponent(m[1]);
    } catch {
      return undefined;
    }
  }
  if (body !== null && typeof body === "object" && "model" in body) {
    const model = (body as { model?: unknown }).model;
    return typeof model === "string" ? model : undefined;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Usage extraction (metering). Buckets are disjoint: input excludes cached tokens.
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

function normalizeUsage(provider: ProviderId, u: Obj): Partial<Usage> {
  const out: Partial<Usage> = {};
  if (provider === "anthropic") {
    const input = num(u.input_tokens);
    const output = num(u.output_tokens);
    const cacheRead = num(u.cache_read_input_tokens);
    const cacheWrite = num(u.cache_creation_input_tokens);
    if (input !== undefined) out.input = input;
    if (output !== undefined) out.output = output;
    if (cacheRead !== undefined) out.cacheRead = cacheRead;
    if (cacheWrite !== undefined) out.cacheWrite = cacheWrite;
    return out;
  }
  if (provider === "openai") {
    const total = num(u.input_tokens) ?? num(u.prompt_tokens);
    const details = isObj(u.input_tokens_details) ? u.input_tokens_details : isObj(u.prompt_tokens_details) ? u.prompt_tokens_details : {};
    const cached = num(details.cached_tokens) ?? 0;
    const output = num(u.output_tokens) ?? num(u.completion_tokens);
    if (total !== undefined) {
      out.input = Math.max(0, total - cached);
      out.cacheRead = cached;
    }
    if (output !== undefined) out.output = output;
    return out;
  }
  // google
  const prompt = num(u.promptTokenCount);
  const cached = num(u.cachedContentTokenCount) ?? 0;
  const candidates = num(u.candidatesTokenCount);
  const thoughts = num(u.thoughtsTokenCount) ?? 0;
  if (prompt !== undefined) {
    out.input = Math.max(0, prompt - cached);
    out.cacheRead = cached;
  }
  if (candidates !== undefined) out.output = candidates + thoughts;
  return out;
}

function fromObject(provider: ProviderId, value: unknown): { usage?: Partial<Usage>; model?: string } | undefined {
  if (!isObj(value)) return undefined;
  const result: { usage?: Partial<Usage>; model?: string } = {};
  const message = isObj(value.message) ? value.message : undefined;
  const response = isObj(value.response) ? value.response : undefined;
  const usageSource =
    (isObj(value.usage) && value.usage) ||
    (message && isObj(message.usage) && message.usage) ||
    (response && isObj(response.usage) && response.usage) ||
    (isObj(value.usageMetadata) && value.usageMetadata) ||
    undefined;
  if (usageSource) result.usage = normalizeUsage(provider, usageSource);
  const model =
    (typeof value.model === "string" && value.model) ||
    (message && typeof message.model === "string" && message.model) ||
    (response && typeof response.model === "string" && response.model) ||
    (typeof value.modelVersion === "string" && value.modelVersion) ||
    undefined;
  if (model) result.model = model;
  return result.usage || result.model ? result : undefined;
}

/**
 * Reads usage from a copy of the response as it streams past. It never touches the bytes sent to
 * the client, so a parsing bug cannot corrupt a stream.
 */
export class UsageSniffer {
  private readonly sse = new SseDecoder();
  private readonly chunks: Buffer[] = [];
  private bytes = 0;
  private overflow = false;
  private acc: Partial<Usage> = {};
  private seen = false;
  private model: string | undefined;

  static readonly MAX_JSON_BYTES = 8 * 1024 * 1024;

  constructor(
    private readonly provider: ProviderId,
    private readonly streaming: boolean,
  ) {}

  push(chunk: Buffer): void {
    if (this.streaming) {
      for (const message of this.sse.push(chunk)) this.onMessage(message.data);
      return;
    }
    if (this.overflow) return;
    this.bytes += chunk.length;
    if (this.bytes > UsageSniffer.MAX_JSON_BYTES) {
      this.overflow = true;
      this.chunks.length = 0;
      return;
    }
    this.chunks.push(chunk);
  }

  private onMessage(data: string): void {
    if (data === "[DONE]") return;
    if (!data.includes('"usage"') && !data.includes("usageMetadata") && !data.includes('"model"')) return;
    try {
      this.merge(fromObject(this.provider, JSON.parse(data)));
    } catch {
      /* not JSON, ignore */
    }
  }

  private merge(found: { usage?: Partial<Usage>; model?: string } | undefined): void {
    if (!found) return;
    if (found.model) this.model = found.model;
    if (found.usage) {
      this.seen = true;
      this.acc = { ...this.acc, ...found.usage };
    }
  }

  /** Final usage, or undefined when the provider reported none. */
  finish(): Usage | undefined {
    if (this.streaming) {
      for (const message of this.sse.end()) this.onMessage(message.data);
    } else if (!this.overflow && this.chunks.length > 0) {
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(this.chunks).toString("utf8"));
        const list = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of list) this.merge(fromObject(this.provider, item));
      } catch {
        /* not JSON (an error page, for example) */
      }
    }
    // No usage reported (for example a Chat Completions stream whose client did not ask for it): say so,
    // rather than returning zeros that would price the request at $0.
    if (!this.seen) return undefined;
    const usage: Usage = {
      input: this.acc.input ?? 0,
      output: this.acc.output ?? 0,
      cacheRead: this.acc.cacheRead ?? 0,
      cacheWrite: this.acc.cacheWrite ?? 0,
    };
    if (this.model) usage.model = this.model;
    return usage;
  }

  get hasUsage(): boolean {
    return this.seen;
  }

  /** The model named in the response, even when no usage was reported. */
  get seenModel(): string | undefined {
    return this.model;
  }
}
