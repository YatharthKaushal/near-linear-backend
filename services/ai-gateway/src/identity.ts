import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Config } from "./config.ts";
import type { Logger } from "./log.ts";

export interface Principal {
  userId: string;
  email: string;
  name: string;
  workspaceId: string;
  workspaceSlug: string;
  role: string | undefined;
  /** Workspace-wide attributes only. A grant on one team or project is never in here. */
  permissions: string[];
  isAdmin: boolean;
  canUse: boolean;
  canAudit: boolean;
  via: "session" | "bootstrap";
}

/**
 * PMS could not be asked (busy, restarting, rate limited, or it answered something that is not a
 * PMS answer). This is not "signed out": callers answer 503 so the screens say "try again" instead
 * of throwing people back to the login page.
 */
export class IdentityUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IdentityUnavailableError";
  }
}

type FetchLike = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;

/** What PMS `GET /auth/me` returns inside its `{ ok, data }` envelope (backend: auth/controller.ts loadAuthPayload). */
interface MeResponse {
  data?: {
    user?: { id?: string; email?: string; name?: string; displayName?: string; role?: string };
    workspace?: { id?: string; slug?: string };
    /** Every attribute the user holds in ANY scope. Not used for decisions here. */
    permissions?: string[];
    /** Attributes held workspace-wide. The only list the gateway trusts. */
    workspacePermissions?: string[];
    membershipStatus?: string;
  };
}

type Lookup = { kind: "principal"; principal: Principal } | { kind: "denied" } | { kind: "unavailable"; reason: string };

interface CacheEntry {
  /** Fresh until. */
  exp: number;
  /** A good principal stays usable as a fallback until this time if PMS cannot be asked. */
  staleUntil: number;
  principal: Principal | null;
  /** Set while PMS is failing: do not ask again until `exp`. */
  unavailable?: string;
}

/** After a failed lookup, leave PMS alone for this long (it may be rate limiting this address). */
const UNAVAILABLE_BACKOFF_MS = 5_000;
/** A "not signed in" answer is cached briefly so a bad cookie cannot hammer PMS. */
const DENIED_TTL_MS = 5_000;

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/**
 * Works out who is calling the console. The PMS backend authenticates with an httpOnly session
 * cookie and has no token-introspection endpoint, so the gateway forwards the caller's cookie to
 * PMS `GET /auth/me`, the same call the web app makes, and trusts the answer for a few seconds. A
 * revoked session therefore stops working here within `identityCacheMs`.
 *
 * PMS rate limits `/auth/*` per address (200 requests / 15 min) and every lookup here comes from the
 * same address, so lookups are made sparingly: results are cached per cookie, simultaneous misses
 * share one call, and when PMS is failing the last good answer is reused for up to
 * `identityStaleMs` instead of locking everyone out.
 */
export class Identity {
  private cache = new Map<string, CacheEntry>();
  private inflight = new Map<string, Promise<Principal | null>>();

  constructor(
    private readonly cfg: Config,
    private readonly log: Logger,
    private readonly fetchImpl: FetchLike = (url, init) => fetch(url, init),
    private readonly now: () => number = Date.now,
  ) {}

  /** Resolves to the caller, `null` if they are not signed in, and throws IdentityUnavailableError if PMS could not be asked. */
  async fromRequest(req: IncomingMessage): Promise<Principal | null> {
    const bootstrap = req.headers["x-gateway-admin-token"];
    if (typeof bootstrap === "string" && this.cfg.adminBootstrapToken && safeEqual(bootstrap, this.cfg.adminBootstrapToken)) {
      return {
        userId: "bootstrap",
        email: "bootstrap@gateway.local",
        name: "Bootstrap admin",
        workspaceId: this.cfg.allowedWorkspaces[0] ?? "bootstrap",
        workspaceSlug: this.cfg.allowedWorkspaces[0] ?? "bootstrap",
        role: "admin",
        permissions: [],
        isAdmin: true,
        canUse: true,
        canAudit: true,
        via: "bootstrap",
      };
    }
    if (!this.cfg.pmsOrigin) return null;
    // PMS reads the session from the cookie only; an Authorization header would be ignored there.
    const cookie = typeof req.headers.cookie === "string" ? req.headers.cookie : "";
    if (!cookie) return null;

    const key = sha(cookie);
    const t = this.now();
    const hit = this.cache.get(key);
    if (hit && hit.exp > t) {
      if (hit.unavailable !== undefined) return this.fallback(hit, hit.unavailable, t);
      return hit.principal;
    }

    const running = this.inflight.get(key);
    if (running) return running;
    const promise = this.refresh(key, cookie, hit).finally(() => this.inflight.delete(key));
    this.inflight.set(key, promise);
    return promise;
  }

