import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { loadConfig, type Config } from "../src/config.ts";
import { createLogger } from "../src/log.ts";
import { createGateway, type Gateway } from "../src/server.ts";
import type { Deps } from "../src/context.ts";
import type { UsageRow } from "../src/types.ts";

export const ORIGIN = "http://pms.test";
export const BOOTSTRAP = "bootstrap-token-for-tests-0123456789";

export interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: Buffer;
}

export type Handler = (req: IncomingMessage, res: ServerResponse, seen: Seen) => void | Promise<void>;

export interface Mock {
  url: string;
  seen: Seen[];
  /** Replace the handler. Handlers run for every request. */
  handle(handler: Handler): void;
  close(): Promise<void>;
}

/** A plain HTTP server standing in for a provider or for PMS. */
export async function startMock(initial: Handler): Promise<Mock> {
  let handler = initial;
  const seen: Seen[] = [];
  const sockets = new Set<import("node:net").Socket>();
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const entry: Seen = { method: req.method ?? "GET", url: req.url ?? "/", headers: req.headers, body: Buffer.concat(chunks) };
      seen.push(entry);
      Promise.resolve(handler(req, res, entry)).catch(() => res.destroy());
    });
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    handle: (h) => {
      handler = h;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

export const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void => {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), ...headers });
  res.end(text);
};

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// --- canned provider streams ------------------------------------------------

export const ANTHROPIC_EVENTS = [
  `event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-sonnet-5-5-20260101","usage":{"input_tokens":100,"cache_read_input_tokens":40,"cache_creation_input_tokens":10,"output_tokens":1}}}\n\n`,
  `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}\n\n`,
  `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":" world"}}\n\n`,
  `event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":25}}\n\n`,
  `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
];

export const OPENAI_EVENTS = [
  `event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1","model":"gpt-test-1"}}\n\n`,
  `event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Hi"}\n\n`,
  `event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":" there"}\n\n`,
  `event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","model":"gpt-test-1","usage":{"input_tokens":200,"input_tokens_details":{"cached_tokens":50},"output_tokens":30}}}\n\n`,
];

export async function streamEvents(res: ServerResponse, events: string[], gapMs = 0): Promise<void> {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const e of events) {
    res.write(e);
    if (gapMs > 0) await sleep(gapMs);
  }
  res.end();
}

// --- gateway under test ---------------------------------------------------------

export interface Harness {
  gateway: Gateway;
  deps: Deps;
  base: string;
  logs: string[];
  anthropic: Mock;
  openai: Mock;
  google: Mock;
  pms: Mock;
  /**
   * Principals the fake PMS knows, by session cookie value. `workspacePermissions` are the
   * workspace-wide attributes (what the gateway trusts); `permissions` are every attribute in any
   * scope, as the real PMS /auth/me reports them (defaults to the workspace-wide ones).
   */
  sessions: Map<
    string,
    {
      id: string;
      email: string;
      role: string;
      workspacePermissions?: string[];
      permissions?: string[];
      membershipStatus?: string;
      workspace?: string;
    }
  >;
  /** How many times the fake PMS was asked, and what to answer instead of the normal reply (null = normal). */
  pmsCalls: { count: number; force: { status: number; body?: string } | null; lastHeaders: IncomingMessage["headers"] | null };
  close(): Promise<void>;
}

export const SECRET_ANTHROPIC_1 = "sk-ant-api03-TESTKEY-ONE-AAAAAAAAAAAAAAAAAAAAAAAA";
export const SECRET_ANTHROPIC_2 = "sk-ant-api03-TESTKEY-TWO-BBBBBBBBBBBBBBBBBBBBBBBB";
export const SECRET_OPENAI = "sk-proj-TESTKEY-OPENAI-CCCCCCCCCCCCCCCCCCCCCCCC";

