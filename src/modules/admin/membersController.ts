import type { NextFunction, Request, Response } from "express";
import { assignSystemRole } from "../../core/authz";
import { BadRequestError, ForbiddenError, NotFoundError } from "../../core/errors";
import { ok } from "../../core/response";
import { revokeAllSessions } from "../auth/service";
import { UserModel } from "../users";
import { WorkspaceMembershipModel } from "../workspaces/membershipModel";
import { memberRoleBodySchema, pendingMembersQuerySchema, userIdParamSchema } from "./validators";
import { recordAction } from "../../core/sync-engine/recordAction";

/** GET /admin/members?status=pending (docs/IMPLEMENTATION_PLAN.md Phase 11, task 3). */
export async function getMembers(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const actor = req.actor!;
    const { status } = pendingMembersQuerySchema.parse(req.query);

    const memberships = await WorkspaceMembershipModel.find({
      workspaceId: actor.workspaceId,
      ...(status ? { status } : {}),
    })
      .sort({ joinedAt: -1 })
      .lean();

    const users = await UserModel.find({
      workspaceId: actor.workspaceId,
      id: { $in: memberships.map((m) => m.userId) },
    }).lean();
    const userById = new Map(users.map((u) => [u.id, u]));

    ok(
      res,
      memberships.map((m) => ({
        userId: m.userId,
        status: m.status,
        joinedAt: m.joinedAt,
        user: userById.has(m.userId)
          ? {
              email: userById.get(m.userId)!.email,
              displayName: userById.get(m.userId)!.displayName,
              initials: userById.get(m.userId)!.initials,
              avatarColor: userById.get(m.userId)!.avatarColor,
            }
          : null,
      })),
    );
  } catch (err) {
    next(err);
  }
}

/** POST /admin/members/:id/approve — defaults the approved role to "member". */
export async function postApproveMember(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const actor = req.actor!;
    const { id: userId } = userIdParamSchema.parse(req.params);
    const role = req.body?.role === "admin" || req.body?.role === "guest" ? req.body.role : "member";

    const membership = await WorkspaceMembershipModel.findOne({ userId, workspaceId: actor.workspaceId });
    if (!membership) throw new NotFoundError("No pending membership found for that user");

    membership.status = "active";
    await membership.save();
    await assignSystemRole(userId, actor.workspaceId, role);
    await UserModel.updateOne({ id: userId, workspaceId: actor.workspaceId }, { $set: { role } });

    ok(res, { userId, status: "active", role });
  } catch (err) {
    next(err);
  }
}

/** POST /admin/members/:id/reject — soft state, mirrors Invite's pending/revoked pattern; nothing is deleted. */
export async function postRejectMember(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const actor = req.actor!;
    const { id: userId } = userIdParamSchema.parse(req.params);

    const membership = await WorkspaceMembershipModel.findOne({ userId, workspaceId: actor.workspaceId });
    if (!membership) throw new NotFoundError("No pending membership found for that user");

    membership.status = "rejected";
    await membership.save();

    ok(res, { userId, status: "rejected" });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /admin/members/:id/deactivate: turns someone's access off without deleting anything. Their
 * membership becomes `removed`, which the membership gate refuses everywhere (the app's data, the
 * live stream, MCP), and every session they hold ends now. Their account, roles, project places and
 * work stay as they are, so reactivating restores exactly what they had. You cannot deactivate
 * yourself, or the last active admin.
 */
export async function postDeactivateMember(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const actor = req.actor!;
    const { id: userId } = userIdParamSchema.parse(req.params);
    if (userId === actor.userId) throw new ForbiddenError("You cannot deactivate yourself. Ask another admin to do it.");

    const user = await UserModel.findOne({ id: userId, workspaceId: actor.workspaceId }).lean<{ role?: string } | null>();
    if (!user) throw new NotFoundError("No such member in this workspace");
    const membership = await WorkspaceMembershipModel.findOne({ userId, workspaceId: actor.workspaceId });

    if (user.role === "admin") {
      const admins = await UserModel.find({ workspaceId: actor.workspaceId, role: "admin" }).select("id").lean<{ id: string }[]>();
      const activeAdminIds = new Set(
        (
          await WorkspaceMembershipModel.find({
            workspaceId: actor.workspaceId,
            userId: { $in: admins.map((a) => a.id) },
            status: "active",
          }).lean<{ userId: string }[]>()
        ).map((m) => m.userId),
      );
      // A missing membership row counts as active (membershipGate.ts), so count those admins too.
      const withRow = new Set(
        (await WorkspaceMembershipModel.find({ workspaceId: actor.workspaceId, userId: { $in: admins.map((a) => a.id) } }).lean<{ userId: string }[]>()).map((m) => m.userId),
      );
      for (const a of admins) if (!withRow.has(a.id)) activeAdminIds.add(a.id);
      activeAdminIds.delete(userId);
      if (activeAdminIds.size === 0) throw new BadRequestError("This is the only active admin. Make someone else an admin first.");
    }

    if (membership) {
      membership.status = "removed";
      await membership.save();
    } else {
      await WorkspaceMembershipModel.create({ userId, workspaceId: actor.workspaceId, status: "removed" });
    }
    await revokeAllSessions(userId, "deactivated");
    ok(res, { userId, status: "removed" });
  } catch (err) {
    next(err);
  }
}

/** POST /admin/members/:id/reactivate: gives a deactivated (or rejected) person their access back. */
export async function postReactivateMember(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const actor = req.actor!;
    const { id: userId } = userIdParamSchema.parse(req.params);
    const user = await UserModel.findOne({ id: userId, workspaceId: actor.workspaceId }).lean<{ role?: string } | null>();
    if (!user) throw new NotFoundError("No such member in this workspace");

    const membership = await WorkspaceMembershipModel.findOne({ userId, workspaceId: actor.workspaceId });
    if (membership?.status === "active") {
      ok(res, { userId, status: "active" });
      return;
    }
    if (membership) {
      membership.status = "active";
      await membership.save();
    } else {
      await WorkspaceMembershipModel.create({ userId, workspaceId: actor.workspaceId, status: "active" });
    }
    // A rejected sign-up never had a role; give them the one on their account (member by default).
    const role = user.role === "admin" || user.role === "guest" ? user.role : "member";
    await assignSystemRole(userId, actor.workspaceId, role);
    ok(res, { userId, status: "active", role });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /admin/members/:id/role: the one way a member's role changes. It swaps the real role
 * assignment and mirrors the name onto `User.role` in one call, so the two cannot drift, then tells
 * connected clients about the new label. You cannot change your own role: the last admin demoting
 * themselves would lock the workspace's admin surface for everyone.
 */
export async function postMemberRole(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const actor = req.actor!;
    const { id: userId } = userIdParamSchema.parse(req.params);
    const { role } = memberRoleBodySchema.parse(req.body ?? {});

    const user = await UserModel.findOne({ id: userId, workspaceId: actor.workspaceId }).lean<{ role?: string } | null>();
    if (!user) throw new NotFoundError("No such member in this workspace");
    if (userId === actor.userId && role !== "admin") {
      throw new ForbiddenError("You cannot change your own role. Ask another admin to do it.");
    }

    await assignSystemRole(userId, actor.workspaceId, role);
    if (user.role !== role) await recordAction(actor.workspaceId, "User", userId, "U", { id: userId, role });
    ok(res, { userId, role });
  } catch (err) {
    next(err);
  }
}
