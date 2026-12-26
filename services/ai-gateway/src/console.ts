import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { request } from "undici";
import { z } from "zod";
import { runChat } from "./agent.ts";
import type { Deps } from "./context.ts";
import { priceFor } from "./cost.ts";
import { PROVIDER_IDS, type ProviderId } from "./config.ts";
import { checkEgress } from "./egress.ts";
import { clientIp, HttpError, readBody, sendJson } from "./httpUtil.ts";
import { IdentityUnavailableError, type Principal } from "./identity.ts";
import { generateKey } from "./keys.ts";
import { upstreamAuthHeaders } from "./providers.ts";
import { dayStart, monthStart } from "./router.ts";
import {
  autoRouteSchema,
  killSwitchSchema,
  policySchema,
  pricesSchema,
  teamsSchema,
  type BudgetRow,
  type CredentialRow,
  type FlowKeyRow,
  type GroupBy,
  type UsageFilter,
} from "./types.ts";
import { credentialAad } from "./vault.ts";

/**
 * The management API behind Settings -> AI & Agents. Everything here is JSON in the shape
 * `{ data }` or `{ error: { code, message } }`. The caller is identified by their PMS session
 * (see identity.ts); nothing here ever returns a stored provider key, and a gateway key is shown
 * exactly once, when it is created.
 */

const VERSION = "1.0.0";
const MAX_ACTIVE_KEYS_PER_USER = 10;
const DEFAULT_KEY_DAYS = 90;
const GROUPS: GroupBy[] = ["user", "team", "model", "provider", "day", "surface"];

class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const ok = (res: ServerResponse, data: unknown, status = 200): void => sendJson(res, status, { data });
const fail = (res: ServerResponse, status: number, code: string, message: string): void =>
  sendJson(res, status, { error: { code, message } });

async function readJson<S extends z.ZodType>(req: IncomingMessage, schema: S): Promise<z.infer<S>> {
  let raw: Buffer;
  try {
    raw = await readBody(req, 1024 * 1024);
  } catch (error) {
    if (error instanceof HttpError) throw new ApiError(error.status, error.code, error.message);
    throw error;
  }
  let value: unknown;
  try {
    value = raw.length === 0 ? {} : JSON.parse(raw.toString("utf8"));
  } catch {
    throw new ApiError(400, "bad_request", "Request body is not valid JSON");
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ApiError(400, "invalid", `${issue?.path.join(".") || "body"}: ${issue?.message ?? "invalid"}`);
  }
  return parsed.data;
}

function audit(deps: Deps, p: Principal, req: IncomingMessage, action: string, target: string, detail: Record<string, unknown> = {}): void {
  try {
    deps.store.insertAudit({
      ts: deps.now(),
      actorId: p.userId,
      actorEmail: p.email,
      action,
      target,
      detail,
      ip: clientIp(req),
    });
  } catch (error) {
    deps.log.error("could not write audit event", { action, error: error instanceof Error ? error.message : String(error) });
  }
}

// ---------------------------------------------------------------------------
// Provider-key validation: API keys only
// ---------------------------------------------------------------------------

/**
 * The vault holds company API keys and nothing else. A subscription login token, a session cookie
 * or an auth file is refused on the way in, because routing other people's requests through a
 * seat's login breaks the provider's terms (see docs/ARCHITECTURE.md, "What is deliberately not built").
 * This is a safeguard against honest mistakes, not a security boundary.
 */
