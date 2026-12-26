import type { Dispatcher } from "undici";
import type { AutoRouter } from "./autoroute.ts";
import type { Budgets } from "./budget.ts";
import type { Config } from "./config.ts";
import type { Identity } from "./identity.ts";
import type { ConcurrencyLimiter, RateLimiter } from "./limits.ts";
import type { Logger } from "./log.ts";
import type { Router } from "./router.ts";
import type { Settings } from "./settings.ts";
import type { Store } from "./store.ts";
import type { Vault } from "./vault.ts";

/** Everything a request handler needs. Built once in server.ts; tests build their own. */
export interface Deps {
  cfg: Config;
  log: Logger;
  store: Store;
  vault: Vault;
  settings: Settings;
  router: Router;
  /** Decides, prompt by prompt, whether an OpenAI model may answer a Claude Code request. */
  autoRouter: AutoRouter;
  budgets: Budgets;
  rate: RateLimiter;
  concurrency: ConcurrencyLimiter;
  identity: Identity;
  /** The only way out to provider hosts. Routes through the egress proxy when one is configured. */
  dispatcher: Dispatcher;
  now: () => number;
}
