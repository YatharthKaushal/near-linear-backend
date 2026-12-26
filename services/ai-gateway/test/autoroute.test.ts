import assert from "./assert.ts";
import { after, before, beforeEach, describe, it } from "node:test";
import { AutoRouter, byRules, forcedBy, readPrompt } from "../src/autoroute.ts";
import { cleanForClaude, REASONING_MARK, ResponseTranslator, toOpenAi, Untranslatable } from "../src/translate.ts";
import { autoRouteSchema, killSwitchSchema, policySchema } from "../src/types.ts";
import {
  ANTHROPIC_EVENTS,
  SECRET_ANTHROPIC_1,
  SECRET_OPENAI,
  addCredential,
  anthropicCall,
  consoleCall,
  json,
  makeKey,
  setPrices,
  startHarness,
  streamEvents,
  waitForUsage,
  type Harness,
} from "./helpers.ts";

const opts = { model: "gpt-test-1", reasoningEffort: "low", cacheKey: "k" };
const user = (content: unknown) => ({ role: "user", content });
const ev = (type: string, rest: object = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...rest })}\n\n`;

const TEXT_ANSWER = [
  ev("response.created", { response: { id: "r", model: "gpt-test-1" } }),
  ev("response.output_item.added", { output_index: 0, item: { type: "message" } }),
  ev("response.output_text.delta", { output_index: 0, content_index: 0, delta: "Do" }),
  ev("response.output_text.delta", { output_index: 0, content_index: 0, delta: "ne" }),
  ev("response.content_part.done", { output_index: 0, content_index: 0 }),
  ev("response.output_item.done", { output_index: 0, item: { type: "message" } }),
  ev("response.completed", { response: { model: "gpt-test-1", usage: { input_tokens: 200, input_tokens_details: { cached_tokens: 50 }, output_tokens: 30 } } }),
];
const TOOL_ANSWER = [
  ev("response.output_item.added", { output_index: 0, item: { type: "reasoning", id: "rs_1" } }),
  ev("response.output_item.done", { output_index: 0, item: { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "SECRET-THOUGHT" } }),
  ev("response.output_item.added", { output_index: 1, item: { type: "function_call", call_id: "call_9", name: "Edit" } }),
  ev("response.function_call_arguments.delta", { output_index: 1, delta: '{"path":' }),
  ev("response.function_call_arguments.delta", { output_index: 1, delta: '"a.ts"}' }),
  ev("response.output_item.done", { output_index: 1, item: { type: "function_call", call_id: "call_9", name: "Edit", arguments: '{"path":"a.ts"}' } }),
  ev("response.completed", { response: { model: "gpt-test-1", usage: { input_tokens: 10, output_tokens: 5 } } }),
];

describe("reading the prompt", () => {
  it("finds what the person typed, not tool results or Claude Code's reminders", () => {
    const p = readPrompt({
      messages: [
        user([{ type: "text", text: "<system-reminder>why debug</system-reminder>" }, { type: "text", text: "rename foo" }]),
        { role: "assistant", content: [{ type: "tool_use", id: "t", name: "X", input: {} }] },
        user([{ type: "tool_result", tool_use_id: "t", content: "ok" }, { type: "text", text: "<system-reminder>x</system-reminder>" }]),
      ],
    });
    assert.deepEqual(p, { text: "rename foo", index: 0, first: "rename foo" });
  });
  it("lets a person force the choice", () => {
    assert.equal(forcedBy("codex: why is this slow"), "openai");
    assert.equal(forcedBy("Claude : rename x"), "claude");
    assert.equal(forcedBy("rename codex: to x"), undefined);
  });
  it("sends only clearly mechanical prompts away, and keeps anything doubtful on Claude", () => {
    assert.equal(byRules("Rename getUser to fetchUser everywhere").to, "openai");
    assert.equal(byRules("why does the rename fail?").to, "claude");
    assert.equal(byRules("make it nicer").to, "claude");
    assert.equal(byRules("rename " + "x".repeat(2000)).to, "claude");
  });
});

describe("translation", () => {
  it("translates a tool conversation, dropping Claude's thinking and cache markers", () => {
    const out = toOpenAi(
      {
        max_tokens: 100,
        system: [{ type: "text", text: "x-anthropic-billing-header: 1" }, { type: "text", text: "Be good", cache_control: { type: "ephemeral" } }],
        messages: [
          user("hi"),
          { role: "assistant", content: [{ type: "thinking", thinking: "t", signature: "s" }, { type: "text", text: "ok" }, { type: "tool_use", id: "toolu_1", name: "Read", input: { p: 1 } }] },
          user([{ type: "tool_result", tool_use_id: "toolu_1", is_error: true, content: [{ type: "text", text: "nope" }] }, { type: "text", text: "go on" }]),
        ],
        tools: [{ name: "Read", description: "d", input_schema: { type: "object" } }],
        tool_choice: { type: "any" },
      },
      opts,
    ) as any;
    assert.equal(out.instructions, "Be good");
    assert.equal(out.store, false);
    assert.equal(out.tool_choice, "required");
    assert.deepEqual(out.input, [
      { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
      { type: "function_call", call_id: "toolu_1", name: "Read", arguments: '{"p":1}' },
      { type: "function_call_output", call_id: "toolu_1", output: "[tool error] nope" },
      { type: "message", role: "user", content: [{ type: "input_text", text: "go on" }] },
    ]);
  });
  it("shows a deferred tool only once the conversation has loaded it", () => {
    const tools = [{ name: "ToolSearch", input_schema: {} }, { name: "WebFetch", input_schema: {}, defer_loading: true }];
    const names = (messages: unknown[]) => (toOpenAi({ messages, tools }, opts) as any).tools.map((t: any) => t.name);
    assert.deepEqual(names([user("hi")]), ["ToolSearch"]);
    const loaded = user([{ type: "tool_result", tool_use_id: "t", content: [{ type: "tool_reference", tool_name: "WebFetch" }] }]);
    assert.deepEqual(names([user("hi"), loaded]), ["ToolSearch", "WebFetch"]);
  });
  it("leaves a very high output limit to the model", () => {
    assert.equal((toOpenAi({ messages: [user("hi")], max_tokens: 128_000 }, opts) as any).max_output_tokens, undefined);
  });
  it("refuses what it cannot carry over faithfully", () => {
    const base = { messages: [user("hi")] };
    for (const bad of [
      { ...base, tools: [{ type: "web_search_20250305", name: "web_search" }] },
      { ...base, stop_sequences: ["x"] },
      { ...base, output_config: { format: { type: "json_schema" } } },
      { messages: [user([{ type: "document", source: {} }])] },
      { ...base, tools: [{ name: "a".repeat(65), input_schema: {} }] },
    ]) assert.throws(() => toOpenAi(bad, opts), Untranslatable);
  });
  it("round-trips OpenAI's reasoning through the transcript, and removes it for Claude", () => {
    const t = new ResponseTranslator("m", "gpt-test-1");
    const events = TOOL_ANSWER.flatMap((e) => t.push({ data: e.split("data: ")[1]!.trim() }));
    const thought = (events.find((e) => (e.content_block as any)?.type === "redacted_thinking") as any).content_block;
    assert.ok(thought.data.startsWith(REASONING_MARK));
    const call = { type: "tool_use", id: "call_9", name: "Edit", input: {} };
    const convo = () => ({ thinking: { type: "enabled", budget_tokens: 1 }, messages: [user("x"), { role: "assistant", content: [thought, call] }, user([{ type: "tool_result", tool_use_id: "call_9", content: "ok" }])] });
    assert.equal(((toOpenAi(convo(), opts) as any).input[1]).encrypted_content, "SECRET-THOUGHT");
    const forClaude = convo() as any;
    assert.equal(cleanForClaude(forClaude), true);
    assert.deepEqual(forClaude.messages[1].content, [call]);
    assert.equal(forClaude.thinking, undefined);
  });
});

describe("prompt router, end to end", () => {
  let h: Harness;
  let key: string;
  const set = (v: object): void => h.deps.settings.setAutoRoute(autoRouteSchema.parse({ mode: "on", everyone: true, model: "gpt-test-1", ...v }));
  const ask = (text: string, extra: object = {}) => anthropicCall(h, key, { model: "claude-sonnet-5-5", max_tokens: 50, stream: true, messages: [user(text)], ...extra });
  const last = async (n = 1) => (await waitForUsage(h, n))[0]!;

  before(async () => {
    h = await startHarness();
    setPrices(h);
    await addCredential(h, "anthropic", SECRET_ANTHROPIC_1);
    await addCredential(h, "openai", SECRET_OPENAI);
    key = await makeKey(h, "alice");
  });
  after(() => h.close());
  beforeEach(() => {
    h.anthropic.seen.length = 0;
    h.openai.seen.length = 0;
    h.deps.rate.take = () => 0;
    h.deps.autoRouter = new AutoRouter();
    h.deps.settings.setKillSwitch(killSwitchSchema.parse({}));
    h.deps.settings.setPolicy(policySchema.parse({}));
    for (const c of h.deps.store.listCredentials()) h.deps.store.updateCredential(c.id, { cooldownUntil: 0, health: "ok" });
    h.deps.router.invalidate();
    h.deps.store.purgeUsageBefore(Number.MAX_SAFE_INTEGER);
    h.anthropic.handle((_q, res) => streamEvents(res, ANTHROPIC_EVENTS));
    h.openai.handle((_q, res) => streamEvents(res, TEXT_ANSWER));
  });

  it("does nothing while off, for people outside the pilot, or for small Claude models", async () => {
    set({ mode: "off" });
    await (await ask("rename a to b")).text();
    set({ everyone: false, users: ["u-bob"] });
    await (await ask("rename a to b")).text();
    set({});
    await (await ask("rename a to b", { model: "claude-haiku-5-5" })).text();
    assert.equal(h.openai.seen.length, 0);
    assert.equal(h.anthropic.seen.length, 3);
    assert.equal((await last(3)).route, null);
  });

  it("answers a simple prompt from OpenAI in Anthropic's format, and records the saving", async () => {
    set({});
    const res = await ask("rename a to b");
    const text = await res.text();
    assert.equal(res.headers.get("x-flow-routed-to"), "gpt-test-1");
    const types = [...text.matchAll(/^event: (.+)$/gm)].map((m) => m[1]);
    assert.deepEqual(types, ["message_start", "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
    assert.equal(h.anthropic.seen.length, 0);
    const sent = h.openai.seen[0]!;
    assert.equal(sent.url, "/v1/responses");
    assert.equal(sent.headers.authorization, `Bearer ${SECRET_OPENAI}`);
    assert.equal(sent.headers["x-api-key"], undefined, "the gateway key stays here");
    const row = await last();
    assert.equal(row.route, "openai");
    assert.equal(row.provider, "openai");
    // 150 fresh + 50 cached + 30 out, at the OpenAI price and at the Sonnet price.
    assert.ok(Math.abs(row.costUsd! - (150 * 2 + 50 * 0.5 + 30 * 8) / 1e6) < 1e-12);
    assert.ok(Math.abs(row.altCostUsd! - (150 * 3 + 50 * 0.3 + 30 * 15) / 1e6) < 1e-12);
  });

  it("answers a non-streaming client with one JSON message", async () => {
    set({});
    h.openai.handle((_q, res) => streamEvents(res, TOOL_ANSWER));
    const body = (await (await ask("rename a to b", { stream: false })).json()) as any;
    assert.equal(body.stop_reason, "tool_use");
    assert.deepEqual(body.content.at(-1), { type: "tool_use", id: "call_9", name: "Edit", input: { path: "a.ts" } });
  });

  it("keeps hard prompts on Claude, byte for byte", async () => {
    set({});
    await (await ask("why does this race happen?")).text();
    assert.equal(h.openai.seen.length, 0);
    assert.equal(h.anthropic.seen[0]!.body.toString(), JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 50, stream: true, messages: [user("why does this race happen?")] }));
    assert.equal((await last()).route, "claude");
  });

  it("asks the classifier once per prompt, not once per tool step", async () => {
    set({ classifier: { provider: "anthropic", model: "claude-haiku-5-5" } });
    h.anthropic.handle((_q, res) => json(res, 200, { model: "claude-haiku-5-5", content: [{ type: "text", text: "SIMPLE" }], usage: { input_tokens: 100, output_tokens: 2 } }));
    const messages: unknown[] = [user("make it nicer")];
    await (await ask("", { messages })).text();
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: "call_9", name: "Edit", input: {} }] }, user([{ type: "tool_result", tool_use_id: "call_9", content: "ok" }]));
    await (await ask("", { messages })).text();
    assert.equal(h.anthropic.seen.length, 1);
    assert.equal(h.openai.seen.length, 2);
    const rows = await waitForUsage(h, 3);
    assert.equal(rows.filter((r) => r.route === "classifier").length, 1);
  });

  it("falls back to the keyword rules when the classifier fails", async () => {
    set({ classifier: { provider: "openai", model: "gpt-test-mini" } });
    h.openai.handle((_q, res) => json(res, 500, {}));
    await (await ask("make it nicer")).text();
    assert.equal((await last()).routeReason, "rule:unsure");
  });

  for (const [name, handler] of [
    ["refuses the request", (_q: any, res: any) => json(res, 400, { error: { code: "context_length_exceeded" } })],
    ["is down", (_q: any, res: any) => json(res, 503, {})],
    ["drops the connection", (_q: any, res: any) => res.destroy()],
    ["fails before producing anything", (_q: any, res: any) => streamEvents(res, [ev("response.created"), ev("response.failed", { response: { error: { code: "server_error" } } })])],
  ] as const) {
    it(`lets Claude answer when OpenAI ${name}, and stays there for the prompt`, async () => {
      set({});
      h.openai.handle(handler);
      const res = await ask("rename a to b");
      assert.equal(res.status, 200);
      assert.ok((await res.text()).includes("Hello"));
      assert.equal((await last()).route, "fallback");
      await (await ask("rename a to b")).text();
      assert.equal(h.openai.seen.length, 1);
    });
  }

  it("reports an error if OpenAI breaks off part way, so the client's retry goes to Claude", async () => {
    set({});
    h.openai.handle((_q, res) => streamEvents(res, TEXT_ANSWER.slice(0, 3)));
    const text = await (await ask("rename a to b")).text();
    assert.ok(text.includes("overloaded_error"));
    assert.ok((await (await ask("rename a to b")).text()).includes("Hello"));
  });

  it("shadow mode: Claude answers, the would-be cost is recorded", async () => {
    set({ mode: "shadow" });
    assert.ok((await (await ask("rename a to b")).text()).includes("Hello"));
    assert.equal(h.openai.seen.length, 0);
    const row = await last();
    assert.equal(row.route, "shadow");
    assert.ok(row.altCostUsd! > 0 && row.altCostUsd !== row.costUsd);
  });

  it("respects the kill switch, model rules and the context limit", async () => {
    set({});
    h.deps.settings.setKillSwitch(killSwitchSchema.parse({ providers: { openai: true } }));
    await (await ask("rename a to b")).text();
    assert.equal((await last()).routeReason, "openai_paused");
    h.deps.settings.setKillSwitch(killSwitchSchema.parse({}));
    h.deps.settings.setPolicy(policySchema.parse({ deniedModels: ["gpt-"] }));
    await (await ask("rename c to d")).text();
    assert.equal((await last(2)).routeReason, "model_not_allowed");
    h.deps.settings.setPolicy(policySchema.parse({}));
    set({ maxContextTokens: 1000 });
    await (await ask("rename e to f", { system: "x".repeat(5000) })).text();
    assert.equal((await last(3)).routeReason, "long_context");
    assert.equal(h.openai.seen.length, 0);
  });

  it("removes OpenAI's steps for Claude even after the router is switched off", async () => {
    set({ mode: "off" });
    const data = REASONING_MARK + "e30=";
    await (await ask("", { messages: [user("a"), { role: "assistant", content: [{ type: "redacted_thinking", data }, { type: "text", text: "b" }] }, user("c")] })).text();
    assert.ok(!h.anthropic.seen[0]!.body.includes(REASONING_MARK));
  });

  it("console: admins only, and it will not switch on without a priced model", async () => {
    assert.equal((await consoleCall(h, "alice", "GET", "/autoroute")).status, 403);
    assert.equal((await consoleCall(h, "admin", "PUT", "/autoroute", { mode: "on" })).status, 400);
    assert.equal((await consoleCall(h, "admin", "PUT", "/autoroute", { mode: "on", model: "unpriced" })).status, 400);
    assert.equal((await consoleCall(h, "admin", "PUT", "/autoroute", { mode: "shadow", model: "gpt-test-1", everyone: true })).status, 200);
    await (await ask("rename a to b")).text();
    await last();
    const r = await consoleCall(h, "admin", "GET", "/usage/routing");
    assert.equal(r.json.data[0].route, "shadow");
    assert.equal(r.json.data[0].compared, 1);
  });
});
