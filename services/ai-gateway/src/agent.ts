import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { request } from "undici";
import { z } from "zod";
import { costUsd, priceFor } from "./cost.ts";
import type { Deps } from "./context.ts";
import type { ProviderId } from "./config.ts";
import { HttpError, readBody, sendJson, writeChunk } from "./httpUtil.ts";
import type { Principal } from "./identity.ts";
import { redact } from "./log.ts";
import { failureReason, UsageSniffer, upstreamAuthHeaders } from "./providers.ts";
import { SseDecoder } from "./sse.ts";
import type { Target, UsageEvent } from "./types.ts";
import { credentialAad } from "./vault.ts";

/**
 * The Flow agent's own chat endpoint. Unlike the coding-client relay, this one speaks a small
 * provider-neutral shape, so an alias such as "flow/balanced" can be served by whichever provider
 * the policy lists first that has a healthy key. Cross-provider routing is only possible here:
 * Claude Code and Codex speak one provider's protocol and are never moved to another.
 */

const chatSchema = z.object({
  messages: z
    .array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().max(400_000) }))
    .min(1)
    .max(200),
  system: z.string().max(100_000).optional(),
  alias: z.string().min(1).max(100).optional(),
  maxTokens: z.number().int().min(1).max(64_000).default(4096),
});
export type ChatRequest = z.infer<typeof chatSchema>;

const MAX_TARGET_ATTEMPTS = 6;
const MAX_ERROR_BYTES = 16 * 1024;

