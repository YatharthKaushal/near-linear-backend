import assert from "./assert.ts";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.ts";
import { costUsd, priceFor } from "../src/cost.ts";
import { generateKey, hashKey, looksLikeFlowKey } from "../src/keys.ts";
import { ConcurrencyLimiter, RateLimiter } from "../src/limits.ts";
import { createLogger, redact } from "../src/log.ts";
import { buildUpstreamHeaders } from "../src/relay.ts";
import { failureReason, modelFromRequest, pathAllowed, routeFromPath, UsageSniffer } from "../src/providers.ts";
import { SseDecoder } from "../src/sse.ts";
import { SqliteStore } from "../src/sqliteStore.ts";
import { credentialAad, Vault } from "../src/vault.ts";

describe("vault", () => {
  const a = randomBytes(32);
  const b = randomBytes(32);
  const aad = credentialAad("id-1", "anthropic");

  it("round-trips a secret and never stores it in the clear", () => {
    const vault = new Vault(a);
    const sealed = vault.seal("sk-ant-secret-value", aad);
    assert.ok(!sealed.includes("sk-ant-secret-value"));
    assert.equal(vault.open(sealed, aad), "sk-ant-secret-value");
  });
  it("uses a fresh data key and nonce each time", () => {
    const vault = new Vault(a);
    assert.notEqual(vault.seal("same", aad), vault.seal("same", aad));
  });
  it("refuses a value moved to another credential or provider (AAD binding)", () => {
    const vault = new Vault(a);
    const sealed = vault.seal("secret", aad);
    assert.throws(() => vault.open(sealed, credentialAad("id-2", "anthropic")));
    assert.throws(() => vault.open(sealed, credentialAad("id-1", "openai")));
  });
  it("detects tampering", () => {
    const vault = new Vault(a);
    const parsed = JSON.parse(vault.seal("secret", aad));
    const flipped = Buffer.from(parsed.data.ct, "base64");
    flipped[0] = flipped[0]! ^ 1;
    parsed.data.ct = flipped.toString("base64");
    assert.throws(() => vault.open(JSON.stringify(parsed), aad));
  });
  it("cannot be opened with a different master key", () => {
    const sealed = new Vault(a).seal("secret", aad);
    assert.throws(() => new Vault(b).open(sealed, aad));
  });
  it("re-wraps under a new master key without changing the secret, and the old key is then unnecessary", () => {
    const old = new Vault(a);
    const sealed = old.seal("secret", aad);
    const next = new Vault(b, [a]);
    assert.equal(next.needsRewrap(sealed), true);
    const rewrapped = next.rewrap(sealed, aad);
    assert.equal(next.needsRewrap(rewrapped), false);
    assert.equal(next.open(rewrapped, aad), "secret");
    assert.equal(new Vault(b).open(rewrapped, aad), "secret", "works with only the new key");
    assert.equal(JSON.parse(rewrapped).data.ct, JSON.parse(sealed).data.ct, "the secret itself was not re-encrypted");
  });
  it("rejects a master key of the wrong size", () => {
    assert.throws(() => new Vault(randomBytes(16)));
  });
});

describe("gateway keys", () => {
  it("are recognisable, long, and stored only as a hash", () => {
    const k = generateKey();
    assert.ok(k.key.startsWith("nhai_"));
    assert.ok(looksLikeFlowKey(k.key));
    assert.equal(k.hash, hashKey(k.key));
    assert.notEqual(generateKey().key, k.key);
    assert.ok(!looksLikeFlowKey("sk-ant-api03-whatever-whatever-whatever-whatever"));
  });
});

