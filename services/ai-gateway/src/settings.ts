import type { Store } from "./store.ts";
import {
  autoRouteSchema,
  defaultPolicy,
  killSwitchSchema,
  policySchema,
  pricesSchema,
  teamsSchema,
  type AutoRoute,
  type KillSwitch,
  type Policy,
  type Prices,
} from "./types.ts";

/**
 * Policy, prices and the kill switch live in the settings table as JSON. Reads are cached for a
 * second so the hot path does not hit the database on every request; every write invalidates.
 */
export class Settings {
  private cache = new Map<string, { exp: number; value: unknown }>();

  constructor(
    private readonly store: Store,
    private readonly now: () => number = Date.now,
    private readonly ttlMs = 1000,
  ) {}

  private read<T>(key: string, parse: (raw: unknown) => T): T {
    const t = this.now();
    const hit = this.cache.get(key);
    if (hit && hit.exp > t) return hit.value as T;
    const value = parse(this.store.getSetting<unknown>(key));
    this.cache.set(key, { exp: t + this.ttlMs, value });
    return value;
  }

  private write(key: string, value: unknown): void {
    this.store.setSetting(key, value);
    this.cache.delete(key);
  }

  policy(): Policy {
    return this.read("policy", (raw) => (raw === undefined ? defaultPolicy() : policySchema.parse(raw)));
  }

  setPolicy(value: Policy): void {
    this.write("policy", value);
  }

  prices(): Prices {
    return this.read("prices", (raw) => (raw === undefined ? {} : pricesSchema.parse(raw)));
  }

  setPrices(value: Prices): void {
    this.write("prices", value);
  }

  /** Admin-maintained map of user id -> team id. Team budgets and team model overrides use it. */
  teams(): Record<string, string> {
    return this.read("teams", (raw) => teamsSchema.parse(raw ?? {}));
  }

  teamOf(userId: string): string | null {
    return this.teams()[userId] ?? null;
  }

  setTeams(value: Record<string, string>): void {
    this.write("teams", value);
  }

  autoRoute(): AutoRoute {
    return this.read("autoroute", (raw) => autoRouteSchema.parse(raw ?? {}));
  }

  setAutoRoute(value: AutoRoute): void {
    this.write("autoroute", value);
  }

  killSwitch(): KillSwitch {
    return this.read("killswitch", (raw) => killSwitchSchema.parse(raw ?? {}));
  }

  setKillSwitch(value: KillSwitch): void {
    this.write("killswitch", value);
  }
}
