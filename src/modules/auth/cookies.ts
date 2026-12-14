import type { Request, Response } from "express";
import { cookieSecure } from "../../config/env";

export const ACCESS_TOKEN_COOKIE = "access_token";
export const REFRESH_TOKEN_COOKIE = "refresh_token";

const ACCESS_TOKEN_MAX_AGE_MS = 15 * 60 * 1000;

/**
 * `secure: cookieSecure` (= production unless COOKIE_SECURE overrides) rather than always-true — browsers silently refuse a `Secure` cookie
 * over plain http, which is how local dev runs. `sameSite: "lax"` is CSRF mitigation for this
 * same-origin deployment (docs/IMPLEMENTATION_PLAN.md §1): a cross-site `fetch`/XHR POST never
 * carries a Lax cookie, only a top-level GET navigation does, so the mutation endpoints stay safe
 * without a separate CSRF token — see Phase 14 for the test that actually verifies this.
 *
 * `COOKIE_DOMAIN` is intentionally not applied here: a same-origin deployment needs no explicit
 * `domain` (it defaults to the request's own host), and setting one prematurely only risks
 * breaking that default. Revisit if this backend is ever split across subdomains.
 */
export function setAccessTokenCookie(res: Response, token: string): void {
  res.cookie(ACCESS_TOKEN_COOKIE, token, {
    httpOnly: true,
    secure: cookieSecure,
    sameSite: "lax",
    path: "/",
    maxAge: ACCESS_TOKEN_MAX_AGE_MS,
  });
}

/** Path-scoped to /auth so this cookie is never sent to /api/sync/* or anywhere else. */
export function setRefreshTokenCookie(res: Response, token: string, expiresAt: Date): void {
  res.cookie(REFRESH_TOKEN_COOKIE, token, {
    httpOnly: true,
    secure: cookieSecure,
    sameSite: "lax",
    path: "/auth",
    expires: expiresAt,
  });
}

export function clearAuthCookies(res: Response): void {
  res.clearCookie(ACCESS_TOKEN_COOKIE, { path: "/" });
  res.clearCookie(REFRESH_TOKEN_COOKIE, { path: "/auth" });
}

export function getAccessTokenCookie(req: Request): string | undefined {
  return req.cookies?.[ACCESS_TOKEN_COOKIE];
}

export function getRefreshTokenCookie(req: Request): string | undefined {
  return req.cookies?.[REFRESH_TOKEN_COOKIE];
}
