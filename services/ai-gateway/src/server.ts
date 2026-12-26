import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { AutoRouter } from "./autoroute.ts";
import { Budgets } from "./budget.ts";
import { PROVIDER_IDS, type Config } from "./config.ts";
import { handleConsole } from "./console.ts";
import type { Deps } from "./context.ts";
import { createDispatcher } from "./egress.ts";
import { sendJson } from "./httpUtil.ts";
import { Identity } from "./identity.ts";
import { ConcurrencyLimiter, RateLimiter } from "./limits.ts";
import { createLogger } from "./log.ts";
import { routeFromPath } from "./providers.ts";
import { relay } from "./relay.ts";
import { Router } from "./router.ts";
import { Settings } from "./settings.ts";
import { SqliteStore } from "./sqliteStore.ts";
import { credentialAad, Vault } from "./vault.ts";

export interface Gateway {
  server: Server;
  deps: Deps;
  /** Start listening. Resolves to the bound port (useful with PORT=0 in tests). */
  listen(): Promise<number>;
  close(): Promise<void>;
}

/** Re-wrap stored provider keys under the current master key, after a master key rotation. */
export function rewrapSecrets(deps: Pick<Deps, "store" | "vault" | "log">): number {
  let count = 0;
  for (const c of deps.store.listCredentials()) {
    if (!deps.vault.needsRewrap(c.sealed)) continue;
    try {
      const sealed = deps.vault.rewrap(c.sealed, credentialAad(c.id, c.provider));
      deps.store.updateCredential(c.id, { sealed });
      count++;
    } catch (error) {
      deps.log.error("could not re-wrap a stored provider key", { credentialId: c.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return count;
}

export function createGateway(cfg: Config, overrides: Partial<Deps> = {}): Gateway {
  const log = overrides.log ?? createLogger(cfg.logLevel);
  const now = overrides.now ?? Date.now;
  const store = overrides.store ?? new SqliteStore(cfg.databasePath);
  const vault = overrides.vault ?? new Vault(cfg.masterKey, cfg.previousMasterKey ? [cfg.previousMasterKey] : []);
  const deps: Deps = {
    cfg,
    log,
    store,
    vault,
    settings: overrides.settings ?? new Settings(store, now),
    router: overrides.router ?? new Router(store, now),
    autoRouter: overrides.autoRouter ?? new AutoRouter(),
    budgets: overrides.budgets ?? new Budgets(store, now),
    rate: overrides.rate ?? new RateLimiter(cfg.rateLimitRpm, now),
    concurrency: overrides.concurrency ?? new ConcurrencyLimiter(cfg.maxConcurrentPerKey),
    identity: overrides.identity ?? new Identity(cfg, log, undefined, now),
    dispatcher: overrides.dispatcher ?? createDispatcher(cfg),
    now,
  };

  const rewrapped = rewrapSecrets(deps);
  if (rewrapped > 0) {
    deps.router.invalidate();
    log.info("re-wrapped stored provider keys under the current master key", { count: rewrapped });
  }

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://gateway.local");
    const pathname = url.pathname;

    if (pathname === "/healthz") {
      req.resume();
      sendJson(res, 200, { ok: true });
      return;
    }
    if (pathname === "/readyz") {
      req.resume();
      try {
        deps.store.ping();
        sendJson(res, 200, {
          ok: true,
          providers: Object.fromEntries(PROVIDER_IDS.map((id) => [id, deps.router.hasCredential(id)])),
        });
      } catch {
        sendJson(res, 503, { ok: false });
      }
      return;
    }
    if (pathname === "/console" || pathname.startsWith("/console/")) {
      await handleConsole(deps, req, res, pathname.slice("/console".length));
      return;
    }
    const route = routeFromPath(pathname, req.headers);
    if (route) {
      await relay(deps, req, res, route);
      return;
    }
    req.resume();
    sendJson(res, 404, { error: { code: "not_found", message: "Unknown path" } });
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      log.error("unhandled request error", { error: error instanceof Error ? error.message : String(error) });
      if (!res.headersSent) sendJson(res, 500, { error: { code: "internal", message: "The gateway hit an internal error" } });
      else res.destroy();
    });
  });
  // Responses are long-lived streams. Only the time to receive a request is bounded.
  server.requestTimeout = 10 * 60_000;
  server.headersTimeout = 30_000;
  server.keepAliveTimeout = 65_000;
  server.on("connection", (socket) => socket.setNoDelay(true));

  let purgeTimer: NodeJS.Timeout | undefined;
  const purge = (): void => {
    try {
      const removed = store.purgeUsageBefore(now() - cfg.usageRetentionDays * 86_400_000);
      if (removed > 0) log.info("purged old usage events", { removed });
    } catch (error) {
      log.error("usage purge failed", { error: error instanceof Error ? error.message : String(error) });
    }
  };

  return {
    server,
    deps,
    listen: () =>
      new Promise<number>((resolve, reject) => {
        server.once("error", reject);
        server.listen(cfg.port, cfg.host, () => {
          server.off("error", reject);
          purge();
          purgeTimer = setInterval(purge, 24 * 3_600_000);
          purgeTimer.unref();
          resolve((server.address() as AddressInfo).port);
        });
      }),
    close: async () => {
      if (purgeTimer) clearInterval(purgeTimer);
      await new Promise<void>((resolve) => {
        const force = setTimeout(() => {
          server.closeAllConnections();
        }, 15_000);
        force.unref();
        server.close(() => {
          clearTimeout(force);
          resolve();
        });
        server.closeIdleConnections();
      });
      await deps.dispatcher.close().catch(() => undefined);
      if (!overrides.store) store.close();
    },
  };
}
