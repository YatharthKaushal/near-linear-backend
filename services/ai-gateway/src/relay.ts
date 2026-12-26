import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { request } from "undici";
import { costUsd } from "./cost.ts";
import type { Deps } from "./context.ts";
import type { ProviderId } from "./config.ts";
import { HttpError, readBody, sendRaw, writeChunk } from "./httpUtil.ts";
import { hashKey, looksLikeFlowKey } from "./keys.ts";
import {
  CLIENT_AUTH_HEADERS,
  errorBody,
  errorStatus,
  failureReason,
  modelFromRequest,
  pathAllowed,
  UsageSniffer,
  upstreamAuthHeaders,
  type GatewayErrorKind,
} from "./providers.ts";
import type { FlowKeyRow, Usage, UsageEvent } from "./types.ts";
import { serveFromOpenAi, type Routed } from "./autoroute.ts";
import { cleanForClaude, mayHoldOpenAiSteps } from "./translate.ts";
import { credentialAad } from "./vault.ts";

/** Maximum number of provider keys tried for one request. */
const MAX_ATTEMPTS = 4;

const NEVER_FORWARD = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "proxy-authenticate",
  "host",
  "content-length",
  "accept-encoding",
  "expect",
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-port",
  "x-real-ip",
  "via",
  ...CLIENT_AUTH_HEADERS,
]);

const NEVER_RETURN = new Set(["connection", "keep-alive", "transfer-encoding", "te", "trailer", "upgrade", "set-cookie", "alt-svc", "proxy-authenticate"]);

/**
 * Everything the client sent is forwarded except identity (its gateway key, cookies) and
 * connection-level headers. Unknown headers pass through, because clients add beta flags and
 * request metadata faster than any allowlist could track.
 */
export function buildUpstreamHeaders(
  incoming: IncomingMessage["headers"],
  provider: ProviderId,
  secret: string,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    if (NEVER_FORWARD.has(lower) || lower.startsWith("x-gateway-") || lower.startsWith("x-flow-")) continue;
    out[lower] = value;
  }
  out["accept-encoding"] = "identity";
  if (provider === "anthropic" && out["anthropic-version"] === undefined) out["anthropic-version"] = "2023-06-01";
  return { ...out, ...upstreamAuthHeaders(provider, secret) };
}

function extractFlowKey(req: IncomingMessage, url: URL): string | undefined {
  const candidates: string[] = [];
  const auth = req.headers.authorization;
  if (typeof auth === "string" && /^bearer\s+/i.test(auth)) candidates.push(auth.replace(/^bearer\s+/i, "").trim());
  for (const header of ["x-api-key", "x-goog-api-key"]) {
    const value = req.headers[header];
    if (typeof value === "string") candidates.push(value.trim());
  }
  const queryKey = url.searchParams.get("key");
  if (queryKey) candidates.push(queryKey);
  return candidates.find(looksLikeFlowKey);
}

function retryAfterSeconds(value: string | string[] | undefined): number | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

export interface RelayRoute {
  provider: ProviderId;
  upstreamPath: string;
}

/**
 * Data plane. Authenticates the caller's gateway key, applies kill switch, rate, budget and model
 * policy, swaps in a stored provider key and relays the request. Bytes are not re-modelled: path,
 * query, unknown headers and the body go through unchanged (a model id is rewritten only when
 * policy says so, or the prompt router is on: see autoroute.ts), and the response is piped as it arrives, including status, error bodies and
 * retry-after. Usage is read from a side copy of the stream.
 *
 * Failover happens only before the first response byte reaches the client. After that, a failure
 * ends the connection instead of silently continuing on a different key.
 */