describe("routing paths", () => {
  const none = {};
  it("maps provider prefixes and bare provider paths", () => {
    assert.deepEqual(routeFromPath("/anthropic/v1/messages", none), { provider: "anthropic", upstreamPath: "/v1/messages" });
    assert.deepEqual(routeFromPath("/v1/messages", none), { provider: "anthropic", upstreamPath: "/v1/messages" });
    assert.deepEqual(routeFromPath("/v1/messages/count_tokens", none), { provider: "anthropic", upstreamPath: "/v1/messages/count_tokens" });
    assert.deepEqual(routeFromPath("/v1/responses", none), { provider: "openai", upstreamPath: "/v1/responses" });
    assert.deepEqual(routeFromPath("/openai/v1/chat/completions", none), { provider: "openai", upstreamPath: "/v1/chat/completions" });
    assert.deepEqual(routeFromPath("/v1beta/models/gemini-x:generateContent", none), { provider: "google", upstreamPath: "/v1beta/models/gemini-x:generateContent" });
    assert.equal(routeFromPath("/v1/models", { "anthropic-version": "2023-06-01" })?.provider, "anthropic");
    assert.equal(routeFromPath("/v1/models", none)?.provider, "openai");
    assert.equal(routeFromPath("/admin", none), null);
  });
  it("allows only inference endpoints and refuses path tricks", () => {
    assert.equal(pathAllowed("anthropic", "/v1/messages"), true);
    assert.equal(pathAllowed("anthropic", "/v1/messages/count_tokens"), true);
    assert.equal(pathAllowed("google", "/v1beta/models/gemini-x:streamGenerateContent"), true);
    for (const p of ["/v1/organizations", "/v1/files", "/v1/messages/../organizations", "//v1/messages", "/v1/messages/%2e%2e/x", "/v1\\messages", "v1/messages"]) {
      assert.equal(pathAllowed("anthropic", p), false, p);
    }
    assert.equal(pathAllowed("openai", "/v1/files"), false);
    assert.equal(pathAllowed("openai", "/v1/fine_tuning/jobs"), false);
  });
  it("reads the model from a body or a Google path", () => {
    assert.equal(modelFromRequest("anthropic", "/v1/messages", { model: "claude-x" }), "claude-x");
    assert.equal(modelFromRequest("google", "/v1beta/models/gemini-9:generateContent", {}), "gemini-9");
    assert.equal(modelFromRequest("openai", "/v1/responses", null), undefined);
  });
  it("classifies upstream failures that justify trying another key", () => {
    assert.equal(failureReason(429), "rate_limited");
    assert.equal(failureReason(529), "overloaded");
    assert.equal(failureReason(500), "server_error");
    assert.equal(failureReason(401), "auth");
    assert.equal(failureReason(400), null);
    assert.equal(failureReason(404), null);
    assert.equal(failureReason(200), null);
  });
});

describe("upstream headers", () => {
  it("drops the caller's identity and hop-by-hop headers and injects the provider key", () => {
    const out = buildUpstreamHeaders(
      {
        authorization: "Bearer nhai_secret",
        "x-api-key": "nhai_secret",
        cookie: "sid=1",
        host: "gateway",
        connection: "keep-alive",
        "content-length": "10",
        "x-gateway-admin-token": "t",
        "x-flow-request-id": "r",
        "x-forwarded-for": "1.2.3.4",
        "anthropic-beta": "a,b",
        "user-agent": "claude-cli/2.1.0",
      },
      "anthropic",
      "sk-ant-real",
    );
    assert.equal(out["x-api-key"], "sk-ant-real");
    assert.equal(out["anthropic-beta"], "a,b");
    assert.equal(out["user-agent"], "claude-cli/2.1.0");
    assert.equal(out["anthropic-version"], "2023-06-01");
    assert.equal(out["accept-encoding"], "identity");
    for (const h of ["authorization", "cookie", "host", "connection", "content-length", "x-gateway-admin-token", "x-flow-request-id", "x-forwarded-for"]) {
      assert.equal(out[h], undefined, h);
    }
    assert.equal(buildUpstreamHeaders({}, "openai", "sk-x").authorization, "Bearer sk-x");
    assert.equal(buildUpstreamHeaders({}, "google", "AIza-x")["x-goog-api-key"], "AIza-x");
  });
});

describe("server-sent events", () => {
  it("decodes messages split anywhere, including inside CRLF and multi-byte characters", () => {
    const text = "event: a\r\ndata: {\"x\":\"héllo\"}\r\n\r\ndata: two\ndata: lines\n\n: comment\ndata: last";
    const bytes = Buffer.from(text, "utf8");
    for (let cut = 1; cut < bytes.length; cut += 1) {
      const d = new SseDecoder();
      const got = [...d.push(bytes.subarray(0, cut)), ...d.push(bytes.subarray(cut)), ...d.end()];
      assert.deepEqual(got.map((m) => m.data), ['{"x":"héllo"}', "two\nlines", "last"], `cut at ${cut}`);
      assert.equal(got[0]!.event, "a");
    }
  });
});

