import assert from "./assert.ts";
import { after, before, describe, it } from "node:test";
import { killSwitchSchema, policySchema } from "../src/types.ts";
import {
  ANTHROPIC_EVENTS,
  OPENAI_EVENTS,
  SECRET_ANTHROPIC_1,
  SECRET_ANTHROPIC_2,
  SECRET_OPENAI,
  addCredential,
  anthropicCall,
  consoleCall,
  json,
  makeKey,
  readChunks,
  setPrices,
  sleep,
  startHarness,
  streamEvents,
  waitForUsage,
  type Harness,
} from "./helpers.ts";

describe("relay", () => {
  const setKill = (v: unknown): void => h.deps.settings.setKillSwitch(killSwitchSchema.parse(v));
  const setPolicy = (v: unknown): void => h.deps.settings.setPolicy(policySchema.parse(v));
  let h: Harness;
  let aliceKey: string;
  let cred1: string;

  before(async () => {
    h = await startHarness();
    setPrices(h);
    cred1 = await addCredential(h, "anthropic", SECRET_ANTHROPIC_1, "primary");
    aliceKey = await makeKey(h, "alice");
  });
  after(async () => {
    await h.close();
  });

  const reset = (): void => {
    h.anthropic.seen.length = 0;
    h.openai.seen.length = 0;
    h.deps.rate.take = () => 0;
    setKill({});
    for (const b of h.deps.store.listBudgets()) h.deps.store.deleteBudget(b.id);
    h.deps.budgets.invalidate();
    h.deps.router.invalidate();
  };

  it("rejects a missing or invalid gateway key in the provider's own error shape", async () => {
    reset();
    const none = await fetch(`${h.base}/v1/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(none.status, 401);
    const body = (await none.json()) as any;
    assert.equal(body.type, "error");
    assert.equal(body.error.type, "authentication_error");

    const wrong = await anthropicCall(h, "nhai_" + "x".repeat(43), { model: "claude-sonnet-5-5" });
    assert.equal(wrong.status, 401);
    // A real provider key sent to the gateway is not a gateway key either.
    const provider = await anthropicCall(h, SECRET_ANTHROPIC_1, { model: "claude-sonnet-5-5" });
    assert.equal(provider.status, 401);
    assert.equal(h.anthropic.seen.length, 0, "nothing reached the provider");
  });

  it("swaps the credential, forwards everything else unchanged and strips the client's identity", async () => {
    reset();
    h.anthropic.handle((_req, res) => json(res, 200, { id: "msg_1", model: "claude-sonnet-5-5", usage: { input_tokens: 5, output_tokens: 7 } }));
    const payload = { model: "claude-sonnet-5-5", max_tokens: 10, messages: [{ role: "user", content: "hi" }] };
    const raw = JSON.stringify(payload);
    const res = await fetch(`${h.base}/v1/messages?beta=true`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": aliceKey,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "prompt-caching-2024-07-31,some-future-flag",
        "x-custom-client-header": "keep-me",
        cookie: "sid=alice",
        "x-forwarded-for": "10.0.0.9",
      },
      body: raw,
    });
    assert.equal(res.status, 200);
    assert.ok(res.headers.get("x-flow-request-id"));
    await res.text();
    const seen = h.anthropic.seen[0]!;
    assert.equal(seen.url, "/v1/messages?beta=true");
    assert.equal(seen.headers["x-api-key"], SECRET_ANTHROPIC_1, "the stored provider key is used");
    assert.ok(!JSON.stringify(seen.headers).includes(aliceKey), "the gateway key never leaves");
    assert.equal(seen.headers["anthropic-beta"], "prompt-caching-2024-07-31,some-future-flag");
    assert.equal(seen.headers["anthropic-version"], "2023-06-01");
    assert.equal(seen.headers["x-custom-client-header"], "keep-me");
    assert.equal(seen.headers.cookie, undefined);
    assert.equal(seen.headers["x-forwarded-for"], undefined);
    assert.equal(seen.body.toString("utf8"), raw, "body bytes are untouched when policy does not rewrite");
  });

  it("works under an explicit provider prefix as well as the bare path", async () => {
    reset();
    h.anthropic.handle((_req, res) => json(res, 200, { id: "m", usage: { input_tokens: 1, output_tokens: 1 } }));
    const res = await fetch(`${h.base}/anthropic/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${aliceKey}`, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "claude-sonnet-5-5" }),
    });
    assert.equal(res.status, 200);
    assert.equal(h.anthropic.seen[0]!.url, "/v1/messages");
    assert.equal(h.anthropic.seen[0]!.headers.authorization, undefined);
  });

  it("only relays inference paths", async () => {
    reset();
    for (const path of ["/anthropic/v1/organizations/members", "/anthropic/v1/messages/../../admin", "/openai/v1/files", "/anthropic//v1/messages"]) {
      const res = await fetch(`${h.base}${path}`, { method: "POST", headers: { "x-api-key": aliceKey, "content-type": "application/json" }, body: "{}" });
      assert.equal(res.status, 404, path);
    }
    assert.equal(h.anthropic.seen.length, 0);
    assert.equal(h.openai.seen.length, 0);
  });

  it("streams: the first bytes reach the client while the provider is still sending", async () => {
    reset();
    let providerFinishedAt = 0;
    h.anthropic.handle(async (_req, res) => {
      await streamEvents(res, ANTHROPIC_EVENTS, 120);
      providerFinishedAt = Date.now();
    });
    const res = await anthropicCall(h, aliceKey, { model: "claude-sonnet-5-5", stream: true });
    assert.equal(res.headers.get("content-type"), "text/event-stream");
    const chunks = await readChunks(res);
    assert.ok(chunks.length >= 3, `expected several chunks, got ${chunks.length}`);
    assert.ok(chunks[0]!.at < providerFinishedAt - 150, "first chunk arrived well before the provider finished");
    const all = chunks.map((c) => c.text).join("");
    assert.equal(all, ANTHROPIC_EVENTS.join(""), "the stream is relayed byte for byte");
  });

  it("meters usage and cost from the Anthropic stream", async () => {
    reset();
    h.deps.store.purgeUsageBefore(Date.now() + 1000);
    h.anthropic.handle((_req, res) => streamEvents(res, ANTHROPIC_EVENTS));
    const res = await anthropicCall(h, aliceKey, { model: "claude-sonnet-5-5", stream: true });
    await res.text();
    const [row] = await waitForUsage(h);
    assert.ok(row);
    assert.equal(row.userId, "u-alice");
    assert.equal(row.surface, "anthropic");
    assert.equal(row.outcome, "ok");
    assert.equal(row.input, 100);
    assert.equal(row.output, 25);
    assert.equal(row.cacheRead, 40);
    assert.equal(row.cacheWrite, 10);
    assert.equal(row.stream, true);
    assert.equal(row.credentialId, cred1);
    // (100*3 + 25*15 + 40*0.3 + 10*3.75) / 1e6
    assert.ok(Math.abs((row.costUsd ?? 0) - 0.0007245) < 1e-9, `cost ${row.costUsd}`);
  });

  it("meters a non-streaming JSON response", async () => {
    reset();
    h.deps.store.purgeUsageBefore(Date.now() + 1000);
    h.anthropic.handle((_req, res) =>
      json(res, 200, { id: "m", model: "claude-haiku-5-5", usage: { input_tokens: 1000, output_tokens: 500 } }),
    );
    const res = await anthropicCall(h, aliceKey, { model: "claude-haiku-5-5" });
    await res.text();
    const [row] = await waitForUsage(h);
    assert.equal(row?.stream, false);
    assert.equal(row?.input, 1000);
    assert.equal(row?.output, 500);
    assert.ok(Math.abs((row?.costUsd ?? 0) - (1000 * 1 + 500 * 5) / 1e6) < 1e-12);
  });

  it("leaves cost empty (not zero) for a model without a price", async () => {
    reset();
    h.deps.store.purgeUsageBefore(Date.now() + 1000);
    h.anthropic.handle((_req, res) => json(res, 200, { model: "claude-mystery-9", usage: { input_tokens: 10, output_tokens: 10 } }));
    await (await anthropicCall(h, aliceKey, { model: "claude-mystery-9" })).text();
    const [row] = await waitForUsage(h);
    assert.equal(row?.costUsd, null);
  });

  it("relays OpenAI Responses streams and meters them, with cached tokens split out", async () => {
    reset();
    h.deps.store.purgeUsageBefore(Date.now() + 1000);
    await addCredential(h, "openai", SECRET_OPENAI, "codex");
    h.openai.handle((_req, res) => streamEvents(res, OPENAI_EVENTS));
    const res = await fetch(`${h.base}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${aliceKey}` },
      body: JSON.stringify({ model: "gpt-test-1", stream: true, input: "hi" }),
    });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), OPENAI_EVENTS.join(""));
    assert.equal(h.openai.seen[0]!.headers.authorization, `Bearer ${SECRET_OPENAI}`);
    const [row] = await waitForUsage(h);
    assert.equal(row?.provider, "openai");
    assert.equal(row?.input, 150);
    assert.equal(row?.cacheRead, 50);
    assert.equal(row?.output, 30);
    assert.ok(Math.abs((row?.costUsd ?? 0) - (150 * 2 + 30 * 8 + 50 * 0.5) / 1e6) < 1e-12);
  });

  it("fails over to the next key when a provider key is rate limited, before any byte is sent", async () => {
    reset();
    const second = await addCredential(h, "anthropic", SECRET_ANTHROPIC_2, "secondary");
    h.anthropic.handle((req, res) => {
      if (req.headers["x-api-key"] === SECRET_ANTHROPIC_1) return json(res, 429, { type: "error", error: { type: "rate_limit_error", message: "slow down" } }, { "retry-after": "30" });
      return json(res, 200, { id: "ok", usage: { input_tokens: 1, output_tokens: 1 } });
    });
    // Make the first key the preferred one.
    h.deps.store.updateCredential(second, { lastUsedAt: Date.now() });
    h.deps.router.invalidate();
    const res = await anthropicCall(h, aliceKey, { model: "claude-sonnet-5-5" });
    assert.equal(res.status, 200);
    await res.text();
    const keysTried = h.anthropic.seen.map((s) => s.headers["x-api-key"]);
    assert.deepEqual(keysTried, [SECRET_ANTHROPIC_1, SECRET_ANTHROPIC_2]);
    const cooled = h.deps.store.getCredential(cred1)!;
    assert.ok(cooled.cooldownUntil > Date.now() + 25_000, "the limited key is cooled down for the provider's retry-after");
    // The next request skips the cooling key.
    h.anthropic.seen.length = 0;
    await (await anthropicCall(h, aliceKey, { model: "claude-sonnet-5-5" })).text();
    assert.deepEqual(h.anthropic.seen.map((s) => s.headers["x-api-key"]), [SECRET_ANTHROPIC_2]);
    h.deps.store.deleteCredential(second);
    h.deps.store.updateCredential(cred1, { cooldownUntil: 0 });
    h.deps.router.invalidate();
  });

  it("passes the provider's error through untouched when no other key is left", async () => {
    reset();
    h.anthropic.handle((_req, res) =>
      json(res, 429, { type: "error", error: { type: "rate_limit_error", message: "provider says slow down" } }, { "retry-after": "12" }),
    );
    const res = await anthropicCall(h, aliceKey, { model: "claude-sonnet-5-5" });
    assert.equal(res.status, 429);
    assert.equal(res.headers.get("retry-after"), "12");
    assert.equal(((await res.json()) as any).error.message, "provider says slow down");
    h.deps.store.updateCredential(cred1, { cooldownUntil: 0 });
    h.deps.router.invalidate();
  });

  it("does not fail over once the first byte has been sent", async () => {
    reset();
    const second = await addCredential(h, "anthropic", SECRET_ANTHROPIC_2, "secondary");
    h.deps.store.updateCredential(second, { lastUsedAt: Date.now() + 1000 });
    h.deps.router.invalidate();
    h.anthropic.handle(async (req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(ANTHROPIC_EVENTS[0]!);
      await sleep(40);
      req.socket.destroy(); // the provider dies mid-stream
    });
    const res = await anthropicCall(h, aliceKey, { model: "claude-sonnet-5-5", stream: true });
    assert.equal(res.status, 200);
    await assert.rejects(res.text(), "the client sees the connection break, not a silent continuation elsewhere");
    assert.equal(h.anthropic.seen.length, 1, "no second attempt was made");
    const [row] = await waitForUsage(h, 1);
    assert.equal(row?.outcome, "upstream_stream_error");
    h.deps.store.deleteCredential(second);
    h.deps.router.invalidate();
  });

  it("applies the kill switch (global, per provider, per user)", async () => {
    reset();
    h.anthropic.handle((_req, res) => json(res, 200, { usage: { input_tokens: 1, output_tokens: 1 } }));
    setKill({ global: true, message: "Paused for maintenance", providers: {}, users: [] });
    let res = await anthropicCall(h, aliceKey, { model: "claude-sonnet-5-5" });
    assert.equal(res.status, 403);
    assert.equal(((await res.json()) as any).error.message, "Paused for maintenance");
    setKill({ global: false, providers: { anthropic: true }, users: [] });
    assert.equal((await anthropicCall(h, aliceKey, { model: "x" })).status, 403);
    setKill({ global: false, providers: {}, users: ["u-alice"] });
    assert.equal((await anthropicCall(h, aliceKey, { model: "x" })).status, 403);
    setKill({});
    assert.equal((await anthropicCall(h, aliceKey, { model: "x" })).status, 200);
    assert.equal(h.anthropic.seen.length, 1, "only the final, allowed request reached the provider");
  });

  it("stops a user whose budget is used up, and degrades models past the soft threshold", async () => {
    reset();
    h.deps.store.purgeUsageBefore(Date.now() + 1000);
    setPolicy({
      allowedModels: [],
      deniedModels: [],
      rewrites: {},
      degradeRewrites: { "claude-sonnet-5-5": "claude-haiku-5-5" },
      teamOverrides: {},
      agent: { defaultAlias: "flow/balanced", strategy: "priority", aliases: { "flow/balanced": { targets: [{ provider: "anthropic", model: "claude-sonnet-5-5" }] } }, degrade: {} },
    });
    h.deps.store.upsertBudget({
      id: "b1",
      scope: "user",
      scopeId: "u-alice",
      period: "month",
      limitUsd: 0.001,
      limitTokens: null,
      softPct: 50,
      createdAt: 1,
      updatedAt: 1,
    });
    h.anthropic.handle((_req, res) => json(res, 200, { model: "claude-sonnet-5-5", usage: { input_tokens: 100, output_tokens: 25 } }));
    // Nothing spent yet: unchanged model.
    await (await anthropicCall(h, aliceKey, { model: "claude-sonnet-5-5" })).text();
    assert.equal(JSON.parse(h.anthropic.seen[0]!.body.toString()).model, "claude-sonnet-5-5");
    await waitForUsage(h, 1);
    // That request cost (100*3+25*15)/1e6 = 0.000675 > 50% of 0.001, so the next one is degraded.
    h.deps.budgets.invalidate();
    await (await anthropicCall(h, aliceKey, { model: "claude-sonnet-5-5" })).text();
    assert.equal(JSON.parse(h.anthropic.seen[1]!.body.toString()).model, "claude-haiku-5-5");
    await waitForUsage(h, 2);
    // The two requests together cost 0.00135, past the 0.001 limit, so the next one is stopped.
    h.deps.budgets.invalidate();
    const blocked = await anthropicCall(h, aliceKey, { model: "claude-sonnet-5-5" });
    assert.equal(blocked.status, 403);
    assert.match(((await blocked.json()) as any).error.message, /budget is used up/);
    assert.equal(h.anthropic.seen.length, 2, "the blocked request never reached the provider");
    // Someone else is unaffected.
    const bobKey = await makeKey(h, "bob");
    assert.equal((await anthropicCall(h, bobKey, { model: "claude-sonnet-5-5" })).status, 200);
  });

  it("enforces model allow, deny and rewrite rules", async () => {
    reset();
    setPolicy({
      allowedModels: ["claude-sonnet", "claude-haiku", "claude-opus"],
      deniedModels: ["claude-opus"],
      rewrites: { "claude-sonnet-4-5": "claude-sonnet-5-5" },
      degradeRewrites: {},
      teamOverrides: {},
      agent: { defaultAlias: "flow/balanced", strategy: "priority", aliases: { "flow/balanced": { targets: [{ provider: "anthropic", model: "claude-sonnet-5-5" }] } }, degrade: {} },
    });
    h.anthropic.handle((_req, res) => json(res, 200, { usage: { input_tokens: 1, output_tokens: 1 } }));
    const denied = await anthropicCall(h, aliceKey, { model: "claude-opus-5-5" });
    assert.equal(denied.status, 403);
    const unknown = await anthropicCall(h, aliceKey, { model: "gpt-5" });
    assert.equal(unknown.status, 403);
    const rewritten = await anthropicCall(h, aliceKey, { model: "claude-sonnet-4-5", max_tokens: 5 });
    assert.equal(rewritten.status, 200);
    await rewritten.text();
    const forwarded = JSON.parse(h.anthropic.seen[0]!.body.toString());
    assert.equal(forwarded.model, "claude-sonnet-5-5");
    assert.equal(forwarded.max_tokens, 5, "other fields are preserved");
  });

  it("rate limits per key and caps concurrency", async () => {
    reset();
    setPolicy({ allowedModels: [], deniedModels: [], rewrites: {}, degradeRewrites: {}, teamOverrides: {}, agent: { defaultAlias: "flow/balanced", strategy: "priority", aliases: { "flow/balanced": { targets: [{ provider: "anthropic", model: "x" }] } }, degrade: {} } });
    const { RateLimiter, ConcurrencyLimiter } = await import("../src/limits.ts");
    const savedRate = h.deps.rate;
    const savedConc = h.deps.concurrency;
    (h.deps as any).rate = new RateLimiter(2);
    (h.deps as any).concurrency = new ConcurrencyLimiter(1);
    try {
      h.anthropic.handle(async (_req, res) => {
        await sleep(150);
        json(res, 200, { usage: { input_tokens: 1, output_tokens: 1 } });
      });
      const first = anthropicCall(h, aliceKey, { model: "x" });
      await sleep(30);
      const second = await anthropicCall(h, aliceKey, { model: "x" });
      assert.equal(second.status, 429, "second concurrent request is refused");
      assert.ok(second.headers.get("retry-after"));
      await (await first).text();
      const third = await anthropicCall(h, aliceKey, { model: "x" }); // bucket of 2 is now empty
      assert.equal(third.status, 429);
    } finally {
      (h.deps as any).rate = savedRate;
      (h.deps as any).concurrency = savedConc;
    }
  });

  it("returns a clear error when no provider key is configured", async () => {
    reset();
    const res = await fetch(`${h.base}/v1beta/models/gemini-test:generateContent`, {
      method: "POST",
      headers: { "x-goog-api-key": aliceKey, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(res.status, 503);
    assert.match(((await res.json()) as any).error.message, /No google key is configured/);
  });

  it("reads a gateway key from the query string for Google clients and does not forward it", async () => {
    reset();
    const gk = await addCredential(h, "google", "AIzaSyTESTKEY-GOOGLE-DDDDDDDDDDDDDDDDDD");
    h.google.handle((_req, res) => json(res, 200, { candidates: [], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4 } }));
    const res = await fetch(`${h.base}/v1beta/models/gemini-test:generateContent?key=${aliceKey}&alt=json`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(res.status, 200);
    const seen = h.google.seen[0]!;
    assert.ok(!seen.url.includes(aliceKey), "gateway key removed from the query string");
    assert.ok(seen.url.includes("alt=json"));
    assert.equal(seen.headers["x-goog-api-key"], "AIzaSyTESTKEY-GOOGLE-DDDDDDDDDDDDDDDDDD");
    await consoleCall(h, "admin", "DELETE", `/credentials/${gk}`);
  });

  it("with a single provider key, one person's 429 does not lock everyone else out", async () => {
    reset();
    h.deps.store.updateCredential(cred1, { cooldownUntil: 0, health: "ok" });
    h.deps.router.invalidate();
    let n = 0;
    h.anthropic.handle((_req, res) =>
      n++ === 0
        ? json(res, 429, { type: "error", error: { type: "rate_limit_error", message: "provider limit" } }, { "retry-after": "30" })
        : json(res, 200, { usage: { input_tokens: 1, output_tokens: 1 } }),
    );
    assert.equal((await anthropicCall(h, aliceKey, { model: "claude-sonnet-5-5" })).status, 429);
    assert.ok(h.deps.store.getCredential(cred1)!.cooldownUntil > Date.now(), "the key is marked as cooling");
    const bobKey = await makeKey(h, "bob");
    const next = await anthropicCall(h, bobKey, { model: "claude-sonnet-5-5" });
    assert.equal(next.status, 200, "the provider is still asked, and its answer is what the caller sees");
    assert.equal(h.anthropic.seen.length, 2);
    h.deps.store.updateCredential(cred1, { cooldownUntil: 0 });
    h.deps.router.invalidate();
  });

  it("does not take a key out of rotation for a 403 (often about the request, not the key)", async () => {
    reset();
    h.deps.store.updateCredential(cred1, { cooldownUntil: 0, health: "ok" });
    h.deps.router.invalidate();
    h.anthropic.handle((_req, res) => json(res, 403, { type: "error", error: { type: "permission_error", message: "model not enabled for this key" } }));
    const res = await anthropicCall(h, aliceKey, { model: "claude-sonnet-5-5" });
    assert.equal(res.status, 403);
    assert.equal(((await res.json()) as any).error.message, "model not enabled for this key", "the provider's own message");
    assert.equal(h.deps.store.getCredential(cred1)!.cooldownUntil, 0);
    assert.equal(h.deps.store.getCredential(cred1)!.health, "ok");
  });

  it("applies model rules whatever content type the client declares, and fails closed when it cannot read the model", async () => {
    reset();
    setPolicy({
      allowedModels: [],
      deniedModels: ["claude-opus", "gemini-pro"],
      rewrites: {},
      degradeRewrites: {},
      teamOverrides: {},
      agent: { defaultAlias: "flow/balanced", strategy: "priority", aliases: { "flow/balanced": { targets: [{ provider: "anthropic", model: "x" }] } }, degrade: {} },
    });
    h.anthropic.handle((_req, res) => json(res, 200, { usage: { input_tokens: 1, output_tokens: 1 } }));
    const post = (body: string, headers: Record<string, string>): Promise<Response> =>
      fetch(`${h.base}/v1/messages`, { method: "POST", headers: { "x-api-key": aliceKey, "anthropic-version": "2023-06-01", ...headers }, body });

    const textPlain = await post(JSON.stringify({ model: "claude-opus-5-5" }), { "content-type": "text/plain" });
    assert.equal(textPlain.status, 403, "a denied model cannot slip through with another content type");
    const noType = await post(JSON.stringify({ model: "claude-opus-5-5" }), {});
    assert.equal(noType.status, 403);
    const noModel = await post(JSON.stringify({ max_tokens: 5 }), { "content-type": "application/json" });
    assert.equal(noModel.status, 400, "no model to check means no request");
    const gz = await post("not really gzip", { "content-type": "application/json", "content-encoding": "gzip" });
    assert.equal(gz.status, 400);
    assert.match(((await gz.json()) as any).error.message, /Compressed request bodies/);
    const garbage = await post("{not json", { "content-type": "text/plain" });
    assert.equal(garbage.status, 400);
    assert.equal(h.anthropic.seen.length, 0, "none of these reached the provider");

    // Google carries the model in the path, possibly percent-encoded.
    const encoded = await fetch(`${h.base}/v1beta/models/gemini%2Dpro:generateContent`, {
      method: "POST",
      headers: { "x-goog-api-key": aliceKey, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(encoded.status, 403);
    // Without any model rules, a body with no model is simply relayed.
    setPolicy({ allowedModels: [], deniedModels: [], rewrites: {}, degradeRewrites: {}, teamOverrides: {}, agent: { defaultAlias: "flow/balanced", strategy: "priority", aliases: { "flow/balanced": { targets: [{ provider: "anthropic", model: "x" }] } }, degrade: {} } });
    assert.equal((await post(JSON.stringify({ max_tokens: 5 }), { "content-type": "application/json" })).status, 200);
  });

  it("records a stream with no usage as unmetered (cost empty), not as $0", async () => {
    reset();
    h.deps.store.purgeUsageBefore(Date.now() + 1000);
    await addCredential(h, "openai", SECRET_OPENAI, "codex");
    h.openai.handle((_req, res) =>
      streamEvents(res, [`data: {"model":"gpt-test-1","choices":[{"delta":{"content":"x"}}]}\n\n`, "data: [DONE]\n\n"]),
    );
    const res = await fetch(`${h.base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${aliceKey}` },
      body: JSON.stringify({ model: "gpt-test-1", stream: true, messages: [] }),
    });
    await res.text();
    const [row] = await waitForUsage(h);
    assert.equal(row?.costUsd, null);
    assert.equal(row?.input, 0);
    assert.equal(row?.model, "gpt-test-1", "the model is still recorded");
    const sum = h.deps.store.sumUsage({});
    assert.equal(sum.unpricedRequests, 1, "it shows up as unpriced so the dashboard can say spend is understated");
  });

  it("relays count_tokens without recording it as usage", async () => {
    reset();
    h.deps.store.purgeUsageBefore(Date.now() + 1000);
    h.anthropic.handle((_req, res) => json(res, 200, { input_tokens: 42 }));
    const res = await anthropicCall(h, aliceKey, { model: "claude-sonnet-5-5", messages: [] }, {}, "/v1/messages/count_tokens");
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { input_tokens: 42 });
    await sleep(100);
    assert.equal(h.deps.store.listUsage({}, 10).length, 0);
  });

  it("never writes a provider key or a gateway key to the logs", async () => {
    const all = h.logs.join("\n");
    for (const secret of [SECRET_ANTHROPIC_1, SECRET_ANTHROPIC_2, SECRET_OPENAI, aliceKey]) {
      assert.ok(!all.includes(secret), `a secret appeared in the logs: ${secret.slice(0, 12)}…`);
    }
    assert.ok(all.length > 0, "the test did capture log lines");
  });
});