function buildRequest(provider: ProviderId, model: string, chat: ChatRequest): { path: string; body: string } {
  switch (provider) {
    case "anthropic":
      return {
        path: "/v1/messages",
        body: JSON.stringify({
          model,
          max_tokens: chat.maxTokens,
          stream: true,
          ...(chat.system ? { system: chat.system } : {}),
          messages: chat.messages,
        }),
      };
    case "openai":
      return {
        path: "/v1/responses",
        body: JSON.stringify({
          model,
          stream: true,
          store: false,
          max_output_tokens: chat.maxTokens,
          ...(chat.system ? { instructions: chat.system } : {}),
          input: chat.messages.map((m) => ({ role: m.role, content: m.content })),
        }),
      };
    case "google":
      return {
        path: `/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
        body: JSON.stringify({
          ...(chat.system ? { systemInstruction: { parts: [{ text: chat.system }] } } : {}),
          contents: chat.messages.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] })),
          generationConfig: { maxOutputTokens: chat.maxTokens },
        }),
      };
  }
}

interface Parsed {
  text?: string;
  error?: string;
}

function parseEvent(provider: ProviderId, data: string): Parsed {
  if (data === "[DONE]") return {};
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return {};
  }
  if (value === null || typeof value !== "object") return {};
  const v = value as Record<string, unknown>;
  const errorMessage = (e: unknown): string => {
    if (e !== null && typeof e === "object" && typeof (e as { message?: unknown }).message === "string") return (e as { message: string }).message;
    return "The provider reported an error";
  };
  if (provider === "anthropic") {
    if (v.type === "error") return { error: errorMessage(v.error) };
    if (v.type === "content_block_delta") {
      const delta = v.delta as { type?: string; text?: string } | undefined;
      if (delta?.type === "text_delta" && typeof delta.text === "string" && delta.text !== "") return { text: delta.text };
    }
    return {};
  }
  if (provider === "openai") {
    if (v.type === "error") return { error: errorMessage(v) };
    if (v.type === "response.failed") return { error: errorMessage((v.response as { error?: unknown } | undefined)?.error) };
    if (v.type === "response.output_text.delta" && typeof v.delta === "string" && v.delta !== "") return { text: v.delta };
    return {};
  }
  if (v.error !== undefined) return { error: errorMessage(v.error) };
  const candidates = v.candidates;
  if (Array.isArray(candidates)) {
    const parts = (candidates[0] as { content?: { parts?: Array<{ text?: unknown; thought?: unknown }> } } | undefined)?.content?.parts;
    if (Array.isArray(parts)) {
      const text = parts
        .filter((p) => typeof p.text === "string" && p.thought !== true)
        .map((p) => p.text as string)
        .join("");
      if (text !== "") return { text };
    }
  }
  return {};
}

/** Order the targets of an alias: as listed, or cheapest first when a price is configured. */
function orderTargets(deps: Deps, targets: Target[], strategy: "priority" | "cost"): Target[] {
  if (strategy === "priority") return targets;
  const prices = deps.settings.prices();
  const score = (t: Target): number => {
    const p = priceFor(prices, t.model);
    return p ? p.inputPerMTok + p.outputPerMTok : Number.POSITIVE_INFINITY;
  };
  return targets.map((t, i) => ({ t, i })).sort((a, b) => score(a.t) - score(b.t) || a.i - b.i).map((x) => x.t);
}

function jsonError(res: ServerResponse, status: number, code: string, message: string, extra: Record<string, string> = {}): void {
  sendJson(res, status, { error: { code, message } }, extra);
}

/** POST /console/chat. The caller is already authenticated as a session principal. */
export async function runChat(deps: Deps, principal: Principal, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const { settings, router, budgets, log, store } = deps;
  const requestId = randomUUID();
  const startedAt = deps.now();
  const extra = { "x-flow-request-id": requestId };

  if (!principal.canUse) {
    req.resume();
    jsonError(res, 403, "forbidden", "You do not have AI access. Ask an admin to enable it.", extra);
    return;
  }
  const kill = settings.killSwitch();
  if (kill.global || kill.users.includes(principal.userId)) {
    req.resume();
    jsonError(res, 403, "paused", kill.message ?? "AI access is paused by an administrator", extra);
    return;
  }
  const limiterKey = `agent:${principal.userId}`;
  const wait = deps.rate.take(limiterKey);
  if (wait > 0) {
    req.resume();
    jsonError(res, 429, "rate_limited", "Too many requests. Try again in a moment.", { ...extra, "retry-after": String(wait) });
    return;
  }
  const release = deps.concurrency.acquire(limiterKey);
  if (release === null) {
    req.resume();
    jsonError(res, 429, "rate_limited", "Too many conversations are running at once.", { ...extra, "retry-after": "2" });
    return;
  }

  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) abort.abort();
  });

  let event: UsageEvent | undefined;
  try {
    let chat: ChatRequest;
    try {
      const raw = await readBody(req, 8 * 1024 * 1024);
      const parsed = chatSchema.safeParse(JSON.parse(raw.toString("utf8")));
      if (!parsed.success) {
        jsonError(res, 400, "bad_request", `Invalid chat request: ${parsed.error.issues[0]?.message ?? "bad body"}`, extra);
        return;
      }
      chat = parsed.data;
    } catch (error) {
      if (error instanceof HttpError) jsonError(res, error.status, error.code, error.message, extra);
      else jsonError(res, 400, "bad_request", "Request body is not valid JSON", extra);
      return;
    }

    const teamId = settings.teamOf(principal.userId);
    const verdict = budgets.check({ userId: principal.userId, teamId, workspaceId: principal.workspaceId });
    if (!verdict.ok) {
      jsonError(res, 403, "budget_exhausted", `Request blocked: ${verdict.reason}. Ask an admin to raise it.`, extra);
      return;
    }

    const policy = settings.policy();
    let alias = chat.alias ?? policy.agent.defaultAlias;
    if (policy.agent.aliases[alias] === undefined) {
      jsonError(res, 400, "unknown_alias", `Unknown model alias "${alias}"`, extra);
      return;
    }
    if (verdict.degrade && policy.agent.degrade[alias] !== undefined && policy.agent.aliases[policy.agent.degrade[alias] as string]) {
      alias = policy.agent.degrade[alias] as string;
    }
    const targets = orderTargets(deps, policy.agent.aliases[alias]?.targets ?? [], policy.agent.strategy).filter(
      (t) => kill.providers[t.provider] !== true,
    );
    if (targets.length === 0) {
      jsonError(res, 503, "no_target", `Alias "${alias}" has no available model. An admin needs to configure it.`, extra);
      return;
    }

    let attempts = 0;
    let lastStatus = 0;
    let committed = false;
    let outcome = "no_upstream";
    let usedTarget: Target | undefined;
    let usedCredential: string | null = null;
    let ttfbMs: number | null = null;
    let sniffer: UsageSniffer | undefined;
    let finalStatus = 503;

    const commit = async (target: Target): Promise<void> => {
      committed = true;
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        // no-transform: proxies and Next's own response compression must not buffer or re-encode a live stream.
        "cache-control": "no-cache, no-transform",
        "x-accel-buffering": "no",
        "x-flow-request-id": requestId,
      });
      res.flushHeaders();
      await sendEvent({ type: "meta", requestId, alias, provider: target.provider, model: target.model });
    };
    const sendEvent = (payload: unknown): Promise<boolean> => writeChunk(res, `data: ${JSON.stringify(payload)}\n\n`);

    // Healthy keys first. If every key everywhere is cooling down, still try the one that recovers
    // soonest, so one burst does not lock everybody out with the gateway's own error.
    let groups = targets.map((target) => ({ target, candidates: router.candidates(target.provider).slice(0, 2) }));
    if (groups.every((g) => g.candidates.length === 0)) {
      groups = targets.map((target) => ({ target, candidates: router.coolingFallback(target.provider) }));
    }
    outer: for (const { target, candidates } of groups) {
      for (const cred of candidates) {
        if (attempts >= MAX_TARGET_ATTEMPTS) break outer;
        attempts++;
        let secret: string;
        try {
          secret = deps.vault.open(cred.sealed, credentialAad(cred.id, cred.provider));
        } catch {
          log.error("could not open stored provider key", { credentialId: cred.id });
          router.failed(cred.id, "auth");
          continue;
        }
        const built = buildRequest(target.provider, target.model, chat);
        const url = new URL(deps.cfg.upstreams[target.provider].href.replace(/\/$/, "") + built.path);
        if (url.origin !== deps.cfg.upstreams[target.provider].origin) continue;
        const headers: Record<string, string> = {
          "content-type": "application/json",
          accept: "text/event-stream",
          "accept-encoding": "identity",
          ...(target.provider === "anthropic" ? { "anthropic-version": "2023-06-01" } : {}),
          ...upstreamAuthHeaders(target.provider, secret),
        };
        router.begin(cred.id);
        let upstream: Awaited<ReturnType<typeof request>>;
        try {
          upstream = await request(url, { method: "POST", headers, body: built.body, dispatcher: deps.dispatcher, signal: abort.signal });
        } catch (error) {
          router.end(cred.id);
          if (abort.signal.aborted) {
            outcome = "client_aborted";
            finalStatus = 499;
            break outer;
          }
          router.failed(cred.id, "network");
          log.warn("agent provider request failed", { provider: target.provider, error: error instanceof Error ? error.message : String(error) });
          continue;
        }
        lastStatus = upstream.statusCode;

        if (upstream.statusCode >= 400) {
          const reason = failureReason(upstream.statusCode);
          let text = "";
          try {
            for await (const chunk of upstream.body as AsyncIterable<Buffer>) {
              if (text.length < MAX_ERROR_BYTES) text += chunk.toString("utf8");
            }
          } catch {
            /* ignore */
          }
          router.end(cred.id);
          if (reason !== null) {
            const ra = Number(upstream.headers["retry-after"]);
            router.failed(cred.id, reason, Number.isFinite(ra) ? ra : undefined);
            log.info("agent failing over", { provider: target.provider, status: upstream.statusCode, requestId });
            continue;
          }
          // The provider rejected the request itself (bad parameters); another key will not help.
          let detail = "";
          try {
            const parsed = JSON.parse(text) as { error?: { message?: unknown }; message?: unknown };
            detail = String(parsed.error?.message ?? parsed.message ?? "").slice(0, 300);
          } catch {
            /* not JSON */
          }
          jsonError(res, 502, "provider_rejected", redact(`The model provider rejected the request (${upstream.statusCode})${detail ? `: ${detail}` : ""}`), extra);
          outcome = `upstream_${upstream.statusCode}`;
          finalStatus = upstream.statusCode;
          usedTarget = target;
          usedCredential = cred.id;
          break outer;
        }

        // 2xx: read until the first text delta. Until then a failure can still move to the next key or provider.
        const sse = new SseDecoder();
        const localSniffer = new UsageSniffer(target.provider, true);
        let streamError: string | undefined;
        try {
          const handle = async (messages: ReturnType<SseDecoder["push"]>): Promise<boolean> => {
            for (const message of messages) {
              const parsed = parseEvent(target.provider, message.data);
              if (parsed.error !== undefined) {
                streamError = parsed.error;
                return false;
              }
              if (parsed.text !== undefined) {
                if (!committed) {
                  ttfbMs = deps.now() - startedAt;
                  await commit(target);
                }
                if (!(await sendEvent({ type: "delta", text: parsed.text }))) {
                  abort.abort();
                  return false;
                }
              }
            }
            return true;
          };
          let go = true;
          for await (const chunk of upstream.body as AsyncIterable<Buffer>) {
            localSniffer.push(chunk);
            go = await handle(sse.push(chunk));
            if (!go) break;
          }
          if (go) await handle(sse.end());
        } catch (error) {
          if (abort.signal.aborted) {
            streamError = undefined;
          } else {
            streamError = error instanceof Error ? error.message : "The connection to the provider was lost";
          }
        } finally {
          router.end(cred.id);
          upstream.body.destroy();
        }

        sniffer = localSniffer;
        usedTarget = target;
        usedCredential = cred.id;

        if (abort.signal.aborted) {
          outcome = "client_aborted";
          finalStatus = 499;
          break outer;
        }
        if (streamError !== undefined) {
          if (!committed) {
            router.failed(cred.id, "server_error");
            sniffer = undefined;
            continue;
          }
          outcome = "upstream_stream_error";
          finalStatus = 200;
          await sendEvent({ type: "error", message: redact(streamError).slice(0, 300) });
          res.end();
          break outer;
        }
        if (!committed) await commit(target);
        router.succeeded(cred.id);
        const usage = localSniffer.finish();
        outcome = "ok";
        finalStatus = 200;
        const usageOut = usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
        await sendEvent({
          type: "done",
          usage: { input: usageOut.input, output: usageOut.output, cacheRead: usageOut.cacheRead, cacheWrite: usageOut.cacheWrite },
          costUsd: usage ? costUsd(settings.prices(), usage.model ?? target.model, usageOut) : null,
        });
        res.end();
        break outer;
      }
    }

    if (!committed && !res.headersSent) {
      if (outcome === "no_upstream") {
        if (lastStatus === 429) {
          jsonError(res, 429, "provider_busy", "The model providers are rate limiting right now. Try again shortly.", { ...extra, "retry-after": "10" });
        } else {
          jsonError(res, 503, "no_upstream", "No model is available right now. Check the AI settings or try again shortly.", { ...extra, "retry-after": "5" });
        }
      }
    }

    const usage = sniffer?.finish();
    const usageOut = usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    event = {
      ts: startedAt,
      requestId,
      workspaceId: principal.workspaceId,
      userId: principal.userId,
      teamId,
      flowKeyId: null,
      surface: "agent",
      alias,
      provider: usedTarget?.provider ?? null,
      credentialId: usedCredential,
      model: usage?.model ?? usedTarget?.model ?? null,
      status: finalStatus,
      outcome,
      stream: true,
      input: usageOut.input,
      output: usageOut.output,
      cacheRead: usageOut.cacheRead,
      cacheWrite: usageOut.cacheWrite,
      costUsd: usage ? costUsd(settings.prices(), usage.model ?? usedTarget?.model, usageOut) : null,
      latencyMs: deps.now() - startedAt,
      ttfbMs,
      attempts,
    };
  } catch (error) {
    log.error("agent chat error", { requestId, error: error instanceof Error ? error.message : String(error) });
    if (!res.headersSent) jsonError(res, 500, "internal", "The gateway hit an internal error", extra);
    else res.destroy();
  } finally {
    release();
    if (event !== undefined) {
      try {
        store.insertUsage(event);
        budgets.invalidate();
      } catch (error) {
        log.error("could not record usage", { requestId, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }
}
