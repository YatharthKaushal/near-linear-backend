import type { NextFunction, Request, Response } from "express";
import { getEffectiveAttributes } from "../../core/authz";
import { NotFoundError, UnauthorizedError } from "../../core/errors";
import { ok } from "../../core/response";
import { toWireShape } from "../../core/sync-engine/schemaHelpers";
import { UserModel } from "../users";
// Direct file import, not `../workspaces` (its index.ts pulls in service.ts, which imports back
// from this module — a real circular require that left some exports undefined at load time).
// `model.ts` itself has no dependency on the rest of the workspaces module, so this is safe.
import { WorkspaceMembershipModel } from "../workspaces/membershipModel";
import { WorkspaceModel } from "../workspaces/model";
import {
  clearAuthCookies,
  getAccessTokenCookie,
  getRefreshTokenCookie,
  setAccessTokenCookie,
  setRefreshTokenCookie,
} from "./cookies";
import { SessionModel } from "./model";
import {
  findSessionByRefreshToken,
  listActiveSessions,
  revokeAllSessions,
  revokeSession,
  rotateRefreshToken,
} from "./service";
import { AccessTokenError, verifyAccessToken } from "./tokens";
import { login, signup } from "./emailPasswordAuth";
import type { AuthOutcome } from "./emailPasswordAuth";
import {
  loginSchema,
  logoutAllQuerySchema,
  sessionIdParamSchema,
  signupSchema,
} from "./validators";

function requestContext(req: Request) {
  return { userAgent: req.get("user-agent"), ip: req.ip };
}

/**
 * Shared by signup/login/me: user + workspace + effective permissions + membership status — one
 * canonical shape (Phase 11, task 3 added the last two) so the frontend's AuthContext never has to
 * special-case which endpoint it came from, or make an extra round trip after signup/login just to
 * learn what a user can do.
 */
async function loadAuthPayload(userId: string, workspaceId: string) {
  const [userDoc, workspaceDoc, effective, membership] = await Promise.all([
    UserModel.findOne({ id: userId, workspaceId }).lean(),
    WorkspaceModel.findOne({ id: workspaceId }).lean(),
    getEffectiveAttributes(userId, workspaceId),
    WorkspaceMembershipModel.findOne({ userId, workspaceId }).lean<{ status: string } | null>(),
  ]);
  if (!userDoc) throw new NotFoundError("User not found");
  if (!workspaceDoc) throw new NotFoundError("Workspace not found");
  // Workspace-wide keys only, deduped — a scoped grant's key still appears here so the frontend
  // can show/hide UI affordances; the actual scope check happens server-side via can() wherever
  // the action is performed (Phase 6's mutation path, Phase 11's admin routes).
  const permissions = [...new Set(effective.map((a) => a.key))];
  // Phase 19: workspace-wide keys vs. keys held on one project, so the client can gate UI per project.
  const workspacePermissions = [
    ...new Set(effective.filter((a) => a.scopeProjectId === undefined && a.scopeTeamId === undefined).map((a) => a.key)),
  ];
  const projectPermissions: Record<string, string[]> = {};
  for (const a of effective) {
    if (a.scopeProjectId === undefined) continue;
    (projectPermissions[a.scopeProjectId] ??= []).push(a.key);
  }
  for (const id of Object.keys(projectPermissions)) projectPermissions[id] = [...new Set(projectPermissions[id])];
  // Missing row = "active" — see modules/workspaces/membershipGate.ts's comment (Phase 11, task 3).
  const membershipStatus = membership?.status ?? "active";
  return {
    user: toWireShape(userDoc),
    workspace: toWireShape(workspaceDoc),
    permissions,
    workspacePermissions,
    projectPermissions,
    membershipStatus,
  };
}

/** Shared by signup/login: set cookies, respond with §6.3's payload shape (minus `token`). */
async function respondWithSession(res: Response, outcome: AuthOutcome, status: number): Promise<void> {
  setAccessTokenCookie(res, outcome.issued.accessToken);
  setRefreshTokenCookie(res, outcome.issued.refreshToken, outcome.issued.expiresAt);
  const payload = await loadAuthPayload(outcome.userId, outcome.workspaceId);
  ok(res, { ...payload, expiresAt: outcome.issued.expiresAt.toISOString() }, status);
}