export function rejectNonApiKey(provider: ProviderId, secret: string): string | undefined {
  const s = secret.trim();
  if (s.length < 20) return "That is too short to be an API key.";
  if (/\s/.test(s)) return "An API key has no spaces or line breaks. Paste only the key.";
  if (s.startsWith("{") || s.startsWith("[")) return "That looks like a credentials file, not an API key.";
  if (/^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\./.test(s)) return "That looks like a login session token, not an API key.";
  if (provider === "anthropic" && /^sk-ant-o(at|rt)/.test(s)) {
    return "That is a Claude subscription login token. The gateway only accepts API keys created in the Anthropic Console.";
  }
  if (provider === "anthropic" && !s.startsWith("sk-ant-")) return "Anthropic API keys start with sk-ant-.";
  if (provider === "openai" && !s.startsWith("sk-")) return "OpenAI API keys start with sk-.";
  if (provider === "google" && !s.startsWith("AIza")) return "Google AI API keys start with AIza.";
  return undefined;
}

// ---------------------------------------------------------------------------
// Serialisers: nothing secret ever leaves through these
// ---------------------------------------------------------------------------

function credentialView(deps: Deps, c: CredentialRow) {
  const t = deps.now();
  const month = deps.store.sumUsage({ credentialId: c.id, since: monthStart(t) });
  return {
    id: c.id,
    provider: c.provider,
    label: c.label,
    last4: c.last4,
    status: c.status,
    health: c.health,
    coolingDownUntil: c.cooldownUntil > t ? c.cooldownUntil : null,
    spendCapUsd: c.spendCapUsd,
    tokenCap: c.tokenCap,
    lastUsedAt: c.lastUsedAt,
    createdAt: c.createdAt,
    createdBy: c.createdBy,
    month: { requests: month.requests, tokens: month.tokens, costUsd: month.costUsd },
  };
}

function keyView(k: FlowKeyRow, now: number) {
  return {
    id: k.id,
    name: k.name,
    userId: k.userId,
    userEmail: k.userEmail,
    prefix: k.prefix,
    last4: k.last4,
    createdAt: k.createdAt,
    expiresAt: k.expiresAt,
    revokedAt: k.revokedAt,
    lastUsedAt: k.lastUsedAt,
    active: k.revokedAt === null && (k.expiresAt === null || k.expiresAt > now),
  };
}

// ---------------------------------------------------------------------------
// Provider key test: a model-list call, which proves the key works without spending tokens
// ---------------------------------------------------------------------------

const TEST_PATH: Record<ProviderId, string> = {
  anthropic: "/v1/models?limit=1",
  openai: "/v1/models",
  google: "/v1beta/models?pageSize=1",
};

async function testCredential(deps: Deps, c: CredentialRow): Promise<{ ok: boolean; status: number | null; message: string }> {
  let secret: string;
  try {
    secret = deps.vault.open(c.sealed, credentialAad(c.id, c.provider));
  } catch {
    return { ok: false, status: null, message: "The stored key could not be decrypted. Check GATEWAY_MASTER_KEY or enter the key again." };
  }
  const base = deps.cfg.upstreams[c.provider];
  const url = new URL(base.href.replace(/\/$/, "") + TEST_PATH[c.provider]);
  try {
    const res = await request(url, {
      method: "GET",
      headers: {
        accept: "application/json",
        ...(c.provider === "anthropic" ? { "anthropic-version": "2023-06-01" } : {}),
        ...upstreamAuthHeaders(c.provider, secret),
      },
      dispatcher: deps.dispatcher,
      headersTimeout: 15_000,
      bodyTimeout: 15_000,
    });
    await res.body.dump().catch(() => undefined);
    if (res.statusCode >= 200 && res.statusCode < 300) return { ok: true, status: res.statusCode, message: "The provider accepted the key." };
    if (res.statusCode === 401 || res.statusCode === 403) {
      return { ok: false, status: res.statusCode, message: "The provider rejected the key. It may be revoked or mistyped." };
    }
    return { ok: false, status: res.statusCode, message: `The provider answered ${res.statusCode}. Try again shortly.` };
  } catch (error) {
    return { ok: false, status: null, message: `Could not reach the provider: ${error instanceof Error ? error.message : "network error"}` };
  }
}

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const providerSchema = z.enum(PROVIDER_IDS);
const capUsd = z.number().min(0).max(1_000_000).nullable();
const capTokens = z.number().int().min(0).max(1e13).nullable();

