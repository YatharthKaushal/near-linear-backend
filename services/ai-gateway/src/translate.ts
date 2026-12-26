import type { SseMessage } from "./sse.ts";

/**
 * Anthropic Messages <-> OpenAI Responses, for the prompt router (autoroute.ts). Claude Code only
 * speaks the Anthropic format, so when a prompt goes to an OpenAI model the request is translated on
 * the way out and the answer on the way back.
 *
 * Rule: anything without a faithful equivalent throws `Untranslatable`, and the router then leaves
 * the request on Claude. Nothing is dropped silently except the other provider's private reasoning
 * (which it cannot read anyway) and hints that do not change the answer (cache markers, sampling).
 */
export class Untranslatable extends Error {}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/**
 * An OpenAI reasoning item is carried through Claude Code's transcript as a redacted_thinking block
 * with this prefix, because the model needs it back on the next tool step. Anthropic would reject such
 * a block, so `cleanForClaude` removes it from everything sent there.
 */
export const REASONING_MARK = "nhoai1:";
const OPENAI_CALL_ID = "call_";

// ---------------------------------------------------------------------------
// Request: Anthropic -> OpenAI
// ---------------------------------------------------------------------------

export interface TranslateOptions {
  model: string;
  /** Null = do not send reasoning settings (for a model that has none). */
  reasoningEffort: string | null;
  cacheKey: string;
}

function systemText(system: unknown): string {
  if (system === undefined) return "";
  if (typeof system === "string") return system;
  if (!Array.isArray(system)) throw new Untranslatable("system");
  return system
    .map((b) => {
      const text = isObj(b) && b.type === "text" ? str(b.text) : undefined;
      if (text === undefined) throw new Untranslatable("system_block");
      return text;
    })
    // Claude Code's per-request billing line: meaningless to OpenAI, and it would defeat prompt caching.
    .filter((t) => !t.startsWith("x-anthropic-billing-header"))
    .join("\n\n");
}

function inputPart(block: Obj): Obj {
  if (block.type === "text" && typeof block.text === "string") return { type: "input_text", text: block.text };
  if (block.type === "image" && isObj(block.source)) {
    const s = block.source;
    if (s.type === "base64") return { type: "input_image", image_url: `data:${String(s.media_type)};base64,${String(s.data)}` };
    if (s.type === "url") return { type: "input_image", image_url: s.url };
  }
  throw new Untranslatable(`block_${String(block.type)}`);
}

function toolOutput(block: Obj): string | Obj[] {
  const failed = block.is_error === true ? "[tool error] " : "";
  if (block.content === undefined) return failed;
  if (typeof block.content === "string") return failed + block.content;
  if (!Array.isArray(block.content)) throw new Untranslatable("tool_result");
  const parts = block.content.map((b) => {
    if (!isObj(b)) throw new Untranslatable("tool_result");
    if (b.type === "tool_reference") return { type: "input_text", text: `The tool ${String(b.tool_name)} is now loaded and can be called.` };
    return inputPart(b);
  });
  if (parts.every((p) => p.type === "input_text")) return failed + parts.map((p) => p.text).join("\n");
  return failed ? [{ type: "input_text", text: failed }, ...parts] : parts;
}

