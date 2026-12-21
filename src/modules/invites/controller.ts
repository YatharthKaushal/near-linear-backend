import type { NextFunction, Request, Response } from "express";
import { getEffectiveAttributes } from "../../core/authz";
import { ok } from "../../core/response";
import { toWireShape } from "../../core/sync-engine/schemaHelpers";
import { setAccessTokenCookie, setRefreshTokenCookie } from "../auth/cookies";
import { UserModel } from "../users";
import { WorkspaceModel } from "../workspaces/model";
import { NotFoundError } from "../../core/errors";
import { InviteModel } from "./model";
import { mintInviteLink } from "./link";
import { acceptInvite } from "./service";
import { acceptInviteBodySchema, acceptInviteParamsSchema, inviteLinkParamsSchema } from "./validators";

/**
 * Public — not behind `requireAuth` (docs/IMPLEMENTATION_PLAN.md Phase 11, task 2: "the invitee
 * isn't a member yet"). Response shape mirrors `POST /auth/signup`'s (`{user, workspace,
 * expiresAt}`) so the frontend's existing post-auth handling works unchanged.
 */
export async function postAcceptInvite(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { token } = acceptInviteParamsSchema.parse(req.params);
    const input = acceptInviteBodySchema.parse(req.body);
    const outcome = await acceptInvite(token, input, {
      userAgent: req.get("user-agent"),
      ip: req.ip,
    });

    setAccessTokenCookie(res, outcome.issued.accessToken);
    setRefreshTokenCookie(res, outcome.issued.refreshToken, outcome.issued.expiresAt);

    // Membership is always "active" at this point — acceptInvite() just set it so — and accepting
    // an invite always grants at least that invite's role, so this never needs the pending branch
    // `loadAuthPayload` (auth/controller.ts) handles; a small duplication of that shape is simpler
    // than importing across module controllers for it.
    const [userDoc, workspaceDoc, effective] = await Promise.all([
      UserModel.findOne({ id: outcome.userId, workspaceId: outcome.workspaceId }).lean(),
      WorkspaceModel.findOne({ id: outcome.workspaceId }).lean(),
      getEffectiveAttributes(outcome.userId, outcome.workspaceId),
    ]);

    ok(
      res,
      {
        user: toWireShape(userDoc as Record<string, unknown>),
        workspace: toWireShape(workspaceDoc as Record<string, unknown>),
        permissions: [...new Set(effective.map((a) => a.key))],
        membershipStatus: "active",
        expiresAt: outcome.issued.expiresAt.toISOString(),
      },
      200,
    );
  } catch (err) {
    next(err);
  }
}

/**
 * Admin-only (`admin:invites:manage`, same attribute the sync engine requires to create/revoke an
 * Invite). Returns a shareable accept link for a pending invite - the workaround for there being no
 * mail provider: the admin copies it and sends it however they like. Mints a new token per call
 * because only token hashes are stored (see link.ts).
 */
export async function postInviteLink(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { id } = inviteLinkParamsSchema.parse(req.params);
    const workspaceId = req.actor!.workspaceId;
    const invite = await InviteModel.findOne({ workspaceId, id, status: "pending" }).lean();
    if (!invite) {
      throw new NotFoundError("That invite does not exist or is no longer pending.");
    }
    ok(res, { url: await mintInviteLink(workspaceId, id) }, 200);
  } catch (err) {
    next(err);
  }
}
