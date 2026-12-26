import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import type { Store } from "./store.ts";
import type {
  AuditEvent,
  AuditRow,
  BudgetRow,
  CredentialRow,
  FlowKeyRow,
  GroupBy,
  RoutingGroup,
  UsageEvent,
  UsageFilter,
  UsageGroup,
  UsageRow,
  UsageSum,
} from "./types.ts";

const MIGRATIONS: string[] = [
  `
  CREATE TABLE credentials (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    label TEXT NOT NULL,
    sealed TEXT NOT NULL,
    last4 TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    health TEXT NOT NULL DEFAULT 'ok',
    cooldown_until INTEGER NOT NULL DEFAULT 0,
    spend_cap_usd REAL,
    token_cap INTEGER,
    last_used_at INTEGER,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE flow_keys (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    user_email TEXT NOT NULL,
    team_id TEXT,
    name TEXT NOT NULL,
    prefix TEXT NOT NULL,
    last4 TEXT NOT NULL,
    hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    revoked_at INTEGER,
    last_used_at INTEGER
  );
  CREATE INDEX flow_keys_user ON flow_keys(user_id);
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE budgets (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    period TEXT NOT NULL,
    limit_usd REAL,
    limit_tokens INTEGER,
    soft_pct INTEGER NOT NULL DEFAULT 80,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(scope, scope_id, period)
  );
  CREATE TABLE usage_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    request_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    team_id TEXT,
    flow_key_id TEXT,
    surface TEXT NOT NULL,
    alias TEXT,
    provider TEXT,
    credential_id TEXT,
    model TEXT,
    status INTEGER NOT NULL,
    outcome TEXT NOT NULL,
    stream INTEGER NOT NULL,
    input INTEGER NOT NULL DEFAULT 0,
    output INTEGER NOT NULL DEFAULT 0,
    cache_read INTEGER NOT NULL DEFAULT 0,
    cache_write INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL,
    latency_ms INTEGER NOT NULL,
    ttfb_ms INTEGER,
    attempts INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX usage_ts ON usage_events(ts);
  CREATE INDEX usage_user_ts ON usage_events(user_id, ts);
  CREATE INDEX usage_team_ts ON usage_events(team_id, ts);
  CREATE INDEX usage_cred_ts ON usage_events(credential_id, ts);
  CREATE TABLE audit_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    actor_id TEXT NOT NULL,
    actor_email TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT NOT NULL,
    detail TEXT NOT NULL,
    ip TEXT
  );
  CREATE INDEX audit_ts ON audit_events(ts);
  `,
  `
  ALTER TABLE usage_events ADD COLUMN route TEXT;
  ALTER TABLE usage_events ADD COLUMN route_reason TEXT;
  ALTER TABLE usage_events ADD COLUMN alt_cost_usd REAL;
  `,
];

type Row = Record<string, unknown>;

const credFromRow = (r: Row): CredentialRow => ({
  id: r.id as string,
  provider: r.provider as CredentialRow["provider"],
  label: r.label as string,
  sealed: r.sealed as string,
  last4: r.last4 as string,
  status: r.status as CredentialRow["status"],
  health: r.health as CredentialRow["health"],
  cooldownUntil: r.cooldown_until as number,
  spendCapUsd: (r.spend_cap_usd as number | null) ?? null,
  tokenCap: (r.token_cap as number | null) ?? null,
  lastUsedAt: (r.last_used_at as number | null) ?? null,
  createdBy: r.created_by as string,
  createdAt: r.created_at as number,
  updatedAt: r.updated_at as number,
});

const keyFromRow = (r: Row): FlowKeyRow => ({
  id: r.id as string,
  workspaceId: r.workspace_id as string,
  userId: r.user_id as string,
  userEmail: r.user_email as string,
  teamId: (r.team_id as string | null) ?? null,
  name: r.name as string,
  prefix: r.prefix as string,
  last4: r.last4 as string,
  hash: r.hash as string,
  createdAt: r.created_at as number,
  expiresAt: (r.expires_at as number | null) ?? null,
  revokedAt: (r.revoked_at as number | null) ?? null,
  lastUsedAt: (r.last_used_at as number | null) ?? null,
});

const budgetFromRow = (r: Row): BudgetRow => ({
  id: r.id as string,
  scope: r.scope as BudgetRow["scope"],
  scopeId: r.scope_id as string,
  period: r.period as BudgetRow["period"],
  limitUsd: (r.limit_usd as number | null) ?? null,
  limitTokens: (r.limit_tokens as number | null) ?? null,
  softPct: r.soft_pct as number,
  createdAt: r.created_at as number,
  updatedAt: r.updated_at as number,
});