export async function relay(deps: Deps, req: IncomingMessage, res: ServerResponse, route: RelayRoute): Promise<void> {
  const { cfg, log, store, settings, router, budgets } = deps;
  const startedAt = deps.now();
  const requestId = randomUUID();
  const url = new URL(req.url ?? "/", "http://gateway.local");
  const { provider, upstreamPath } = route;
  const method = (req.method ?? "GET").toUpperCase();

  const fail = (kind: GatewayErrorKind, message: string, extra: Record<string, string> = {}): void => {
    sendRaw(res, errorStatus(kind), errorBody(provider, kind, message, requestId), { "x-flow-request-id": requestId, ...extra });
  };

  if (!pathAllowed(provider, upstreamPath)) {
    req.resume();
    fail("not_found", "This path is not available through the gateway");
    return;
  }

  // --- who is calling ----------------------------------------------------
  const presented = extractFlowKey(req, url);
  const keyRow: FlowKeyRow | undefined = presented ? store.findKeyByHash(hashKey(presented)) : undefined;
  const t0 = deps.now();
  if (!keyRow || keyRow.revokedAt !== null || (keyRow.expiresAt !== null && keyRow.expiresAt <= t0)) {
    req.resume();
    fail("auth", "Invalid or expired gateway key");
    return;
  }
  if (keyRow.lastUsedAt === null || t0 - keyRow.lastUsedAt > 60_000) store.touchKey(keyRow.id, t0);

  // --- kill switch, rate, concurrency -----------------------------------
  const kill = settings.killSwitch();
  const killMessage =
    kill.global || kill.providers[provider] === true || kill.users.includes(keyRow.userId)
      ? (kill.message ?? (kill.users.includes(keyRow.userId) ? "Your AI access has been suspended by an administrator" : "AI access is paused by an administrator"))
      : undefined;
  if (killMessage !== undefined) {
    req.resume();
    fail("forbidden", killMessage);
    return;
  }
  const wait = deps.rate.take(keyRow.id);
  if (wait > 0) {
    req.resume();
    fail("rate_limit", "Too many requests through this gateway key", { "retry-after": String(wait) });
    return;
  }
  const release = deps.concurrency.acquire(keyRow.id);
  if (release === null) {
    req.resume();
    fail("rate_limit", "Too many concurrent requests through this gateway key", { "retry-after": "2" });
    return;
  }

  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) abort.abort();
  });

  let event: UsageEvent | undefined;
  let fellBack = false;
  const teamId = settings.teamOf(keyRow.userId) ?? keyRow.teamId;
  const base = {
    requestId,
    workspaceId: keyRow.workspaceId,
    userId: keyRow.userId,
    teamId,
    flowKeyId: keyRow.id,
    surface: provider as ProviderId,
    alias: null,
  };

  try {
    // --- body ------------------------------------------------------------
    let body: Buffer | undefined;
    if (method !== "GET" && method !== "HEAD") {
      try {
        body = await readBody(req, cfg.maxBodyBytes);
      } catch (error) {
        if (error instanceof HttpError) fail(error.status === 413 ? "too_large" : "bad_request", error.message);
        return;
      }
    } else {
      req.resume();
    }
    // The body is parsed whatever the client says its content type is: model rules must not depend on
    // a header the caller chooses. Inference endpoints are JSON, so a body that does not parse is refused.
    let parsed: unknown;
    const encoded = String(req.headers["content-encoding"] ?? "identity").toLowerCase() !== "identity";
    if (body && body.length > 0 && !encoded) {
      try {
        parsed = JSON.parse(body.toString("utf8"));
      } catch {
        fail("bad_request", "Request body is not valid JSON");
        return;
      }
    }

    // --- budget and model policy ------------------------------------------
    const verdict = budgets.check({ userId: keyRow.userId, teamId, workspaceId: keyRow.workspaceId });
    if (!verdict.ok) {
      fail("forbidden", `Request blocked: ${verdict.reason}. Ask an admin to raise it.`);
      return;
    }

    let model = modelFromRequest(provider, upstreamPath, parsed);
    let upstreamPathFinal = upstreamPath;
    const requestedModel = model;
    const policy = settings.policy();
    const team = teamId ? policy.teamOverrides[teamId] : undefined;
    const denied = [...policy.deniedModels, ...(team?.deniedModels ?? [])];
    const modelAllowed = (id: string): boolean =>
      !denied.some((prefix) => id.startsWith(prefix)) && (policy.allowedModels.length === 0 || policy.allowedModels.some((prefix) => id.startsWith(prefix)));
    const hasModelRules =
      policy.allowedModels.length > 0 ||
      denied.length > 0 ||
      Object.keys(policy.rewrites).length > 0 ||
      Object.keys(team?.rewrites ?? {}).length > 0 ||
      (verdict.degrade && Object.keys(policy.degradeRewrites).length > 0);
    if (model === undefined && method !== "GET" && method !== "HEAD" && hasModelRules) {
      // Fail closed: if the gateway cannot see which model a request is for, it cannot apply the rules.
      fail(
        "bad_request",
        encoded
          ? "Compressed request bodies are not supported while model rules are active"
          : "The model for this request could not be determined, and model rules are active",
      );
      return;
    }
    if (model !== undefined) {
      const rewrites = { ...policy.rewrites, ...(team?.rewrites ?? {}), ...(verdict.degrade ? policy.degradeRewrites : {}) };
      const effective = rewrites[model] ?? model;
      if (!modelAllowed(effective)) {
        fail("forbidden", `Model ${effective} is not enabled for your workspace`);
        return;
      }
      if (effective !== model) {
        if (provider === "google") {
          upstreamPathFinal = upstreamPath.replace(/\/models\/[^/:]+/, `/models/${encodeURIComponent(effective)}`);
        } else if (parsed !== null && typeof parsed === "object") {
          (parsed as { model?: string }).model = effective;
          body = Buffer.from(JSON.stringify(parsed), "utf8");
        }
        model = effective;
      }
    }

    // --- prompt router: may an OpenAI model answer this one? ---------------
    let routed: Routed | undefined;
    const autoRoute = settings.autoRoute();
    if (provider === "anthropic" && method === "POST" && upstreamPath === "/v1/messages" && model !== undefined && body) {
      routed = await deps.autoRouter.route(deps, {
        config: autoRoute,
        body: parsed,
        bodyBytes: body.length,
        model,
        keyId: keyRow.id,
        requestId,
        modelAllowed,
        who: { requestId, workspaceId: keyRow.workspaceId, userId: keyRow.userId, teamId, flowKeyId: keyRow.id },
      });
      if (routed) log.info("prompt router", { requestId, mode: autoRoute.mode, to: routed.decision.to, reason: routed.decision.reason });
      if (routed?.payload && autoRoute.mode === "on") {
        const wantsStream = (parsed as { stream?: unknown }).stream === true;
        const served = await serveFromOpenAi(deps, res, routed.payload, {
          requestId,
          model: autoRoute.model,
          wantsStream,
          startedAt,
          signal: abort.signal,
          abort: () => abort.abort(),
        });
        if (typeof served !== "string") {
          if (served.outcome === "upstream_stream_error") deps.autoRouter.stayOnClaude(deps, routed.turn, "openai_broke_off");
          event = {
            ...finishEvent(deps, base, { ...served, startedAt, attempts: 1, provider: "openai", model: served.usage?.model ?? autoRoute.model, stream: wantsStream }),
            route: "openai",
            routeReason: routed.decision.reason,
            altCostUsd: served.usage ? costUsd(settings.prices(), model, served.usage) : null,
          };
          return;
        }
        routed = { turn: routed.turn, decision: deps.autoRouter.stayOnClaude(deps, routed.turn, served) };
        fellBack = true;
      }
    }
    // Steps an OpenAI model took earlier in this conversation carry data Anthropic would refuse. This
    // applies with the router off too, so such a conversation can always be continued.
    if (provider === "anthropic" && body && parsed !== undefined && mayHoldOpenAiSteps(body) && cleanForClaude(parsed)) {
      body = Buffer.from(JSON.stringify(parsed), "utf8");
    }

    // --- pick a provider key and call upstream -----------------------------
    let candidates = router.candidates(provider).slice(0, MAX_ATTEMPTS);
    if (candidates.length === 0) candidates = router.coolingFallback(provider);
    if (candidates.length === 0) {
      fail("unavailable", router.hasCredential(provider) ? `No ${provider} key is available right now` : `No ${provider} key is configured on the gateway`, {
        "retry-after": "5",
      });
      return;
    }

    const upstreamBase = cfg.upstreams[provider];
    const search = new URLSearchParams(url.searchParams);
    search.delete("key");
    const target = new URL(upstreamBase.href.replace(/\/$/, "") + upstreamPathFinal + (search.size > 0 ? `?${search.toString()}` : ""));
    if (target.origin !== upstreamBase.origin) {
      fail("bad_request", "Invalid path");
      return;
    }

    let attempts = 0;
    let chosen: (typeof candidates)[number] | undefined;
    let upstream: Awaited<ReturnType<typeof request>> | undefined;
    let sawNetworkError = false;

    for (const cred of candidates) {
      attempts++;
      let secret: string;
      try {
        secret = deps.vault.open(cred.sealed, credentialAad(cred.id, cred.provider));
      } catch {
        log.error("could not open stored provider key", { credentialId: cred.id, provider });
        router.failed(cred.id, "auth");
        continue;
      }
      const headers = buildUpstreamHeaders(req.headers, provider, secret);
      router.begin(cred.id);
      let result: Awaited<ReturnType<typeof request>>;
      try {
        result = await request(target, {
          method: method as "GET" | "POST",
          headers,
          body: body && body.length > 0 ? body : undefined,
          dispatcher: deps.dispatcher,
          signal: abort.signal,
        });
      } catch (error) {
        router.end(cred.id);
        if (abort.signal.aborted) {
          event = finishEvent(deps, base, { startedAt, status: 499, outcome: "client_aborted", attempts, provider, credentialId: cred.id, model, stream: false });
          return;
        }
        sawNetworkError = true;
        router.failed(cred.id, "network");
        log.warn("provider request failed", { provider, credentialId: cred.id, error: error instanceof Error ? error.message : String(error) });
        continue;
      }
      const reason = failureReason(result.statusCode);
      const lastChance = attempts === candidates.length;
      if (reason !== null) {
        router.failed(cred.id, reason, retryAfterSeconds(result.headers["retry-after"]));
        if (!lastChance) {
          await result.body.dump().catch(() => undefined);
          router.end(cred.id);
          log.info("failing over", { provider, credentialId: cred.id, status: result.statusCode, requestId });
          continue;
        }
      }
      chosen = cred;
      upstream = result;
      break;
    }

    if (!chosen || !upstream) {
      fail(
        "unavailable",
        sawNetworkError ? `Could not reach ${provider}. Try again shortly.` : `No usable ${provider} key is available. An admin needs to check the gateway keys.`,
        { "retry-after": "5" },
      );
      event = finishEvent(deps, base, { startedAt, status: 503, outcome: "no_upstream", attempts, provider, credentialId: null, model, stream: false });
      return;
    }

    // --- relay ---------------------------------------------------------
    const chosenId = chosen.id;
    const status = upstream.statusCode;
    const responseHeaders: Record<string, string | string[]> = {};
    for (const [name, value] of Object.entries(upstream.headers)) {
      if (value === undefined || NEVER_RETURN.has(name.toLowerCase())) continue;
      responseHeaders[name.toLowerCase()] = value;
    }
    responseHeaders["x-flow-request-id"] = requestId;
    const streaming = String(upstream.headers["content-type"] ?? "").includes("text/event-stream");
    const sniffer = status < 400 && method === "POST" ? new UsageSniffer(provider, streaming) : undefined;

    res.writeHead(status, responseHeaders);
    res.flushHeaders();

    let ttfbMs: number | null = null;
    let outcome = status < 400 ? "ok" : `upstream_${status}`;
    try {
      for await (const chunk of upstream.body as AsyncIterable<Buffer>) {
        if (ttfbMs === null) ttfbMs = deps.now() - startedAt;
        sniffer?.push(chunk);
        if (!(await writeChunk(res, chunk))) {
          abort.abort();
          outcome = "client_aborted";
          break;
        }
      }
      if (outcome !== "client_aborted") res.end();
    } catch (error) {
      if (abort.signal.aborted) {
        outcome = "client_aborted";
      } else {
        outcome = "upstream_stream_error";
        log.warn("provider stream failed after first byte", { provider, credentialId: chosenId, error: error instanceof Error ? error.message : String(error) });
        res.destroy();
      }
    } finally {
      router.end(chosenId);
      upstream.body.destroy();
    }
    if (outcome === "ok") router.succeeded(chosenId);

    // count_tokens is a free helper call: it is relayed and rate limited but not recorded as spend.
    if (method === "POST" && !upstreamPath.endsWith("/count_tokens")) {
      const usage = sniffer?.finish();
      event = finishEvent(deps, base, {
        startedAt,
        status,
        outcome,
        attempts,
        provider,
        credentialId: chosenId,
        model: usage?.model ?? sniffer?.seenModel ?? model,
        requestedModel,
        stream: streaming,
        usage,
        ttfbMs,
      });
      if (routed) {
        const shadow = routed.decision.to === "openai";
        event.route = shadow ? "shadow" : fellBack ? "fallback" : "claude";
        event.routeReason = routed.decision.reason;
        if (shadow && usage) event.altCostUsd = costUsd(settings.prices(), autoRoute.model, usage);
      }
    }
  } catch (error) {
    log.error("relay error", { requestId, error: error instanceof Error ? error.message : String(error) });
    if (!res.headersSent) fail("unavailable", "The gateway hit an internal error");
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

interface FinishInput {
  startedAt: number;
  status: number;
  outcome: string;
  attempts: number;
  provider: ProviderId;
  credentialId: string | null;
  model: string | undefined;
  requestedModel?: string | undefined;
  stream: boolean;
  usage?: Usage | undefined;
  ttfbMs?: number | null;
}

function finishEvent(
  deps: Deps,
  base: Pick<UsageEvent, "requestId" | "workspaceId" | "userId" | "teamId" | "flowKeyId" | "surface" | "alias">,
  f: FinishInput,
): UsageEvent {
  const usage = f.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const model = f.model ?? null;
  return {
    ...base,
    ts: f.startedAt,
    provider: f.provider,
    credentialId: f.credentialId,
    model,
    status: f.status,
    outcome: f.outcome,
    stream: f.stream,
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    costUsd: f.usage ? costUsd(deps.settings.prices(), model ?? undefined, usage) : null,
    latencyMs: deps.now() - f.startedAt,
    ttfbMs: f.ttfbMs ?? null,
    attempts: f.attempts,
  };
}