const credentialCreate = z.object({
  provider: providerSchema,
  label: z.string().trim().min(1).max(80),
  secret: z.string().min(1).max(500),
  spendCapUsd: capUsd.optional(),
  tokenCap: capTokens.optional(),
});
const credentialPatch = z.object({
  label: z.string().trim().min(1).max(80).optional(),
  status: z.enum(["active", "disabled"]).optional(),
  secret: z.string().min(1).max(500).optional(),
  spendCapUsd: capUsd.optional(),
  tokenCap: capTokens.optional(),
});
const budgetUpsert = z
  .object({
    scope: z.enum(["workspace", "team", "user"]),
    scopeId: z.string().trim().min(1).max(200),
    period: z.enum(["day", "month"]),
    limitUsd: z.number().min(0).max(10_000_000).nullable().default(null),
    limitTokens: z.number().int().min(0).max(1e14).nullable().default(null),
    softPct: z.number().int().min(1).max(100).default(80),
  })
  .refine((b) => b.limitUsd !== null || b.limitTokens !== null, { message: "Set a dollar limit, a token limit, or both" });
const keyCreate = z.object({
  name: z.string().trim().min(1).max(80),
  expiresInDays: z.number().int().min(1).max(365).default(DEFAULT_KEY_DAYS),
});

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

function originAllowed(deps: Deps, req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (typeof origin !== "string") {
    // Browsers always send Origin on cross-site writes; a cross-site request without one is not a browser we trust.
    return req.headers["sec-fetch-site"] !== "cross-site";
  }
  return deps.cfg.allowedOrigins.includes(origin);
}

const mustAdmin = (p: Principal): void => {
  if (!p.isAdmin) throw new ApiError(403, "forbidden", "Only AI administrators can do this");
};
const mustUse = (p: Principal): void => {
  if (!p.canUse) throw new ApiError(403, "forbidden", "You do not have AI access. Ask an admin to enable it.");
};
const mustAudit = (p: Principal): void => {
  if (!p.canAudit) throw new ApiError(403, "forbidden", "You do not have permission to read usage and audit data");
};

function usageFilter(p: Principal, q: URLSearchParams, now: number): UsageFilter {
  const days = Math.min(Math.max(Number(q.get("days") ?? 30) || 30, 1), 366);
  const filter: UsageFilter = { since: dayStart(now) - (days - 1) * 86_400_000, workspaceId: p.workspaceId };
  const userId = q.get("userId");
  const teamId = q.get("teamId");
  if (userId) filter.userId = userId;
  if (teamId) filter.teamId = teamId;
  return filter;
}

