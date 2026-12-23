import type { ProviderId } from "./config.ts";
import type { FailureReason } from "./providers.ts";
import type { Store } from "./store.ts";
import type { CredentialRow } from "./types.ts";

export function monthStart(ts: number): number {
  const d = new Date(ts);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

export function dayStart(ts: number): number {
  const d = new Date(ts);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/**
 * Chooses which stored provider key serves a request and tracks key health.
 *
 * Eligible keys are active, not marked auth-failed, not cooling down after a 429 or 5xx, and under
 * their own monthly caps. Eligible keys are ordered by fewest in-flight requests, then least
 * recently used, which spreads load without a coordinator.
 */
export class Router {
  private readonly inflight = new Map<string, number>();
  private readonly spendMemo = new Map<string, { exp: number; usd: number; tokens: number }>();
  private listCache: { exp: number; rows: CredentialRow[] } | undefined;

  constructor(
    private readonly store: Store,
    private readonly now: () => number = Date.now,
  ) {}

  invalidate(): void {
    this.listCache = undefined;
    this.spendMemo.clear();
  }

  private all(): CredentialRow[] {
    const t = this.now();
    if (this.listCache && this.listCache.exp > t) return this.listCache.rows;
    const rows = this.store.listCredentials();
    this.listCache = { exp: t + 1000, rows };
    return rows;
  }

  private monthSpend(id: string, t: number): { usd: number; tokens: number } {
    const hit = this.spendMemo.get(id);
    if (hit && hit.exp > t) return hit;
    const sum = this.store.sumUsage({ credentialId: id, since: monthStart(t) });
    const entry = { exp: t + 5000, usd: sum.costUsd, tokens: sum.tokens };
    this.spendMemo.set(id, entry);
    return entry;
  }

  private overCap(c: CredentialRow, t: number): boolean {
    if (c.spendCapUsd === null && c.tokenCap === null) return false;
    const spent = this.monthSpend(c.id, t);
    return (c.spendCapUsd !== null && spent.usd >= c.spendCapUsd) || (c.tokenCap !== null && spent.tokens >= c.tokenCap);
  }

  /** Eligible keys for a provider, best first. */
  candidates(provider: ProviderId): CredentialRow[] {
    const t = this.now();
    return this.all()
      .filter(
        (c) =>
          c.provider === provider && c.status === "active" && c.health === "ok" && c.cooldownUntil <= t && !this.overCap(c, t),
      )
      .sort((a, b) => (this.inflight.get(a.id) ?? 0) - (this.inflight.get(b.id) ?? 0) || (a.lastUsedAt ?? 0) - (b.lastUsedAt ?? 0));
  }

  /**
   * The key that will recover soonest, for when every healthy key is cooling down. Using it anyway
   * lets the provider's own answer reach the caller (a real 429 with its retry-after) instead of the
   * gateway refusing everyone because of one person's burst. Keys over their own spend cap, disabled
   * keys and keys the provider rejected are never used.
   */
  coolingFallback(provider: ProviderId): CredentialRow[] {
    const t = this.now();
    const cooling = this.all()
      .filter((c) => c.provider === provider && c.status === "active" && c.health === "ok" && c.cooldownUntil > t && !this.overCap(c, t))
      .sort((a, b) => a.cooldownUntil - b.cooldownUntil);
    return cooling.slice(0, 1);
  }

  /** Whether any active key exists for the provider, even one that is cooling down. */
  hasCredential(provider: ProviderId): boolean {
    return this.all().some((c) => c.provider === provider && c.status === "active" && c.health === "ok");
  }

  begin(id: string): void {
    this.inflight.set(id, (this.inflight.get(id) ?? 0) + 1);
  }

  end(id: string): void {
    const left = (this.inflight.get(id) ?? 1) - 1;
    if (left <= 0) this.inflight.delete(id);
    else this.inflight.set(id, left);
  }

  succeeded(id: string): void {
    const t = this.now();
    this.store.updateCredential(id, { lastUsedAt: t });
    this.invalidate();
  }

  /** Record a failed attempt: cool the key down, or take it out of rotation if the provider rejected it. */
  failed(id: string, reason: FailureReason, retryAfterSec?: number): void {
    const t = this.now();
    // A 403 is often about the request (a model the key may not use), not the key, so it moves on to
    // the next key without penalising this one for everyone else.
    if (reason === "forbidden") return;
    if (reason === "auth") {
      this.store.updateCredential(id, { health: "auth_failed", updatedAt: t });
    } else {
      const seconds =
        reason === "rate_limited" ? Math.min(Math.max(retryAfterSec ?? 30, 1), 3600) : 10;
      this.store.updateCredential(id, { cooldownUntil: t + seconds * 1000 });
    }
    this.invalidate();
  }
}