const usageFromRow = (r: Row): UsageRow => ({
  id: r.id as number,
  ts: r.ts as number,
  requestId: r.request_id as string,
  workspaceId: r.workspace_id as string,
  userId: r.user_id as string,
  teamId: (r.team_id as string | null) ?? null,
  flowKeyId: (r.flow_key_id as string | null) ?? null,
  surface: r.surface as UsageRow["surface"],
  alias: (r.alias as string | null) ?? null,
  provider: (r.provider as UsageRow["provider"]) ?? null,
  credentialId: (r.credential_id as string | null) ?? null,
  model: (r.model as string | null) ?? null,
  status: r.status as number,
  outcome: r.outcome as string,
  stream: r.stream === 1,
  input: r.input as number,
  output: r.output as number,
  cacheRead: r.cache_read as number,
  cacheWrite: r.cache_write as number,
  costUsd: (r.cost_usd as number | null) ?? null,
  latencyMs: r.latency_ms as number,
  ttfbMs: (r.ttfb_ms as number | null) ?? null,
  attempts: r.attempts as number,
  route: (r.route as string | null) ?? null,
  routeReason: (r.route_reason as string | null) ?? null,
  altCostUsd: (r.alt_cost_usd as number | null) ?? null,
});

const COLUMN: Record<keyof CredentialPatch, string> = {
  label: "label",
  sealed: "sealed",
  last4: "last4",
  status: "status",
  health: "health",
  cooldownUntil: "cooldown_until",
  spendCapUsd: "spend_cap_usd",
  tokenCap: "token_cap",
  lastUsedAt: "last_used_at",
  createdBy: "created_by",
  updatedAt: "updated_at",
};
type CredentialPatch = Partial<Omit<CredentialRow, "id" | "provider" | "createdAt">>;

const GROUP_EXPR: Record<GroupBy, string> = {
  user: "user_id",
  team: "COALESCE(team_id, '(none)')",
  model: "COALESCE(model, '(unknown)')",
  provider: "COALESCE(provider, '(none)')",
  surface: "surface",
  day: "strftime('%Y-%m-%d', ts / 1000, 'unixepoch')",
};

function where(filter: UsageFilter): { sql: string; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  const add = (clause: string, value: unknown): void => {
    clauses.push(clause);
    params.push(value);
  };
  if (filter.since !== undefined) add("ts >= ?", filter.since);
  if (filter.until !== undefined) add("ts < ?", filter.until);
  if (filter.userId !== undefined) add("user_id = ?", filter.userId);
  if (filter.teamId !== undefined) add("team_id = ?", filter.teamId);
  if (filter.workspaceId !== undefined) add("workspace_id = ?", filter.workspaceId);
  if (filter.credentialId !== undefined) add("credential_id = ?", filter.credentialId);
  return { sql: clauses.length ? "WHERE " + clauses.join(" AND ") : "", params };
}