export async function startHarness(env: Record<string, string> = {}, overrides: Partial<Deps> = {}): Promise<Harness> {
  const anthropic = await startMock((_req, res) => json(res, 404, { error: "no handler" }));
  const openai = await startMock((_req, res) => json(res, 404, { error: "no handler" }));
  const google = await startMock((_req, res) => json(res, 404, { error: "no handler" }));
  const sessions: Harness["sessions"] = new Map([
    ["admin", { id: "u-admin", email: "admin@example.test", role: "admin", workspacePermissions: ["ai:admin", "ai:use", "ai:audit:read"] }],
    ["alice", { id: "u-alice", email: "alice@example.test", role: "member" }],
    ["bob", { id: "u-bob", email: "bob@example.test", role: "member" }],
  ]);
  const pmsCalls: Harness["pmsCalls"] = { count: 0, force: null, lastHeaders: null };
  const pms = await startMock((req, res) => {
    pmsCalls.count += 1;
    pmsCalls.lastHeaders = req.headers;
    if (pmsCalls.force) {
      res.writeHead(pmsCalls.force.status, { "content-type": "application/json" });
      res.end(pmsCalls.force.body ?? "{}");
      return;
    }
    const cookie = String(req.headers.cookie ?? "");
    const sid = /(?:^|;\s*)sid=([^;]+)/.exec(cookie)?.[1];
    const s = sid ? sessions.get(sid) : undefined;
    // Same envelope and fields as the real backend (auth/controller.ts loadAuthPayload).
    if (!s || req.url !== "/auth/me") return json(res, 401, { ok: false, error: { code: "access_token_missing", message: "No access token" } });
    const workspacePermissions = s.workspacePermissions ?? [];
    json(res, 200, {
      ok: true,
      data: {
        user: { id: s.id, email: s.email, name: s.email.split("@")[0], displayName: s.email.split("@")[0], role: s.role },
        workspace: { id: s.workspace ?? "ws-1", slug: "acme" },
        permissions: s.permissions ?? workspacePermissions,
        workspacePermissions,
        projectPermissions: {},
        membershipStatus: s.membershipStatus ?? "active",
      },
    });
  });

  const cfg: Config = loadConfig({
    GATEWAY_MASTER_KEY: randomBytes(32).toString("base64"),
    DATABASE_PATH: ":memory:",
    PORT: "0",
    HOST: "127.0.0.1",
    PMS_ORIGIN: pms.url,
    ALLOWED_WORKSPACES: "ws-1",
    ALLOWED_ORIGINS: ORIGIN,
    ADMIN_BOOTSTRAP_TOKEN: BOOTSTRAP,
    PUBLIC_BASE_URL: "https://ai.example.test",
    UPSTREAM_ANTHROPIC_URL: anthropic.url,
    UPSTREAM_OPENAI_URL: openai.url,
    UPSTREAM_GOOGLE_URL: google.url,
    LOG_LEVEL: "debug",
    ...env,
  });
  const logs: string[] = [];
  const log = createLogger("debug", (line) => logs.push(line));
  const gateway = createGateway(cfg, { log, ...overrides });
  const port = await gateway.listen();
  return {
    gateway,
    deps: gateway.deps,
    base: `http://127.0.0.1:${port}`,
    logs,
    anthropic,
    openai,
    google,
    pms,
    sessions,
    pmsCalls,
    close: async () => {
      await gateway.close();
      await Promise.all([anthropic.close(), openai.close(), google.close(), pms.close()]);
    },
  };
}

/** Call the console as a signed-in person. Writes carry the allowed Origin, like the web app. */
export async function consoleCall(
  h: Harness,
  who: string,
  method: string,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; json: any; text: string; headers: Headers }> {
  const res = await fetch(`${h.base}/console${path}`, {
    method,
    headers: {
      cookie: `sid=${who}`,
      ...(method !== "GET" ? { origin: ORIGIN } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...extraHeaders,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  return { status: res.status, json: parsed, text, headers: res.headers };
}

export async function addCredential(h: Harness, provider: "anthropic" | "openai" | "google", secret: string, label = "test"): Promise<string> {
  const r = await consoleCall(h, "admin", "POST", "/credentials", { provider, label, secret });
  if (r.status !== 201) throw new Error(`could not add credential: ${r.status} ${r.text}`);
  return r.json.data.id as string;
}

/** Create a personal gateway key for a signed-in person. Returns the key shown once. */
export async function makeKey(h: Harness, who: string): Promise<string> {
  const r = await consoleCall(h, who, "POST", "/keys", { name: `${who} laptop` });
  if (r.status !== 201) throw new Error(`could not create key: ${r.status} ${r.text}`);
  return r.json.data.key as string;
}

export function setPrices(h: Harness): void {
  h.deps.settings.setPrices({
    "claude-sonnet-5-5": { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75 },
    "claude-haiku-5-5": { inputPerMTok: 1, outputPerMTok: 5 },
    "gpt-test": { inputPerMTok: 2, outputPerMTok: 8, cacheReadPerMTok: 0.5 },
  });
}

export async function waitForUsage(h: Harness, count = 1, timeoutMs = 2000): Promise<UsageRow[]> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const rows = h.deps.store.listUsage({}, 100);
    if (rows.length >= count) return rows;
    if (Date.now() > until) return rows;
    await sleep(20);
  }
}

/** Read an SSE/stream response, recording when each chunk arrived. */
export async function readChunks(res: Response): Promise<Array<{ at: number; text: string }>> {
  const out: Array<{ at: number; text: string }> = [];
  if (!res.body) return out;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out.push({ at: Date.now(), text: decoder.decode(value, { stream: true }) });
  }
  return out;
}

export const anthropicCall = (h: Harness, key: string, body: unknown, headers: Record<string, string> = {}, path = "/v1/messages"): Promise<Response> =>
  fetch(`${h.base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01", ...headers },
    body: JSON.stringify(body),
  });