describe("usage sniffing", () => {
  it("reads Google usage metadata, folding thinking tokens into output", () => {
    const s = new UsageSniffer("google", true);
    s.push(Buffer.from(`data: {"candidates":[{"content":{"parts":[{"text":"hi"}]}}],"usageMetadata":{"promptTokenCount":100,"cachedContentTokenCount":20,"candidatesTokenCount":10,"thoughtsTokenCount":5},"modelVersion":"gemini-9"}\n\n`));
    const u = s.finish()!;
    assert.deepEqual({ input: u.input, output: u.output, cacheRead: u.cacheRead }, { input: 80, output: 15, cacheRead: 20 });
    assert.equal(u.model, "gemini-9");
  });
  it("returns nothing for an error page and survives garbage", () => {
    const s = new UsageSniffer("anthropic", false);
    s.push(Buffer.from("<html>502</html>"));
    assert.equal(s.finish(), undefined);
    const t = new UsageSniffer("openai", true);
    t.push(Buffer.from("data: not json at all\n\ndata: [DONE]\n\n"));
    assert.equal(t.finish(), undefined);
  });
  it("takes the final cumulative output count on Anthropic streams", () => {
    const s = new UsageSniffer("anthropic", true);
    s.push(Buffer.from(`data: {"type":"message_start","message":{"model":"m","usage":{"input_tokens":7,"output_tokens":1}}}\n\ndata: {"type":"message_delta","usage":{"output_tokens":42}}\n\n`));
    assert.deepEqual(s.finish(), { input: 7, output: 42, cacheRead: 0, cacheWrite: 0, model: "m" });
  });
});

describe("cost", () => {
  const prices = { "claude-sonnet-5-5": { inputPerMTok: 3, outputPerMTok: 15 }, "claude-sonnet": { inputPerMTok: 9, outputPerMTok: 9 } };
  it("uses the longest matching prefix and returns null when nothing matches", () => {
    assert.equal(priceFor(prices, "claude-sonnet-5-5-20260101")?.inputPerMTok, 3);
    assert.equal(priceFor(prices, "claude-sonnet-4")?.inputPerMTok, 9);
    assert.equal(priceFor(prices, "gpt-1"), undefined);
    assert.equal(costUsd(prices, "gpt-1", { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }), null);
    assert.equal(costUsd(prices, undefined, { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }), null);
  });
  it("prices cache tokens at the input price when no cache price is set", () => {
    const c = costUsd(prices, "claude-sonnet-5-5", { input: 1_000_000, output: 0, cacheRead: 1_000_000, cacheWrite: 1_000_000 });
    assert.equal(c, 9);
  });
});

describe("limits", () => {
  it("refills the token bucket over time", () => {
    let t = 0;
    const r = new RateLimiter(60, () => t);
    for (let i = 0; i < 60; i++) assert.equal(r.take("k"), 0);
    assert.ok(r.take("k") > 0, "61st request in the same instant waits");
    t += 1000;
    assert.equal(r.take("k"), 0, "one token per second refilled");
    assert.equal(r.take("other"), 0, "keys are independent");
  });
  it("caps concurrent requests and frees a slot exactly once", () => {
    const c = new ConcurrencyLimiter(2);
    const a = c.acquire("k")!;
    c.acquire("k")!;
    assert.equal(c.acquire("k"), null);
    a();
    a();
    assert.equal(c.total, 1);
    assert.ok(c.acquire("k"));
  });
});

describe("logging", () => {
  it("redacts provider keys, gateway keys, bearer tokens and key= query values", () => {
    const secrets = [
      "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUV",
      "sk-proj-ABCDEFGHIJKLMNOPQRSTUV",
      "nhai_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345",
      "AIzaSyABCDEFGHIJKLMNOPQRSTUVWXYZ0123",
      "Bearer abcdefghijklmnopqrstuvwxyz",
      "https://x.test/v1beta/models/m:generateContent?key=SUPERSECRETVALUE&alt=sse",
    ];
    const lines: string[] = [];
    const log = createLogger("debug", (l) => lines.push(l));
    for (const s of secrets) log.info("event " + s, { detail: s });
    const out = lines.join("\n");
    for (const s of ["ABCDEFGHIJKLMNOPQRSTUV", "SUPERSECRETVALUE", "abcdefghijklmnopqrstuvwxyz"]) assert.ok(!out.includes(s), `leaked ${s}`);
    assert.equal(redact("nothing secret here"), "nothing secret here");
  });
});

