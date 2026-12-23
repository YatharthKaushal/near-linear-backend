import assert from "./assert.ts";
import { after, before, describe, it } from "node:test";
import { policySchema } from "../src/types.ts";
import {
  ANTHROPIC_EVENTS,
  OPENAI_EVENTS,
  SECRET_ANTHROPIC_1,
  SECRET_OPENAI,
  addCredential,
  consoleCall,
  json,
  ORIGIN,
  setPrices,
  sleep,
  startHarness,
  streamEvents,
  waitForUsage,
  type Harness,
} from "./helpers.ts";

interface AgentEvent {
  type: string;
  [k: string]: unknown;
}

async function chat(h: Harness, who: string, body: unknown): Promise<{ status: number; events: AgentEvent[]; json: any; cacheControl?: string | null }> {
  const res = await fetch(`${h.base}/console/chat`, {
    method: "POST",
    headers: { cookie: `sid=${who}`, origin: ORIGIN, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    return { status: res.status, events: [], json: JSON.parse(text) };
  }
  const events = text
    .split("\n\n")
    .filter((b) => b.startsWith("data: "))
    .map((b) => JSON.parse(b.slice(6)) as AgentEvent);
  return { status: res.status, events, json: undefined, cacheControl: res.headers.get("cache-control") };
}

const messages = [{ role: "user", content: "hello" }];

describe("flow agent chat", () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
    setPrices(h);
    await addCredential(h, "anthropic", SECRET_ANTHROPIC_1, "claude");
    await addCredential(h, "openai", SECRET_OPENAI, "codex");
    h.deps.settings.setPolicy(
      policySchema.parse({
        agent: {
          defaultAlias: "flow/balanced",
          strategy: "priority",
          aliases: {
            "flow/balanced": {
              targets: [
                { provider: "anthropic", model: "claude-sonnet-5-5" },
                { provider: "openai", model: "gpt-test-1" },
              ],
            },
            "flow/fast": { targets: [{ provider: "anthropic", model: "claude-haiku-5-5" }] },
            "flow/deep": { targets: [{ provider: "anthropic", model: "claude-opus-5-5" }] },
          },
          degrade: { "flow/deep": "flow/fast" },
        },
      }),
    );
  });
  after(async () => {
    await h.close();
  });
  const reset = (): void => {
    h.anthropic.seen.length = 0;
    h.openai.seen.length = 0;
    h.deps.store.purgeUsageBefore(Date.now() + 1000);
    for (const c of h.deps.store.listCredentials()) h.deps.store.updateCredential(c.id, { cooldownUntil: 0, health: "ok" });
    h.deps.settings.setKillSwitch({ global: false, providers: {}, users: [] });
    for (const b of h.deps.store.listBudgets()) h.deps.store.deleteBudget(b.id);
    h.deps.budgets.invalidate();
    h.deps.router.invalidate();
  };

  it("streams normalised events from Anthropic and records usage against the agent surface", async () => {
    reset();
    h.anthropic.handle((_req, res) => streamEvents(res, ANTHROPIC_EVENTS));
    const r = await chat(h, "alice", { messages, system: "Be brief.", maxTokens: 50 });
    assert.equal(r.status, 200);
    assert.equal(r.events[0]!.type, "meta");
    assert.equal(r.events[0]!.provider, "anthropic");
    assert.ok(r.cacheControl?.includes("no-transform"), "the stream is marked no-transform so proxies and Next's compression do not buffer it");
    assert.equal(r.events[0]!.alias, "flow/balanced");
    const text = r.events.filter((e) => e.type === "delta").map((e) => e.text).join("");
    assert.equal(text, "Hello world");
    const done = r.events.at(-1)!;
    assert.equal(done.type, "done");
    assert.deepEqual(done.usage, { input: 100, output: 25, cacheRead: 40, cacheWrite: 10 });
    assert.ok(Math.abs((done.costUsd as number) - 0.0007245) < 1e-9, "cost reported");

    const sent = JSON.parse(h.anthropic.seen[0]!.body.toString());
    assert.equal(sent.model, "claude-sonnet-5-5");
    assert.equal(sent.stream, true);
    assert.equal(sent.max_tokens, 50);
    assert.equal(sent.system, "Be brief.");
    assert.equal(h.anthropic.seen[0]!.headers["x-api-key"], SECRET_ANTHROPIC_1);

    const [row] = await waitForUsage(h);
    assert.equal(row?.surface, "agent");
    assert.equal(row?.alias, "flow/balanced");
    assert.equal(row?.userId, "u-alice");
    assert.equal(row?.outcome, "ok");
    assert.equal(row?.flowKeyId, null);
  });

  it("falls over to another provider when the first is overloaded, before any text is sent", async () => {
    reset();
    h.anthropic.handle((_req, res) => json(res, 529, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }));
    h.openai.handle((_req, res) => streamEvents(res, OPENAI_EVENTS));
    const r = await chat(h, "alice", { messages });
    assert.equal(r.status, 200);
    assert.equal(r.events[0]!.provider, "openai");
    assert.equal(r.events[0]!.model, "gpt-test-1");
    assert.equal(r.events.filter((e) => e.type === "delta").map((e) => e.text).join(""), "Hi there");
    const sent = JSON.parse(h.openai.seen[0]!.body.toString());
    assert.equal(h.openai.seen[0]!.url, "/v1/responses");
    assert.equal(sent.stream, true);
    assert.deepEqual(sent.input, [{ role: "user", content: "hello" }]);
    assert.deepEqual(r.events.at(-1)!.usage, { input: 150, output: 30, cacheRead: 50, cacheWrite: 0 });
    const [row] = await waitForUsage(h);
    assert.equal(row?.provider, "openai");
    assert.equal(row?.attempts, 2);
  });

  it("moves on when the provider's stream errors before the first text", async () => {
    reset();
    h.anthropic.handle((_req, res) =>
      streamEvents(res, [
        `event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n`,
      ]),
    );
    h.openai.handle((_req, res) => streamEvents(res, OPENAI_EVENTS));
    const r = await chat(h, "alice", { messages });
    assert.equal(r.events[0]!.provider, "openai");
    assert.equal(r.events.at(-1)!.type, "done");
  });

  it("does not switch provider once text has been sent; the client gets an error event", async () => {
    reset();
    h.anthropic.handle((_req, res) =>
      streamEvents(res, [
        ANTHROPIC_EVENTS[0]!,
        ANTHROPIC_EVENTS[1]!,
        `event: error\ndata: {"type":"error","error":{"type":"api_error","message":"Internal server error"}}\n\n`,
      ]),
    );
    h.openai.handle((_req, res) => streamEvents(res, OPENAI_EVENTS));
    const r = await chat(h, "alice", { messages });
    assert.equal(r.events[0]!.provider, "anthropic");
    assert.equal(r.events.at(-1)!.type, "error");
    assert.equal(r.events.filter((e) => e.type === "delta").length, 1);
    assert.equal(h.openai.seen.length, 0, "no second provider was asked");
    const [row] = await waitForUsage(h);
    assert.equal(row?.outcome, "upstream_stream_error");
  });

  it("answers 503 when every target is down", async () => {
    reset();
    h.anthropic.handle((_req, res) => json(res, 529, { type: "error", error: { type: "overloaded_error", message: "x" } }));
    h.openai.handle((_req, res) => json(res, 500, { error: { message: "boom" } }));
    const r = await chat(h, "alice", { messages });
    assert.equal(r.status, 503);
    assert.equal(r.json.error.code, "no_upstream");
  });

  it("reports a request the provider rejects instead of trying other keys", async () => {
    reset();
    h.anthropic.handle((_req, res) => json(res, 400, { type: "error", error: { type: "invalid_request_error", message: "max_tokens too large" } }));
    const r = await chat(h, "alice", { messages });
    assert.equal(r.status, 502);
    assert.equal(r.json.error.code, "provider_rejected");
    assert.match(r.json.error.message, /max_tokens too large/);
    assert.equal(h.openai.seen.length, 0);
  });

  it("honours the kill switch for a provider by skipping its targets", async () => {
    reset();
    h.deps.settings.setKillSwitch({ global: false, providers: { anthropic: true }, users: [] });
    h.openai.handle((_req, res) => streamEvents(res, OPENAI_EVENTS));
    const r = await chat(h, "alice", { messages });
    assert.equal(r.events[0]!.provider, "openai");
    assert.equal(h.anthropic.seen.length, 0);
    h.deps.settings.setKillSwitch({ global: true, message: "Paused", providers: {}, users: [] });
    const paused = await chat(h, "alice", { messages });
    assert.equal(paused.status, 403);
    assert.equal(paused.json.error.message, "Paused");
  });

  it("switches to the cheaper alias past the soft budget and stops at the hard limit", async () => {
    reset();
    h.deps.store.upsertBudget({ id: "b", scope: "user", scopeId: "u-alice", period: "day", limitUsd: 0.001, limitTokens: null, softPct: 50, createdAt: 1, updatedAt: 1 });
    h.anthropic.handle((_req, res) => streamEvents(res, ANTHROPIC_EVENTS));
    let r = await chat(h, "alice", { messages, alias: "flow/deep" });
    assert.equal(r.events[0]!.alias, "flow/deep");
    await waitForUsage(h, 1);
    h.deps.budgets.invalidate();
    // 0.0007245 is past 50% of 0.001, so "deep" now maps to "fast".
    r = await chat(h, "alice", { messages, alias: "flow/deep" });
    assert.equal(r.events[0]!.alias, "flow/fast");
    assert.equal(JSON.parse(h.anthropic.seen.at(-1)!.body.toString()).model, "claude-haiku-5-5");
    await waitForUsage(h, 2);
    h.deps.budgets.invalidate();
    r = await chat(h, "alice", { messages, alias: "flow/fast" });
    assert.equal(r.status, 403);
    assert.equal(r.json.error.code, "budget_exhausted");
    // Another person is unaffected.
    assert.equal((await chat(h, "bob", { messages })).status, 200);
  });

  it("still tries the key that recovers soonest when every key is cooling down", async () => {
    reset();
    const now = Date.now();
    for (const c of h.deps.store.listCredentials()) h.deps.store.updateCredential(c.id, { cooldownUntil: now + 60_000 });
    h.deps.router.invalidate();
    h.anthropic.handle((_req, res) => streamEvents(res, ANTHROPIC_EVENTS));
    const r = await chat(h, "alice", { messages });
    assert.equal(r.status, 200);
    assert.equal(r.events[0]!.provider, "anthropic");
    assert.equal(r.events.at(-1)!.type, "done");
  });

  it("orders targets by price when the strategy is cost", async () => {
    reset();
    const policy = h.deps.settings.policy();
    h.deps.settings.setPolicy({ ...policy, agent: { ...policy.agent, strategy: "cost" } });
    // gpt-test costs 2+8=10 per MTok in the test prices, sonnet 3+15=18, so OpenAI goes first.
    h.openai.handle((_req, res) => streamEvents(res, OPENAI_EVENTS));
    const r = await chat(h, "alice", { messages });
    assert.equal(r.events[0]!.provider, "openai");
    h.deps.settings.setPolicy({ ...policy, agent: { ...policy.agent, strategy: "priority" } });
  });

  it("validates the request and the alias", async () => {
    reset();
    assert.equal((await chat(h, "alice", { messages: [] })).status, 400);
    assert.equal((await chat(h, "alice", { messages, alias: "flow/nope" })).json.error.code, "unknown_alias");
    assert.equal((await chat(h, "alice", { nonsense: true })).status, 400);
    const anon = await fetch(`${h.base}/console/chat`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify({ messages }) });
    assert.equal(anon.status, 401);
  });

  it("stops the upstream request when the browser goes away", async () => {
    reset();
    let upstreamClosed = false;
    h.anthropic.handle(async (req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(ANTHROPIC_EVENTS[0]!);
      res.write(ANTHROPIC_EVENTS[1]!);
      req.socket.on("close", () => {
        upstreamClosed = true;
      });
      await sleep(5000);
    });
    const controller = new AbortController();
    const res = await fetch(`${h.base}/console/chat`, {
      method: "POST",
      headers: { cookie: "sid=alice", origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ messages }),
      signal: controller.signal,
    });
    const reader = res.body!.getReader();
    await reader.read();
    controller.abort();
    await sleep(300);
    assert.ok(upstreamClosed, "the provider connection was closed so it stops generating");
  });

  it("is also reachable through the alias list for people who can use AI", async () => {
    const r = await consoleCall(h, "alice", "GET", "/aliases");
    assert.deepEqual(r.json.data.aliases.map((a: any) => a.name).sort(), ["flow/balanced", "flow/deep", "flow/fast"]);
  });
});
