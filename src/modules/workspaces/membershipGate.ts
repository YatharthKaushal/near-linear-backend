import type { NextFunction, Request, Response } from "express";
import { ForbiddenError } from "../../core/errors";
import { WorkspaceMembershipModel } from "./membershipModel";

/**
 * docs/IMPLEMENTATION_PLAN.md Phase 11, task 3 — blocks the actual app data (sync bootstrap/
 * mutation/events) for a `pending`/`rejected`/`removed` membership. A MISSING membership row is
 * treated as active, not blocked: every user created before this phase (every seed fixture, every
 * disposable test user across Phases 0-10, and any signup where `signupApprovalRequired` was never
 * turned on) has no `WorkspaceMembership` row at all, and none of that is meant to suddenly lose
 * access. Only a row that explicitly says "not active" blocks anything.
 */
/** Why this person may not use the workspace's data right now, or `undefined` when they may. */
export async function membershipRefusal(userId: string, workspaceId: string): Promise<string | undefined> {
  const membership = await WorkspaceMembershipModel.findOne({ userId, workspaceId }).lean<{ status: string } | null>();
  if (!membership || membership.status === "active") return undefined;
  return membership.status === "pending"
    ? "Your membership in this workspace is awaiting admin approval."
    : "You no longer have access to this workspace.";
}

export async function requireActiveMembership(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    const actor = req.actor!; // requireAuth guarantees this
    const refusal = await membershipRefusal(actor.userId, actor.workspaceId);
    if (refusal !== undefined) throw new ForbiddenError(refusal);
    next();
  } catch (err) {
    next(err);
  }
}