describe("configuration", () => {
  const base = { GATEWAY_MASTER_KEY: randomBytes(32).toString("base64") };
  it("loads with only a master key and sensible defaults", () => {
    const cfg = loadConfig(base);
    assert.equal(cfg.port, 8787);
    assert.equal(cfg.upstreams.anthropic.origin, "https://api.anthropic.com");
    // The PMS role is display-only, so nobody is an admin by role unless ADMIN_ROLES says so.
    assert.deepEqual(cfg.adminRoles, []);
    assert.equal(cfg.identityCacheMs, 15_000);
    assert.equal(cfg.identityStaleMs, 300_000);
    assert.equal(cfg.egressProxyUrl, undefined);
  });
  it("refuses to start without a valid master key, saying what to do", () => {
    assert.throws(() => loadConfig({}), /GATEWAY_MASTER_KEY/);
    assert.throws(() => loadConfig({ GATEWAY_MASTER_KEY: Buffer.from("short").toString("base64") }), /gen-key/);
  });
  it("refuses to start with PMS but no workspace allow-list, unless it is explicitly opened up", () => {
    assert.throws(() => loadConfig({ ...base, PMS_ORIGIN: "https://pms.example.com" }), /ALLOWED_WORKSPACES/);
    assert.deepEqual(loadConfig({ ...base, PMS_ORIGIN: "https://pms.example.com", ALLOWED_WORKSPACES: "acme" }).allowedWorkspaces, ["acme"]);
    assert.deepEqual(loadConfig({ ...base, PMS_ORIGIN: "https://pms.example.com", ALLOWED_WORKSPACES: "*" }).allowedWorkspaces, ["*"]);
  });
  it("treats blank values, as copied from .env.example, as not set", () => {
    const cfg = loadConfig({
      ...base,
      PMS_ORIGIN: "",
      ADMIN_BOOTSTRAP_TOKEN: "",
      EGRESS_PROXY_URL: "",
      EXPECTED_EGRESS_IP: "   ",
      PUBLIC_BASE_URL: "",
      ADMIN_ROLES: "",
      GATEWAY_MASTER_KEY_PREVIOUS: "",
      PORT: "",
    });
    assert.equal(cfg.pmsOrigin, undefined);
    assert.equal(cfg.adminBootstrapToken, undefined);
    assert.equal(cfg.egressProxyUrl, undefined);
    assert.equal(cfg.expectedEgressIp, undefined);
    assert.equal(cfg.publicBaseUrl, undefined);
    assert.equal(cfg.previousMasterKey, undefined);
    assert.deepEqual(cfg.adminRoles, []);
    assert.equal(cfg.port, 8787);
    // A blank master key is the same as a missing one, and still refuses to start.
    assert.throws(() => loadConfig({ GATEWAY_MASTER_KEY: "" }), /GATEWAY_MASTER_KEY/);
  });
  it("rejects a bootstrap token that is too short to be safe", () => {
    assert.throws(() => loadConfig({ ...base, ADMIN_BOOTSTRAP_TOKEN: "short" }), /ADMIN_BOOTSTRAP_TOKEN/);
  });
});

describe("sqlite store", () => {
  it("sums usage per scope and period, and purges old rows", () => {
    const store = new SqliteStore(":memory:");
    const e = (ts: number, userId: string, costUsd: number | null) => ({
      ts, requestId: `r${ts}${userId}`, workspaceId: "w", userId, teamId: null, flowKeyId: null, surface: "anthropic" as const, alias: null,
      provider: "anthropic" as const, credentialId: "c", model: "m", status: 200, outcome: "ok", stream: false,
      input: 10, output: 5, cacheRead: 0, cacheWrite: 0, costUsd, latencyMs: 1, ttfbMs: null, attempts: 1,
    });
    store.insertUsage(e(1000, "a", 1.5));
    store.insertUsage(e(2000, "a", null));
    store.insertUsage(e(3000, "b", 2));
    assert.deepEqual(store.sumUsage({ userId: "a" }), { requests: 2, tokens: 30, costUsd: 1.5, unpricedRequests: 1 });
    assert.equal(store.sumUsage({ since: 2500 }).requests, 1);
    assert.equal(store.usageGroups({}, "user", 10)[0]!.key, "b");
    assert.equal(store.purgeUsageBefore(2500), 2);
    assert.equal(store.sumUsage({}).requests, 1);
    store.close();
  });
});