export async function postSignup(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const input = signupSchema.parse(req.body);
    const outcome = await signup(input, requestContext(req));
    await respondWithSession(res, outcome, 201);
  } catch (err) {
    next(err);
  }
}

export async function postLogin(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const input = loginSchema.parse(req.body);
    const outcome = await login(input, requestContext(req));
    await respondWithSession(res, outcome, 200);
  } catch (err) {
    next(err);
  }
}

const NOT_IMPLEMENTED = {
  error: "not_implemented",
  message: "Not available in this build. See docs/IMPLEMENTATION_PLAN.md Phase 3b — email + password is the supported v1 login method.",
};

export function postPasskeyChallenge(_req: Request, res: Response): void {
  res.status(501).json(NOT_IMPLEMENTED);
}

export function postPasskeyVerify(_req: Request, res: Response): void {
  res.status(501).json(NOT_IMPLEMENTED);
}

export function getSaml(_req: Request, res: Response): void {
  res.status(501).json(NOT_IMPLEMENTED);
}

export async function postRefresh(req: Request, res: Response, next: NextFunction): Promise<void> {
  const token = getRefreshTokenCookie(req);
  if (!token) {
    next(new UnauthorizedError("No refresh token", "refresh_token_missing"));
    return;
  }

  try {
    const issued = await rotateRefreshToken(token, requestContext(req));
    setAccessTokenCookie(res, issued.accessToken);
    setRefreshTokenCookie(res, issued.refreshToken, issued.expiresAt);
    ok(res, { expiresAt: issued.expiresAt.toISOString() });
  } catch (err) {
    // A dead refresh token (invalid, expired, or reused-and-now-revoked) is never good to keep
    // resending — clear it so the client's next request doesn't repeat the same failure.
    clearAuthCookies(res);
    next(err);
  }
}

/**
 * Deliberately not behind `requireAuth`: logging out must work even with an already-expired
 * access token (that's an entirely normal reason to be logging out), so identification here is
 * best-effort — try the access token first, fall back to the refresh token, and if neither
 * resolves to a live session just clear cookies and succeed anyway. Logout is idempotent; it is
 * never an error to log out twice.
 */
export async function postLogout(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const accessToken = getAccessTokenCookie(req);
    let sessionId: string | undefined;

    if (accessToken) {
      try {
        sessionId = (await verifyAccessToken(accessToken)).sid;
      } catch (err) {
        if (!(err instanceof AccessTokenError)) throw err;
        // Expired/invalid access token — fall through to the refresh-token lookup below.
      }
    }

    if (!sessionId) {
      const refreshToken = getRefreshTokenCookie(req);
      if (refreshToken) {
        const session = await findSessionByRefreshToken(refreshToken);
        sessionId = session?._id.toString();
      }
    }

    if (sessionId) {
      await revokeSession(sessionId, "user logout");
    }

    clearAuthCookies(res);
    ok(res, { loggedOut: true });
  } catch (err) {
    next(err);
  }
}

export async function postLogoutAll(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const actor = req.actor!; // requireAuth guarantees this
    const { exceptCurrent } = logoutAllQuerySchema.parse(req.query);

    await revokeAllSessions(
      actor.userId,
      "user logout all devices",
      exceptCurrent ? actor.sessionId : undefined,
    );

    if (!exceptCurrent) clearAuthCookies(res);
    ok(res, { loggedOut: true, exceptCurrent: Boolean(exceptCurrent) });
  } catch (err) {
    next(err);
  }
}

export async function getSessions(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const actor = req.actor!;
    ok(res, await listActiveSessions(actor.userId, actor.sessionId));
  } catch (err) {
    next(err);
  }
}

export async function deleteSession(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const actor = req.actor!;
    const { id } = sessionIdParamSchema.parse(req.params);

    const session = await SessionModel.findById(id);
    // 404, not 403 — don't confirm to a caller whether a session id belonging to someone else
    // exists at all.
    if (!session || session.userId !== actor.userId) {
      throw new NotFoundError("Session not found");
    }

    await revokeSession(id, "revoked from another session");
    if (id === actor.sessionId) clearAuthCookies(res);
    ok(res, { revoked: true });
  } catch (err) {
    next(err);
  }
}

export async function getMe(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const actor = req.actor!;
    ok(res, await loadAuthPayload(actor.userId, actor.workspaceId));
  } catch (err) {
    next(err);
  }
}
