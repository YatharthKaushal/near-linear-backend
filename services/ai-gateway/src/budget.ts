import { dayStart, monthStart } from "./router.ts";
import type { Store } from "./store.ts";
import type { BudgetRow } from "./types.ts";

export interface BudgetSubject {
  userId: string;
  teamId: string | null;
  workspaceId: string;
}

export interface BudgetVerdict {
  /** False once any applicable budget has been used up. */
  ok: boolean;
  /** True once any applicable budget passed its soft threshold (default 80%). */
  degrade: boolean;
  reason?: string;
}

/**
 * Budgets are checked before a request and settled after it, so concurrent requests can overshoot
 * a limit slightly. They are a spending guard, not an accounting ledger. Periods are UTC days and
 * calendar months.
 */
export class Budgets {
  private memo = new Map<string, { exp: number; usd: number; tokens: number }>();

  constructor(
    private readonly store: Store,
    private readonly now: () => number = Date.now,
  ) {}

  invalidate(): void {
    this.memo.clear();
  }

  private used(b: BudgetRow, t: number): { usd: number; tokens: number } {
    const key = `${b.scope}:${b.scopeId}:${b.period}`;
    const hit = this.memo.get(key);
    if (hit && hit.exp > t) return hit;
    const since = b.period === "day" ? dayStart(t) : monthStart(t);
    const filter =
      b.scope === "user" ? { userId: b.scopeId, since } : b.scope === "team" ? { teamId: b.scopeId, since } : { workspaceId: b.scopeId, since };
    const sum = this.store.sumUsage(filter);
    const entry = { exp: t + 3000, usd: sum.costUsd, tokens: sum.tokens };
    this.memo.set(key, entry);
    return entry;
  }

  check(subject: BudgetSubject): BudgetVerdict {
    const t = this.now();
    let degrade = false;
    for (const b of this.store.listBudgets()) {
      const applies =
        (b.scope === "user" && b.scopeId === subject.userId) ||
        (b.scope === "team" && subject.teamId !== null && b.scopeId === subject.teamId) ||
        (b.scope === "workspace" && (b.scopeId === subject.workspaceId || b.scopeId === "*"));
      if (!applies) continue;
      const used = this.used(b.scope === "workspace" && b.scopeId === "*" ? { ...b, scopeId: subject.workspaceId } : b, t);
      const label = `${b.scope === "user" ? "your" : b.scope === "team" ? "your team's" : "the workspace"} ${b.period === "day" ? "daily" : "monthly"} AI budget`;
      if (b.limitUsd !== null && used.usd >= b.limitUsd) return { ok: false, degrade: true, reason: `${label} is used up` };
      if (b.limitTokens !== null && used.tokens >= b.limitTokens) return { ok: false, degrade: true, reason: `${label} is used up` };
      const soft = b.softPct / 100;
      if ((b.limitUsd !== null && used.usd >= b.limitUsd * soft) || (b.limitTokens !== null && used.tokens >= b.limitTokens * soft)) {
        degrade = true;
      }
    }
    return { ok: true, degrade };
  }

  /** Every budget that applies to this person, with how much of it has been used. For the "my usage" view. */
  status(subject: BudgetSubject): BudgetStatus[] {
    const t = this.now();
    const out: BudgetStatus[] = [];
    for (const b of this.store.listBudgets()) {
      const applies =
        (b.scope === "user" && b.scopeId === subject.userId) ||
        (b.scope === "team" && subject.teamId !== null && b.scopeId === subject.teamId) ||
        (b.scope === "workspace" && (b.scopeId === subject.workspaceId || b.scopeId === "*"));
      if (!applies) continue;
      const used = this.used(b.scope === "workspace" && b.scopeId === "*" ? { ...b, scopeId: subject.workspaceId } : b, t);
      out.push({
        scope: b.scope,
        period: b.period,
        limitUsd: b.limitUsd,
        limitTokens: b.limitTokens,
        softPct: b.softPct,
        usedUsd: used.usd,
        usedTokens: used.tokens,
      });
    }
    return out;
  }
}

export interface BudgetStatus {
  scope: BudgetRow["scope"];
  period: BudgetRow["period"];
  limitUsd: number | null;
  limitTokens: number | null;
  softPct: number;
  usedUsd: number;
  usedTokens: number;
}