  private async refresh(key: string, cookie: string, previous: CacheEntry | undefined): Promise<Principal | null> {
    const result = await this.lookup(cookie);
    const t = this.now();
    if (this.cache.size > 2000) this.cache.clear();
    if (result.kind === "principal") {
      this.cache.set(key, {
        exp: t + this.cfg.identityCacheMs,
        staleUntil: t + this.cfg.identityCacheMs + this.cfg.identityStaleMs,
        principal: result.principal,
      });
      return result.principal;
    }
    if (result.kind === "denied") {
      this.cache.set(key, { exp: t + DENIED_TTL_MS, staleUntil: 0, principal: null });
      return null;
    }
    const entry: CacheEntry = {
      exp: t + UNAVAILABLE_BACKOFF_MS,
      staleUntil: previous?.staleUntil ?? 0,
      principal: previous?.principal ?? null,
      unavailable: result.reason,
    };
    this.cache.set(key, entry);
    return this.fallback(entry, result.reason, t);
  }

  private fallback(entry: CacheEntry, reason: string, t: number): Principal {
    if (entry.principal && entry.staleUntil > t) {
      this.log.warn("PMS unavailable; using the last known session answer", { reason });
      return entry.principal;
    }
    throw new IdentityUnavailableError(reason);
  }

  private async lookup(cookie: string): Promise<Lookup> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.cfg.pmsOrigin}/auth/me`, {
        headers: { accept: "application/json", cookie },
        signal: AbortSignal.timeout(5000),
      });
    } catch (error) {
      const reason = `could not reach PMS: ${error instanceof Error ? error.message : String(error)}`;
      this.log.warn("session lookup failed", { reason });
      return { kind: "unavailable", reason };
    }
    if (res.status === 401 || res.status === 403) return { kind: "denied" };
    if (res.status === 429 || res.status >= 500) {
      this.log.warn("session lookup refused by PMS", { status: res.status });
      return { kind: "unavailable", reason: `PMS answered ${res.status}` };
    }
    // Any other 4xx (a deleted user is a 404) means this session has no valid account.
    if (!res.ok) return { kind: "denied" };

    let body: MeResponse;
    try {
      body = (await res.json()) as MeResponse;
    } catch {
      this.log.error("PMS_ORIGIN did not answer /auth/me with JSON; check that it points at the PMS backend");
      return { kind: "unavailable", reason: "PMS answered something that is not JSON" };
    }
    const user = body.data?.user;
    const workspace = body.data?.workspace;
    if (!user?.id || !workspace?.id) {
      this.log.error("PMS /auth/me answer has no user or workspace; check that PMS_ORIGIN points at the PMS backend");
      return { kind: "unavailable", reason: "PMS answer was not recognised" };
    }
    if (body.data?.membershipStatus !== undefined && body.data.membershipStatus !== "active") return { kind: "denied" };
    if (
      !this.cfg.allowedWorkspaces.includes("*") &&
      !this.cfg.allowedWorkspaces.includes(workspace.id) &&
      !(workspace.slug !== undefined && this.cfg.allowedWorkspaces.includes(workspace.slug))
    ) {
      return { kind: "denied" };
    }

    // Workspace-wide attributes only. If PMS predates `workspacePermissions` this is empty, so the
    // gateway fails closed (nobody is admin) instead of treating a team-scoped grant as workspace-wide.
    const permissions = Array.isArray(body.data?.workspacePermissions)
      ? body.data.workspacePermissions.filter((p): p is string => typeof p === "string")
      : [];
    // `user.role` is display-only in PMS; the attribute is the authority. ADMIN_ROLES is off unless set.
    const role = user.role;
    const isAdmin = permissions.includes(this.cfg.adminAttribute) || (role !== undefined && this.cfg.adminRoles.includes(role));
    return {
      kind: "principal",
      principal: {
        userId: user.id,
        email: user.email ?? "",
        name: user.displayName ?? user.name ?? user.email ?? user.id,
        workspaceId: workspace.id,
        workspaceSlug: workspace.slug ?? workspace.id,
        role,
        permissions,
        isAdmin,
        canUse: isAdmin || !this.cfg.requireUseAttribute || permissions.includes(this.cfg.useAttribute),
        canAudit: isAdmin || permissions.includes(this.cfg.auditAttribute),
        via: "session",
      },
    };
  }
}