export class SqliteStore implements Store {
  private readonly db: Database.Database;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.pragma("busy_timeout = 5000");
    this.migrate();
  }

  private migrate(): void {
    const current = this.db.pragma("user_version", { simple: true }) as number;
    for (let v = current; v < MIGRATIONS.length; v++) {
      const sql = MIGRATIONS[v];
      if (sql === undefined) continue;
      this.db.transaction(() => {
        this.db.exec(sql);
        this.db.pragma(`user_version = ${v + 1}`);
      })();
    }
  }

  ping(): void {
    this.db.prepare("SELECT 1").get();
  }

  close(): void {
    this.db.close();
  }

  // --- credentials -------------------------------------------------------

  listCredentials(): CredentialRow[] {
    return this.db.prepare("SELECT * FROM credentials ORDER BY created_at").all().map((r) => credFromRow(r as Row));
  }

  getCredential(id: string): CredentialRow | undefined {
    const r = this.db.prepare("SELECT * FROM credentials WHERE id = ?").get(id);
    return r ? credFromRow(r as Row) : undefined;
  }

  insertCredential(c: CredentialRow): void {
    this.db
      .prepare(
        `INSERT INTO credentials (id, provider, label, sealed, last4, status, health, cooldown_until,
           spend_cap_usd, token_cap, last_used_at, created_by, created_at, updated_at)
         VALUES (@id, @provider, @label, @sealed, @last4, @status, @health, @cooldownUntil,
           @spendCapUsd, @tokenCap, @lastUsedAt, @createdBy, @createdAt, @updatedAt)`,
      )
      .run(c);
  }

  updateCredential(id: string, patch: CredentialPatch): void {
    const sets: string[] = [];
    const params: Record<string, unknown> = { id };
    for (const [key, value] of Object.entries(patch)) {
      const column = COLUMN[key as keyof CredentialPatch];
      if (column === undefined || value === undefined) continue;
      sets.push(`${column} = @${key}`);
      params[key] = value;
    }
    if (sets.length === 0) return;
    this.db.prepare(`UPDATE credentials SET ${sets.join(", ")} WHERE id = @id`).run(params);
  }

  deleteCredential(id: string): boolean {
    return this.db.prepare("DELETE FROM credentials WHERE id = ?").run(id).changes > 0;
  }

  // --- flow keys ---------------------------------------------------------

  insertKey(k: FlowKeyRow): void {
    this.db
      .prepare(
        `INSERT INTO flow_keys (id, workspace_id, user_id, user_email, team_id, name, prefix, last4, hash,
           created_at, expires_at, revoked_at, last_used_at)
         VALUES (@id, @workspaceId, @userId, @userEmail, @teamId, @name, @prefix, @last4, @hash,
           @createdAt, @expiresAt, @revokedAt, @lastUsedAt)`,
      )
      .run(k);
  }

  findKeyByHash(hash: string): FlowKeyRow | undefined {
    const r = this.db.prepare("SELECT * FROM flow_keys WHERE hash = ?").get(hash);
    return r ? keyFromRow(r as Row) : undefined;
  }

  getKey(id: string): FlowKeyRow | undefined {
    const r = this.db.prepare("SELECT * FROM flow_keys WHERE id = ?").get(id);
    return r ? keyFromRow(r as Row) : undefined;
  }

  listKeys(filter: { userId?: string; workspaceId?: string }): FlowKeyRow[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.userId !== undefined) {
      clauses.push("user_id = ?");
      params.push(filter.userId);
    }
    if (filter.workspaceId !== undefined) {
      clauses.push("workspace_id = ?");
      params.push(filter.workspaceId);
    }
    const sql = `SELECT * FROM flow_keys ${clauses.length ? "WHERE " + clauses.join(" AND ") : ""} ORDER BY created_at DESC`;
    return this.db.prepare(sql).all(...params).map((r) => keyFromRow(r as Row));
  }

  revokeKey(id: string, at: number): boolean {
    return this.db.prepare("UPDATE flow_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(at, id).changes > 0;
  }

  touchKey(id: string, at: number): void {
    this.db.prepare("UPDATE flow_keys SET last_used_at = ? WHERE id = ?").run(at, id);
  }

  // --- settings ----------------------------------------------------------

  getSetting<T>(key: string): T | undefined {
    const r = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
    return r ? (JSON.parse(r.value) as T) : undefined;
  }

  setSetting(key: string, value: unknown): void {
    this.db
      .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, JSON.stringify(value));
  }

  // --- budgets -----------------------------------------------------------

  listBudgets(): BudgetRow[] {
    return this.db.prepare("SELECT * FROM budgets ORDER BY scope, scope_id, period").all().map((r) => budgetFromRow(r as Row));
  }

  upsertBudget(b: BudgetRow): BudgetRow {
    this.db
      .prepare(
        `INSERT INTO budgets (id, scope, scope_id, period, limit_usd, limit_tokens, soft_pct, created_at, updated_at)
         VALUES (@id, @scope, @scopeId, @period, @limitUsd, @limitTokens, @softPct, @createdAt, @updatedAt)
         ON CONFLICT(scope, scope_id, period) DO UPDATE SET
           limit_usd = excluded.limit_usd, limit_tokens = excluded.limit_tokens,
           soft_pct = excluded.soft_pct, updated_at = excluded.updated_at`,
      )
      .run(b);
    const r = this.db
      .prepare("SELECT * FROM budgets WHERE scope = ? AND scope_id = ? AND period = ?")
      .get(b.scope, b.scopeId, b.period);
    return budgetFromRow(r as Row);
  }

  deleteBudget(id: string): boolean {
    return this.db.prepare("DELETE FROM budgets WHERE id = ?").run(id).changes > 0;
  }

  // --- usage -------------------------------------------------------------

  insertUsage(e: UsageEvent): void {
    this.db
      .prepare(
        `INSERT INTO usage_events (ts, request_id, workspace_id, user_id, team_id, flow_key_id, surface, alias,
           provider, credential_id, model, status, outcome, stream, input, output, cache_read, cache_write,
           cost_usd, latency_ms, ttfb_ms, attempts, route, route_reason, alt_cost_usd)
         VALUES (@ts, @requestId, @workspaceId, @userId, @teamId, @flowKeyId, @surface, @alias,
           @provider, @credentialId, @model, @status, @outcome, @stream, @input, @output, @cacheRead, @cacheWrite,
           @costUsd, @latencyMs, @ttfbMs, @attempts, @route, @routeReason, @altCostUsd)`,
      )
      .run({ route: null, routeReason: null, altCostUsd: null, ...e, stream: e.stream ? 1 : 0 });
  }

  sumUsage(filter: UsageFilter): UsageSum {
    const w = where(filter);
    const r = this.db
      .prepare(
        `SELECT COUNT(*) AS requests,
                COALESCE(SUM(input + output + cache_read + cache_write), 0) AS tokens,
                COALESCE(SUM(cost_usd), 0) AS cost,
                COALESCE(SUM(CASE WHEN cost_usd IS NULL AND outcome = 'ok' THEN 1 ELSE 0 END), 0) AS unpriced
         FROM usage_events ${w.sql}`,
      )
      .get(...w.params) as { requests: number; tokens: number; cost: number; unpriced: number };
    return { requests: r.requests, tokens: r.tokens, costUsd: r.cost, unpricedRequests: r.unpriced };
  }

  usageGroups(filter: UsageFilter, groupBy: GroupBy, limit: number): UsageGroup[] {
    const w = where(filter);
    const expr = GROUP_EXPR[groupBy];
    const rows = this.db
      .prepare(
        `SELECT ${expr} AS k, COUNT(*) AS requests,
                COALESCE(SUM(input), 0) AS input, COALESCE(SUM(output), 0) AS output,
                COALESCE(SUM(cache_read), 0) AS cache_read, COALESCE(SUM(cache_write), 0) AS cache_write,
                COALESCE(SUM(cost_usd), 0) AS cost,
                COALESCE(SUM(CASE WHEN cost_usd IS NULL AND outcome = 'ok' THEN 1 ELSE 0 END), 0) AS unpriced
         FROM usage_events ${w.sql}
         GROUP BY k ORDER BY ${groupBy === "day" ? "k DESC" : "cost DESC, requests DESC"} LIMIT ?`,
      )
      .all(...w.params, limit) as Array<Row>;
    return rows.map((r) => {
      const input = r.input as number;
      const output = r.output as number;
      const cacheRead = r.cache_read as number;
      const cacheWrite = r.cache_write as number;
      return {
        key: String(r.k),
        requests: r.requests as number,
        input,
        output,
        cacheRead,
        cacheWrite,
        tokens: input + output + cacheRead + cacheWrite,
        costUsd: r.cost as number,
        unpricedRequests: r.unpriced as number,
      };
    });
  }

  routingGroups(filter: UsageFilter): RoutingGroup[] {
    const w = where(filter);
    const both = "cost_usd IS NOT NULL AND alt_cost_usd IS NOT NULL";
    return this.db
      .prepare(
        `SELECT route, COALESCE(route_reason, '') AS reason, COUNT(*) AS requests, COALESCE(SUM(cost_usd), 0) AS costUsd,
                COALESCE(SUM(CASE WHEN ${both} THEN 1 ELSE 0 END), 0) AS compared,
                COALESCE(SUM(CASE WHEN ${both} THEN cost_usd END), 0) AS comparedCostUsd,
                COALESCE(SUM(CASE WHEN ${both} THEN alt_cost_usd END), 0) AS altCostUsd
         FROM usage_events ${w.sql ? `${w.sql} AND` : "WHERE"} route IS NOT NULL
         GROUP BY route, reason ORDER BY requests DESC`,
      )
      .all(...w.params) as RoutingGroup[];
  }

  listUsage(filter: UsageFilter, limit: number, beforeId?: number): UsageRow[] {
    const w = where(filter);
    const clause = beforeId !== undefined ? (w.sql ? `${w.sql} AND id < ?` : "WHERE id < ?") : w.sql;
    const params = beforeId !== undefined ? [...w.params, beforeId] : w.params;
    return this.db
      .prepare(`SELECT * FROM usage_events ${clause} ORDER BY id DESC LIMIT ?`)
      .all(...params, limit)
      .map((r) => usageFromRow(r as Row));
  }

  purgeUsageBefore(ts: number): number {
    return this.db.prepare("DELETE FROM usage_events WHERE ts < ?").run(ts).changes;
  }

  // --- audit -------------------------------------------------------------

  insertAudit(e: AuditEvent): void {
    this.db
      .prepare(
        `INSERT INTO audit_events (ts, actor_id, actor_email, action, target, detail, ip)
         VALUES (@ts, @actorId, @actorEmail, @action, @target, @detail, @ip)`,
      )
      .run({ ...e, detail: JSON.stringify(e.detail) });
  }

  listAudit(limit: number): AuditRow[] {
    return this.db
      .prepare("SELECT * FROM audit_events ORDER BY id DESC LIMIT ?")
      .all(limit)
      .map((r) => {
        const row = r as Row;
        return {
          id: row.id as number,
          ts: row.ts as number,
          actorId: row.actor_id as string,
          actorEmail: row.actor_email as string,
          action: row.action as string,
          target: row.target as string,
          detail: JSON.parse(row.detail as string) as Record<string, unknown>,
          ip: (row.ip as string | null) ?? null,
        };
      });
  }
}