/** Handles everything under /console. `path` is the part after "/console". */
export async function handleConsole(deps: Deps, req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
  const method = (req.method ?? "GET").toUpperCase();
  const url = new URL(req.url ?? "/", "http://gateway.local");
  const parts = path.split("/").filter(Boolean);
  const [root, second] = parts;

  try {
    const principal = await deps.identity.fromRequest(req);
    if (!principal) {
      req.resume();
      fail(res, 401, "unauthenticated", "Sign in to Ninehawk PMS to manage AI access");
      return;
    }
    if (method !== "GET" && method !== "HEAD" && principal.via === "session" && !originAllowed(deps, req)) {
      req.resume();
      fail(res, 403, "bad_origin", "This request did not come from an allowed Ninehawk page");
      return;
    }
    const p = principal;
    const now = deps.now();
    const q = url.searchParams;

    // --- who am I ---------------------------------------------------------
    if (root === "me" && method === "GET") {
      ok(res, {
        user: { id: p.userId, email: p.email, name: p.name },
        workspace: { id: p.workspaceId, slug: p.workspaceSlug },
        isAdmin: p.isAdmin,
        canUse: p.canUse,
        canAudit: p.canAudit,
        teamId: deps.settings.teamOf(p.userId),
      });
      return;
    }

    // --- chat (Flow agent) ------------------------------------------------
    if (root === "chat" && method === "POST") {
      await runChat(deps, p, req, res);
      return;
    }
    if (root === "aliases" && method === "GET") {
      mustUse(p);
      const policy = deps.settings.policy();
      ok(res, {
        defaultAlias: policy.agent.defaultAlias,
        aliases: Object.keys(policy.agent.aliases).map((name) => ({ name, targets: policy.agent.aliases[name]?.targets.length ?? 0 })),
      });
      return;
    }

    // --- client setup -----------------------------------------------------
    if (root === "setup" && method === "GET") {
      mustUse(p);
      ok(res, { baseUrl: deps.cfg.publicBaseUrl ?? null });
      return;
    }

    // --- personal gateway keys -------------------------------------------
    if (root === "keys") {
      if (method === "GET" && second === undefined) {
        mustUse(p);
        const all = p.isAdmin && q.get("all") === "1";
        const rows = deps.store.listKeys(all ? { workspaceId: p.workspaceId } : { userId: p.userId, workspaceId: p.workspaceId });
        ok(res, rows.map((k) => keyView(k, now)));
        return;
      }
      if (method === "POST" && second === undefined) {
        mustUse(p);
        if (p.via === "bootstrap") throw new ApiError(400, "bootstrap", "The bootstrap token cannot own keys. Sign in as a person.");
        const body = await readJson(req, keyCreate);
        const active = deps.store.listKeys({ userId: p.userId, workspaceId: p.workspaceId }).filter((k) => k.revokedAt === null && (k.expiresAt === null || k.expiresAt > now));
        if (active.length >= MAX_ACTIVE_KEYS_PER_USER) {
          throw new ApiError(409, "too_many_keys", `You already have ${MAX_ACTIVE_KEYS_PER_USER} active keys. Revoke one first.`);
        }
        const generated = generateKey();
        const row: FlowKeyRow = {
          id: randomUUID(),
          workspaceId: p.workspaceId,
          userId: p.userId,
          userEmail: p.email,
          teamId: null,
          name: body.name,
          prefix: generated.prefix,
          last4: generated.last4,
          hash: generated.hash,
          createdAt: now,
          expiresAt: now + body.expiresInDays * 86_400_000,
          revokedAt: null,
          lastUsedAt: null,
        };
        deps.store.insertKey(row);
        audit(deps, p, req, "key.create", row.id, { name: row.name, expiresAt: row.expiresAt });
        // The only time the full key is ever returned.
        ok(res, { ...keyView(row, now), key: generated.key }, 201);
        return;
      }
      if (method === "DELETE" && second !== undefined) {
        mustUse(p);
        const key = deps.store.getKey(second);
        if (!key || key.workspaceId !== p.workspaceId || (key.userId !== p.userId && !p.isAdmin)) {
          throw new ApiError(404, "not_found", "Key not found");
        }
        deps.store.revokeKey(key.id, now);
        audit(deps, p, req, "key.revoke", key.id, { name: key.name, owner: key.userEmail });
        ok(res, { revoked: true });
        return;
      }
    }

    // --- my usage ---------------------------------------------------------
    if (root === "usage" && second === "me" && method === "GET") {
      mustUse(p);
      const teamId = deps.settings.teamOf(p.userId);
      const today = deps.store.sumUsage({ userId: p.userId, workspaceId: p.workspaceId, since: dayStart(now) });
      const month = deps.store.sumUsage({ userId: p.userId, workspaceId: p.workspaceId, since: monthStart(now) });
      const byModel = deps.store.usageGroups({ userId: p.userId, workspaceId: p.workspaceId, since: monthStart(now) }, "model", 20);
      ok(res, { today, month, byModel, budgets: deps.budgets.status({ userId: p.userId, teamId, workspaceId: p.workspaceId }) });
      return;
    }

    // --- everything below needs admin or audit rights ----------------------
    if (root === "usage" && second === "summary" && method === "GET") {
      mustAudit(p);
      const filter = usageFilter(p, q, now);
      const requested = q.get("groupBy") ?? "user";
      const groupBy = (GROUPS as string[]).includes(requested) ? (requested as GroupBy) : "user";
      ok(res, {
        totals: deps.store.sumUsage(filter),
        groupBy,
        groups: deps.store.usageGroups(filter, groupBy, 200),
      });
      return;
    }
    if (root === "usage" && second === "routing" && method === "GET") {
      mustAudit(p);
      ok(res, deps.store.routingGroups(usageFilter(p, q, now)));
      return;
    }
    if (root === "usage" && second === "events" && method === "GET") {
      mustAudit(p);
      const filter = usageFilter(p, q, now);
      const limit = Math.min(Math.max(Number(q.get("limit") ?? 100) || 100, 1), 500);
      const before = q.get("before") ? Number(q.get("before")) : undefined;
      ok(res, deps.store.listUsage(filter, limit, Number.isFinite(before) ? before : undefined));
      return;
    }
    if (root === "audit" && method === "GET") {
      mustAudit(p);
      ok(res, deps.store.listAudit(Math.min(Math.max(Number(q.get("limit") ?? 200) || 200, 1), 1000)));
      return;
    }

    if (root === "status" && method === "GET") {
      mustAdmin(p);
      const credentials = deps.store.listCredentials();
      const providers = Object.fromEntries(
        PROVIDER_IDS.map((id) => {
          const list = credentials.filter((c) => c.provider === id);
          return [
            id,
            {
              keys: list.length,
              healthy: list.filter((c) => c.status === "active" && c.health === "ok" && c.cooldownUntil <= now).length,
              coolingDown: list.filter((c) => c.status === "active" && c.cooldownUntil > now).length,
              authFailed: list.filter((c) => c.health === "auth_failed").length,
            },
          ];
        }),
      );
      ok(res, {
        version: VERSION,
        providers,
        killSwitch: deps.settings.killSwitch(),
        egress: { proxyConfigured: deps.cfg.egressProxyUrl !== undefined, expectedIp: deps.cfg.expectedEgressIp ?? null },
        publicBaseUrl: deps.cfg.publicBaseUrl ?? null,
        today: deps.store.sumUsage({ workspaceId: p.workspaceId, since: dayStart(now) }),
        month: deps.store.sumUsage({ workspaceId: p.workspaceId, since: monthStart(now) }),
        pricesConfigured: Object.keys(deps.settings.prices()).length,
      });
      return;
    }
    if (root === "egress-check" && method === "POST") {
      mustAdmin(p);
      req.resume();
      const report = await checkEgress(deps.cfg, deps.dispatcher);
      audit(deps, p, req, "egress.check", "egress", { observedIp: report.observedIp, matches: report.matches });
      ok(res, report);
      return;
    }

    // --- provider keys ----------------------------------------------------
    if (root === "credentials") {
      mustAdmin(p);
      if (method === "GET" && second === undefined) {
        ok(res, deps.store.listCredentials().map((c) => credentialView(deps, c)));
        return;
      }
      if (method === "POST" && second === undefined) {
        const body = await readJson(req, credentialCreate);
        const problem = rejectNonApiKey(body.provider, body.secret);
        if (problem) throw new ApiError(400, "not_an_api_key", problem);
        const secret = body.secret.trim();
        const id = randomUUID();
        const row: CredentialRow = {
          id,
          provider: body.provider,
          label: body.label,
          sealed: deps.vault.seal(secret, credentialAad(id, body.provider)),
          last4: secret.slice(-4),
          status: "active",
          health: "ok",
          cooldownUntil: 0,
          spendCapUsd: body.spendCapUsd ?? null,
          tokenCap: body.tokenCap ?? null,
          lastUsedAt: null,
          createdBy: p.email,
          createdAt: now,
          updatedAt: now,
        };
        deps.store.insertCredential(row);
        deps.router.invalidate();
        audit(deps, p, req, "credential.create", id, { provider: row.provider, label: row.label, last4: row.last4 });
        ok(res, credentialView(deps, row), 201);
        return;
      }
      if (second !== undefined) {
        const cred = deps.store.getCredential(second);
        if (!cred) throw new ApiError(404, "not_found", "Provider key not found");
        const sub = parts[2];
        if (method === "POST" && sub === "test") {
          req.resume();
          const result = await testCredential(deps, cred);
          if (result.status === 401) deps.store.updateCredential(cred.id, { health: "auth_failed", updatedAt: now });
          else if (result.ok) deps.store.updateCredential(cred.id, { health: "ok", cooldownUntil: 0, updatedAt: now });
          deps.router.invalidate();
          audit(deps, p, req, "credential.test", cred.id, { ok: result.ok, status: result.status });
          ok(res, result);
          return;
        }
        if (method === "PATCH" && sub === undefined) {
          const body = await readJson(req, credentialPatch);
          const patch: Partial<Omit<CredentialRow, "id" | "provider" | "createdAt">> = { updatedAt: now };
          const changed: string[] = [];
          if (body.label !== undefined) {
            patch.label = body.label;
            changed.push("label");
          }
          if (body.status !== undefined) {
            patch.status = body.status;
            changed.push("status");
          }
          if (body.spendCapUsd !== undefined) {
            patch.spendCapUsd = body.spendCapUsd;
            changed.push("spendCapUsd");
          }
          if (body.tokenCap !== undefined) {
            patch.tokenCap = body.tokenCap;
            changed.push("tokenCap");
          }
          if (body.secret !== undefined) {
            const problem = rejectNonApiKey(cred.provider, body.secret);
            if (problem) throw new ApiError(400, "not_an_api_key", problem);
            const secret = body.secret.trim();
            patch.sealed = deps.vault.seal(secret, credentialAad(cred.id, cred.provider));
            patch.last4 = secret.slice(-4);
            patch.health = "ok";
            patch.cooldownUntil = 0;
            changed.push("secret");
          }
          deps.store.updateCredential(cred.id, patch);
          deps.router.invalidate();
          audit(deps, p, req, changed.includes("secret") ? "credential.rotate" : "credential.update", cred.id, { changed });
          const updated = deps.store.getCredential(cred.id);
          ok(res, updated ? credentialView(deps, updated) : { id: cred.id });
          return;
        }
        if (method === "DELETE" && sub === undefined) {
          deps.store.deleteCredential(cred.id);
          deps.router.invalidate();
          audit(deps, p, req, "credential.delete", cred.id, { provider: cred.provider, label: cred.label, last4: cred.last4 });
          ok(res, { deleted: true });
          return;
        }
      }
    }

    // --- policy, prices, kill switch, teams, budgets ----------------------
    if (root === "policy") {
      mustAdmin(p);
      if (method === "GET") {
        ok(res, deps.settings.policy());
        return;
      }
      if (method === "PUT") {
        const value = await readJson(req, policySchema);
        for (const [alias, def] of Object.entries(value.agent.aliases)) {
          if (def.targets.length === 0) throw new ApiError(400, "invalid", `Alias "${alias}" needs at least one model`);
        }
        if (value.agent.aliases[value.agent.defaultAlias] === undefined) {
          throw new ApiError(400, "invalid", `The default alias "${value.agent.defaultAlias}" is not defined`);
        }
        deps.settings.setPolicy(value);
        audit(deps, p, req, "policy.update", "policy", { aliases: Object.keys(value.agent.aliases), strategy: value.agent.strategy });
        ok(res, value);
        return;
      }
    }
    if (root === "autoroute") {
      mustAdmin(p);
      if (method === "GET") {
        ok(res, deps.settings.autoRoute());
        return;
      }
      if (method === "PUT") {
        const value = await readJson(req, autoRouteSchema);
        if (value.mode !== "off") {
          if (value.model === "") throw new ApiError(400, "invalid", "Choose the OpenAI model that answers simple prompts");
          // Without prices the routed spend would not count against budgets, and savings could not be shown.
          for (const model of [value.model, value.classifier?.model]) {
            if (model !== undefined && !priceFor(deps.settings.prices(), model)) throw new ApiError(400, "invalid", `Set a price for "${model}" first, under Model prices`);
          }
          if (!deps.router.hasCredential("openai")) throw new ApiError(400, "invalid", "Add an OpenAI API key first");
        }
        deps.settings.setAutoRoute(value);
        audit(deps, p, req, "autoroute.update", "autoroute", { mode: value.mode, model: value.model, everyone: value.everyone, users: value.users.length, classifier: value.classifier?.model ?? null });
        ok(res, value);
        return;
      }
    }
    if (root === "prices") {
      mustAdmin(p);
      if (method === "GET") {
        ok(res, deps.settings.prices());
        return;
      }
      if (method === "PUT") {
        const value = await readJson(req, pricesSchema);
        deps.settings.setPrices(value);
        deps.budgets.invalidate();
        audit(deps, p, req, "prices.update", "prices", { models: Object.keys(value).length });
        ok(res, value);
        return;
      }
    }
    if (root === "killswitch") {
      mustAdmin(p);
      if (method === "GET") {
        ok(res, deps.settings.killSwitch());
        return;
      }
      if (method === "PUT") {
        const value = await readJson(req, killSwitchSchema);
        deps.settings.setKillSwitch(value);
        audit(deps, p, req, "killswitch.update", "killswitch", { global: value.global, providers: value.providers, users: value.users.length });
        ok(res, value);
        return;
      }
    }
    if (root === "teams") {
      mustAdmin(p);
      if (method === "GET") {
        ok(res, deps.settings.teams());
        return;
      }
      if (method === "PUT") {
        const value = await readJson(req, teamsSchema);
        deps.settings.setTeams(value);
        deps.budgets.invalidate();
        audit(deps, p, req, "teams.update", "teams", { members: Object.keys(value).length });
        ok(res, value);
        return;
      }
    }
    if (root === "budgets") {
      mustAdmin(p);
      if (method === "GET" && second === undefined) {
        ok(res, deps.store.listBudgets());
        return;
      }
      if (method === "PUT" && second === undefined) {
        const body = await readJson(req, budgetUpsert);
        const row: BudgetRow = { id: randomUUID(), ...body, createdAt: now, updatedAt: now };
        const saved = deps.store.upsertBudget(row);
        deps.budgets.invalidate();
        audit(deps, p, req, "budget.upsert", saved.id, { scope: saved.scope, scopeId: saved.scopeId, period: saved.period, limitUsd: saved.limitUsd, limitTokens: saved.limitTokens });
        ok(res, saved);
        return;
      }
      if (method === "DELETE" && second !== undefined) {
        const removed = deps.store.deleteBudget(second);
        if (!removed) throw new ApiError(404, "not_found", "Budget not found");
        deps.budgets.invalidate();
        audit(deps, p, req, "budget.delete", second);
        ok(res, { deleted: true });
        return;
      }
    }

    req.resume();
    fail(res, 404, "not_found", "Unknown console endpoint");
  } catch (error) {
    if (error instanceof ApiError) {
      req.resume();
      fail(res, error.status, error.code, error.message);
      return;
    }
    if (error instanceof IdentityUnavailableError) {
      req.resume();
      fail(res, 503, "identity_unavailable", "Ninehawk PMS could not confirm your session right now. Try again in a moment.");
      return;
    }
    deps.log.error("console error", { path, error: error instanceof Error ? error.message : String(error) });
    if (!res.headersSent) fail(res, 500, "internal", "The gateway hit an internal error");
  }
}