function messageItems(message: unknown): Obj[] {
  if (!isObj(message)) throw new Untranslatable("message");
  const role = message.role;
  const blocks: unknown[] = typeof message.content === "string" ? [{ type: "text", text: message.content }] : Array.isArray(message.content) ? message.content : [];
  const out: Obj[] = [];
  let parts: Obj[] = [];
  const flush = (): void => {
    if (parts.length > 0) out.push({ type: "message", role: role === "system" ? "developer" : role, content: parts });
    parts = [];
  };
  for (const block of blocks) {
    if (!isObj(block)) throw new Untranslatable("block");
    if (role === "assistant") {
      if (block.type === "text") parts.push({ type: "output_text", text: str(block.text) ?? "" });
      else if (block.type === "tool_use") {
        flush();
        out.push({ type: "function_call", call_id: block.id, name: block.name, arguments: JSON.stringify(block.input ?? {}) });
      } else if (block.type === "redacted_thinking" && str(block.data)?.startsWith(REASONING_MARK)) {
        flush();
        out.push(JSON.parse(Buffer.from((block.data as string).slice(REASONING_MARK.length), "base64").toString("utf8")) as Obj);
      } else if (block.type !== "thinking" && block.type !== "redacted_thinking") throw new Untranslatable(`block_${String(block.type)}`);
    } else if (role === "user" || role === "system") {
      if (block.type === "tool_result") {
        flush();
        out.push({ type: "function_call_output", call_id: block.tool_use_id, output: toolOutput(block) });
      } else parts.push(inputPart(block));
    } else throw new Untranslatable("role");
  }
  flush();
  return out;
}

/** Tools Claude Code has loaded on demand so far: ToolSearch answers with references to them. */
function loadedTools(messages: unknown[]): Set<string> {
  const names = new Set<string>();
  for (const m of messages) {
    if (!isObj(m) || !Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (!isObj(b) || b.type !== "tool_result" || !Array.isArray(b.content)) continue;
      for (const c of b.content) if (isObj(c) && c.type === "tool_reference" && typeof c.tool_name === "string") names.add(c.tool_name);
    }
  }
  return names;
}

function toolList(tools: unknown, loaded: Set<string>): Obj[] {
  if (tools === undefined) return [];
  if (!Array.isArray(tools)) throw new Untranslatable("tools");
  // A deferred tool is one Claude has not been shown yet, so OpenAI is not shown it either until it is loaded.
  const visible = tools.filter((t) => !(isObj(t) && t.defer_loading === true && !loaded.has(String(t.name))));
  return visible.map((t) => {
    if (!isObj(t)) throw new Untranslatable("tools");
    // A typed tool (web_search_20250305, ...) runs on Anthropic's side and has no counterpart here.
    if ((t.type !== undefined && t.type !== "custom") || !isObj(t.input_schema)) throw new Untranslatable("server_tool");
    const name = str(t.name) ?? "";
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) throw new Untranslatable("tool_name");
    return { type: "function", name, description: str(t.description) ?? "", parameters: t.input_schema, strict: false };
  });
}

export function toOpenAi(body: unknown, o: TranslateOptions): Obj {
  if (!isObj(body) || !Array.isArray(body.messages)) throw new Untranslatable("body");
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) throw new Untranslatable("stop_sequences");
  if (body.output_format !== undefined || (isObj(body.output_config) && body.output_config.format !== undefined)) throw new Untranslatable("output_format");
  if (Array.isArray(body.mcp_servers) && body.mcp_servers.length > 0) throw new Untranslatable("mcp_servers");
  if (body.container !== undefined) throw new Untranslatable("container");

  const out: Obj = {
    model: o.model,
    input: body.messages.flatMap(messageItems),
    stream: true,
    // Nothing is kept on OpenAI's side; the conversation lives in Claude Code, as it does today.
    store: false,
    prompt_cache_key: o.cacheKey,
  };
  const instructions = systemText(body.system);
  if (instructions) out.instructions = instructions;
  // Claude Code asks for up to 128k, more than some models allow and a refusal every time. A limit that
  // high is only a ceiling, so the model's own is used instead.
  if (typeof body.max_tokens === "number" && body.max_tokens < 32_000) out.max_output_tokens = Math.max(16, body.max_tokens);
  const tools = toolList(body.tools, loadedTools(body.messages));
  if (tools.length > 0) {
    out.tools = tools;
    const choice = isObj(body.tool_choice) ? body.tool_choice : { type: "auto" };
    if (choice.type === "any") out.tool_choice = "required";
    else if (choice.type === "tool") out.tool_choice = { type: "function", name: choice.name };
    else out.tool_choice = choice.type === "none" ? "none" : "auto";
    if (choice.disable_parallel_tool_use === true) out.parallel_tool_calls = false;
  }
  if (o.reasoningEffort !== null) {
    out.reasoning = { effort: o.reasoningEffort };
    out.include = ["reasoning.encrypted_content"];
  }
  return out;
}

