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

/**
 * Everything the gateway persists goes through this interface. The shipped implementation is
 * SQLite (sqliteStore.ts). The PMS database is not known yet, so a Postgres implementation can
 * replace it without touching the relay, router, budgets or console.
 */
export interface Store {
  ping(): void;
  close(): void;

  listCredentials(): CredentialRow[];
  getCredential(id: string): CredentialRow | undefined;
  insertCredential(row: CredentialRow): void;
  updateCredential(id: string, patch: Partial<Omit<CredentialRow, "id" | "provider" | "createdAt">>): void;
  deleteCredential(id: string): boolean;

  insertKey(row: FlowKeyRow): void;
  findKeyByHash(hash: string): FlowKeyRow | undefined;
  getKey(id: string): FlowKeyRow | undefined;
  listKeys(filter: { userId?: string; workspaceId?: string }): FlowKeyRow[];
  revokeKey(id: string, at: number): boolean;
  touchKey(id: string, at: number): void;

  getSetting<T>(key: string): T | undefined;
  setSetting(key: string, value: unknown): void;

  listBudgets(): BudgetRow[];
  upsertBudget(row: BudgetRow): BudgetRow;
  deleteBudget(id: string): boolean;

  insertUsage(event: UsageEvent): void;
  sumUsage(filter: UsageFilter): UsageSum;
  usageGroups(filter: UsageFilter, groupBy: GroupBy, limit: number): UsageGroup[];
  routingGroups(filter: UsageFilter): RoutingGroup[];
  listUsage(filter: UsageFilter, limit: number, beforeId?: number): UsageRow[];
  purgeUsageBefore(ts: number): number;

  insertAudit(event: AuditEvent): void;
  listAudit(limit: number): AuditRow[];
}
