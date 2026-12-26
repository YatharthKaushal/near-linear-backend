import { z } from "zod";
import type { ProviderId } from "./config.ts";

export type { ProviderId };

/** Token counts split into disjoint buckets, so cost = sum(bucket * price). */
export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  model?: string;
}

export const emptyUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
export const totalTokens = (u: Usage): number => u.input + u.output + u.cacheRead + u.cacheWrite;

export interface CredentialRow {
  id: string;
  provider: ProviderId;
  label: string;
  sealed: string;
  last4: string;
  status: "active" | "disabled";
  health: "ok" | "auth_failed";
  cooldownUntil: number;
  spendCapUsd: number | null;
  tokenCap: number | null;
  lastUsedAt: number | null;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface FlowKeyRow {
  id: string;
  workspaceId: string;
  userId: string;
  userEmail: string;
  teamId: string | null;
  name: string;
  prefix: string;
  last4: string;
  hash: string;
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  lastUsedAt: number | null;
}

export interface BudgetRow {
  id: string;
  scope: "workspace" | "team" | "user";
  scopeId: string;
  period: "day" | "month";
  limitUsd: number | null;
  limitTokens: number | null;
  softPct: number;
  createdAt: number;
  updatedAt: number;
}

/** "router" is the prompt router's own classifier calls. */
export type Surface = ProviderId | "agent" | "router";

export interface UsageEvent {
  ts: number;
  requestId: string;
  workspaceId: string;
  userId: string;
  teamId: string | null;
  flowKeyId: string | null;
  surface: Surface;
  alias: string | null;
  provider: ProviderId | null;
  credentialId: string | null;
  model: string | null;
  status: number;
  outcome: string;
  stream: boolean;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number | null;
  latencyMs: number;
  ttfbMs: number | null;
  attempts: number;
  /**
   * What the prompt router did: "openai" (answered there), "shadow" (would have been), "claude" (kept),
   * "fallback" (tried OpenAI, Claude answered) or "classifier" (its own call). Null when it was not involved.
   */
  route?: string | null;
  routeReason?: string | null;
  /** The same tokens priced on the model not used, for "openai" and "shadow" rows. */
  altCostUsd?: number | null;
}

export interface RoutingGroup {
  route: string;
  reason: string;
  requests: number;
  costUsd: number;
  altCostUsd: number;
  /** Requests with both prices known: the only ones `comparedCostUsd` and `altCostUsd` cover. */
  compared: number;
  comparedCostUsd: number;
}

export interface UsageRow extends UsageEvent {
  id: number;
}

export interface AuditEvent {
  ts: number;
  actorId: string;
  actorEmail: string;
  action: string;
  target: string;
  detail: Record<string, unknown>;
  ip: string | null;
}

export interface AuditRow extends AuditEvent {
  id: number;
}

export interface UsageSum {
  requests: number;
  tokens: number;
  costUsd: number;
  unpricedRequests: number;
}

export interface UsageFilter {
  since?: number;
  until?: number;
  userId?: string;
  teamId?: string;
  workspaceId?: string;
  credentialId?: string;
}

export type GroupBy = "user" | "team" | "model" | "provider" | "day" | "surface";

export interface UsageGroup extends UsageSum {
  key: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

// ---------------------------------------------------------------------------
// Settings stored as JSON: policy, prices, kill switch
// ---------------------------------------------------------------------------

const providerEnum = z.enum(["anthropic", "openai", "google"]);

export const targetSchema = z.object({
  provider: providerEnum,
  model: z.string().min(1).max(200),
});
export type Target = z.infer<typeof targetSchema>;

const modelMap = z.record(z.string().min(1).max(200), z.string().min(1).max(200));

export const policySchema = z.object({
  /** Prefix match, applied to coding-client requests. Empty means every model is allowed. */
  allowedModels: z.array(z.string().min(1).max(200)).max(200).default([]),
  /** Prefix match: "claude-opus" blocks every model whose id starts with it. */
  deniedModels: z.array(z.string().min(1).max(200)).max(200).default([]),
  /** Exact-match rewrite applied to coding-client requests, e.g. send opus requests to sonnet. */
  rewrites: modelMap.default({}),
  /** Extra rewrites that apply only once a soft budget threshold is reached. */
  degradeRewrites: modelMap.default({}),
  teamOverrides: z
    .record(
      z.string().min(1).max(100),
      z.object({
        deniedModels: z.array(z.string().min(1).max(200)).max(200).default([]),
        rewrites: modelMap.default({}),
      }),
    )
    .default({}),
  agent: z
    .object({
      defaultAlias: z.string().min(1).max(100).default("flow/balanced"),
      /** "priority" tries targets in order; "cost" sorts by configured price first. */
      strategy: z.enum(["priority", "cost"]).default("priority"),
      aliases: z
        .record(z.string().min(1).max(100), z.object({ targets: z.array(targetSchema).max(20) }))
        .default({}),
      /** When a soft budget threshold is reached, use this alias instead (e.g. deep -> balanced). */
      degrade: z.record(z.string(), z.string()).default({}),
    })
    .default({
      defaultAlias: "flow/balanced",
      strategy: "priority",
      aliases: {},
      degrade: {},
    }),
});
export type Policy = z.infer<typeof policySchema>;

/** Seed values only. Model ids and the aliases are editable in Settings -> AI & Agents. */
export const defaultPolicy = (): Policy =>
  policySchema.parse({
    agent: {
      defaultAlias: "flow/balanced",
      strategy: "priority",
      aliases: {
        "flow/fast": { targets: [{ provider: "anthropic", model: "claude-haiku-5-5" }] },
        "flow/balanced": { targets: [{ provider: "anthropic", model: "claude-sonnet-5-5" }] },
        "flow/deep": { targets: [{ provider: "anthropic", model: "claude-opus-5-5" }] },
      },
      degrade: { "flow/deep": "flow/balanced" },
    },
  });

const price = z.object({
  inputPerMTok: z.number().min(0),
  outputPerMTok: z.number().min(0),
  cacheReadPerMTok: z.number().min(0).optional(),
  cacheWritePerMTok: z.number().min(0).optional(),
});
export const pricesSchema = z.record(z.string().min(1).max(200), price);
export type Prices = z.infer<typeof pricesSchema>;
export type Price = z.infer<typeof price>;

/** The prompt router (autoroute.ts). */
export const autoRouteSchema = z.object({
  /** shadow = decide and record, but Claude still answers everything. */
  mode: z.enum(["off", "shadow", "on"]).default("off"),
  everyone: z.boolean().default(false),
  /** Pilot users, when `everyone` is false. */
  users: z.array(z.string().min(1).max(200)).max(1000).default([]),
  /** OpenAI model that answers the simple prompts. Empty until an admin picks one. */
  model: z.string().trim().max(200).default(""),
  reasoningEffort: z.enum(["minimal", "low", "medium", "high"]).nullable().default("low"),
  /** Small model that labels each prompt. Null = keyword rules only. */
  classifier: z.object({ provider: z.enum(["anthropic", "openai"]), model: z.string().trim().min(1).max(200) }).nullable().default(null),
  /** Only requests for these models (by prefix) are considered. */
  fromModels: z.array(z.string().min(1).max(200)).max(50).default(["claude-opus", "claude-sonnet", "claude-fable"]),
  maxContextTokens: z.number().int().min(1000).max(1_000_000).default(60_000),
});
export type AutoRoute = z.infer<typeof autoRouteSchema>;

export const teamsSchema = z.record(z.string().min(1).max(200), z.string().min(1).max(100));

export const killSwitchSchema = z.object({
  global: z.boolean().default(false),
  message: z.string().max(300).optional(),
  providers: z.partialRecord(providerEnum, z.boolean()).default({}),
  users: z.array(z.string().min(1).max(200)).max(1000).default([]),
});
export type KillSwitch = z.infer<typeof killSwitchSchema>;