// ---------------------------------------------------------------------------
// Request: back to Claude after an OpenAI step
// ---------------------------------------------------------------------------

/** Cheap test on the raw body, so ordinary requests are never re-serialised. */
export const mayHoldOpenAiSteps = (raw: Buffer): boolean => raw.includes(REASONING_MARK) || raw.includes(`"${OPENAI_CALL_ID}`);

/**
 * Make a conversation that contains OpenAI steps acceptable to Anthropic. Returns true if it changed
 * anything. Runs whether or not the router is still switched on, so an old conversation can always be
 * resumed.
 */
export function cleanForClaude(body: unknown): boolean {
  if (!isObj(body) || !Array.isArray(body.messages)) return false;
  let changed = false;
  for (const m of body.messages) {
    if (!isObj(m) || m.role !== "assistant" || !Array.isArray(m.content)) continue;
    const kept = m.content.filter((b) => !(isObj(b) && b.type === "redacted_thinking" && str(b.data)?.startsWith(REASONING_MARK)));
    if (kept.length === m.content.length) continue;
    m.content = kept.length > 0 ? kept : [{ type: "text", text: "(no text)" }];
    changed = true;
  }
  // With fixed-budget thinking, Anthropic wants a tool step to start with its own thinking block. A step
  // an OpenAI model took has none, so thinking is off until the next prompt.
  const lastAssistant = body.messages.filter((m) => isObj(m) && m.role === "assistant").at(-1) as Obj | undefined;
  const openAiStep =
    Array.isArray(lastAssistant?.content) &&
    lastAssistant.content.some((b) => isObj(b) && b.type === "tool_use" && str(b.id)?.startsWith(OPENAI_CALL_ID));
  if (openAiStep && isObj(body.thinking) && body.thinking.type === "enabled") {
    delete body.thinking;
    if (isObj(body.context_management) && Array.isArray(body.context_management.edits)) {
      body.context_management.edits = body.context_management.edits.filter((e) => !(isObj(e) && String(e.type).startsWith("clear_thinking")));
    }
    changed = true;
  }
  return changed;
}

// ---------------------------------------------------------------------------
// Response: OpenAI stream -> Anthropic stream
// ---------------------------------------------------------------------------

export type AnthropicEvent = Obj & { type: string };

export class ResponseTranslator {
  /** Set once OpenAI starts producing something. Until then the request can still move to Claude. */
  started = false;
  finished = false;
  error: string | undefined;
  private blocks = 0;
  private readonly open = new Map<string, { index: number; sent: boolean }>();
  private sawTool = false;

  constructor(
    private readonly id: string,
    private readonly model: string,
  ) {}

  push(message: SseMessage): AnthropicEvent[] {
    if (this.finished || message.data === "[DONE]") return [];
    let e: Obj;
    try {
      e = JSON.parse(message.data) as Obj;
    } catch {
      return [];
    }
    const out: AnthropicEvent[] = [];
    const item = isObj(e.item) ? e.item : {};
    const itemKey = `i${String(e.output_index)}`;
    const partKey = `${itemKey}.${String(e.content_index)}`;

    switch (e.type) {
      case "response.output_item.added":
        this.begin(out);
        if (item.type === "function_call") {
          this.sawTool = true;
          this.start(out, itemKey, { type: "tool_use", id: item.call_id, name: item.name, input: {} });
        }
        break;
      case "response.output_text.delta":
      case "response.refusal.delta":
        this.start(out, partKey, { type: "text", text: "" });
        this.delta(out, partKey, { type: "text_delta", text: e.delta });
        break;
      case "response.content_part.done":
        this.stop(out, partKey);
        break;
      case "response.function_call_arguments.delta":
        this.delta(out, itemKey, { type: "input_json_delta", partial_json: e.delta });
        break;
      case "response.output_item.done":
        if (item.type === "function_call") {
          if (!this.open.get(itemKey)?.sent && item.arguments) this.delta(out, itemKey, { type: "input_json_delta", partial_json: item.arguments });
          this.stop(out, itemKey);
        } else if (item.type === "reasoning" && item.encrypted_content) {
          const kept = { type: "reasoning", id: item.id, summary: item.summary ?? [], encrypted_content: item.encrypted_content };
          this.start(out, itemKey, { type: "redacted_thinking", data: REASONING_MARK + Buffer.from(JSON.stringify(kept)).toString("base64") });
          this.stop(out, itemKey);
        }
        break;
      case "response.completed":
      case "response.incomplete":
        this.complete(out, isObj(e.response) ? e.response : {});
        break;
      case "response.failed":
      case "error": {
        const r = isObj(e.response) && isObj(e.response.error) ? e.response.error : isObj(e.error) ? e.error : e;
        this.error = str(r.code) ?? str(r.message) ?? "failed";
        this.finished = true;
        break;
      }
    }
    return out;
  }

  private begin(out: AnthropicEvent[]): void {
    if (this.started) return;
    this.started = true;
    out.push({
      type: "message_start",
      message: {
        id: this.id,
        type: "message",
        role: "assistant",
        model: this.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
  }

  private start(out: AnthropicEvent[], key: string, block: Obj): void {
    this.begin(out);
    if (this.open.has(key)) return;
    const index = this.blocks++;
    this.open.set(key, { index, sent: false });
    out.push({ type: "content_block_start", index, content_block: block });
  }

  private delta(out: AnthropicEvent[], key: string, delta: Obj): void {
    const b = this.open.get(key);
    if (!b) return;
    b.sent = true;
    out.push({ type: "content_block_delta", index: b.index, delta });
  }

  private stop(out: AnthropicEvent[], key: string): void {
    const b = this.open.get(key);
    if (!b) return;
    this.open.delete(key);
    out.push({ type: "content_block_stop", index: b.index });
  }

  private complete(out: AnthropicEvent[], response: Obj): void {
    this.begin(out);
    for (const key of [...this.open.keys()]) this.stop(out, key);
    const why = isObj(response.incomplete_details) ? response.incomplete_details.reason : undefined;
    const stopReason = why === "max_output_tokens" ? "max_tokens" : why === "content_filter" ? "refusal" : this.sawTool ? "tool_use" : "end_turn";
    const u = isObj(response.usage) ? response.usage : {};
    const cached = isObj(u.input_tokens_details) ? Number(u.input_tokens_details.cached_tokens ?? 0) : 0;
    out.push({
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: {
        input_tokens: Math.max(0, Number(u.input_tokens ?? 0) - cached),
        cache_read_input_tokens: cached,
        cache_creation_input_tokens: 0,
        output_tokens: Number(u.output_tokens ?? 0),
      },
    });
    out.push({ type: "message_stop" });
    this.finished = true;
  }
}

/** Fold a translated stream into the single JSON message a non-streaming client expects. */
export function foldMessage(events: AnthropicEvent[]): Obj {
  let message: Obj = {};
  const content: Obj[] = [];
  const args = new Map<number, string>();
  for (const e of events) {
    const i = e.index as number;
    if (e.type === "message_start") message = { ...(e.message as Obj) };
    else if (e.type === "content_block_start") content[i] = { ...(e.content_block as Obj) };
    else if (e.type === "content_block_delta") {
      const d = e.delta as Obj;
      if (d.type === "text_delta") content[i]!.text = String(content[i]!.text) + String(d.text);
      else args.set(i, (args.get(i) ?? "") + String(d.partial_json));
    } else if (e.type === "message_delta") message = { ...message, ...(e.delta as Obj), usage: e.usage };
  }
  for (const [i, json] of args) content[i]!.input = JSON.parse(json || "{}");
  return { ...message, content };
}
