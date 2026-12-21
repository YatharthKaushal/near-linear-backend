import { randomUUID } from "node:crypto";
import { assignSystemRole } from "../../core/authz";
import { ConflictError, UnauthorizedError } from "../../core/errors";
import { avatarColorFrom, initialsFrom } from "../auth/emailPasswordAuth";
import { AuthCredentialModel } from "../auth/credentialModel";
import { hashPassword } from "../auth/password";
import { createSession, type IssuedTokens, type RequestContext } from "../auth/service";
import { UserModel } from "../users";
import { WorkspaceMembershipModel } from "../workspaces/membershipModel";
import { InviteModel } from "./model";
import { announceUser, consumeInvite } from "./signupInvite";
import { hashInviteToken } from "./token";
import { InviteTokenModel } from "./tokenModel";
import type { AcceptInviteInput } from "./validators";

export interface AcceptInviteOutcome {
  issued: IssuedTokens;
  userId: string;
  workspaceId: string;
}

/**
 * docs/IMPLEMENTATION_PLAN.md Phase 11, task 2. Writes User/WorkspaceMembership rows directly via
 * their Models rather than through `applyTransactionBatch` — same reason `emailPasswordAuth.signup`
 * and `workspaces/service.ts:createWorkspace` already do: the invitee isn't authorized (isn't even
 * a member) yet, so there's nothing for `checkAuthorized` to check. The Invite row it removes IS a
 * normal wire model, so its delete is still recorded as a real `SyncAction` (via the exported
 * `recordAction`) so already-connected clients see it disappear live, exactly like a delete that
 * went through the generic engine.
 */
export async function acceptInvite(
  rawToken: string,
  input: AcceptInviteInput,
  ctx: RequestContext,
): Promise<AcceptInviteOutcome> {
  const tokenDoc = await InviteTokenModel.findOne({
    tokenHash: hashInviteToken(rawToken),
    expiresAt: { $gt: new Date() },
  });
  if (!tokenDoc) {
    throw new UnauthorizedError("This invite link is invalid or has expired.", "invite_token_invalid");
  }

  const workspaceId = tokenDoc.workspaceId;
  const invite = await InviteModel.findOne({ workspaceId, id: tokenDoc.inviteId }).lean<{
    id: string;
    email: string;
    role: "admin" | "member" | "guest";
    status: string;
  } | null>();
  if (!invite || invite.status !== "pending") {
    throw new ConflictError("This invite is no longer valid.");
  }

  // A global lookup by email (not workspace-scoped) — same as `login()` — because an account's
  // identity (userId, credentials) is shared across every workspace it belongs to; only the
  // per-workspace User *row* (display fields, role) is duplicated per workspace (§1).
  const existingUser = await UserModel.findOne({ email: invite.email }).lean<{
    id: string;
    email: string;
    name: string;
    displayName: string;
    initials: string;
    avatarColor: string;
  } | null>();

  const now = new Date().toISOString();
  let userId: string;

  if (existingUser) {
    userId = existingUser.id;
    const alreadyInThisWorkspace = await UserModel.findOne({ id: userId, workspaceId }).lean();
    if (!alreadyInThisWorkspace) {
      await UserModel.create({
        id: userId,
        workspaceId,
        email: existingUser.email,
        name: existingUser.name,
        displayName: existingUser.displayName,
        initials: existingUser.initials,
        avatarColor: existingUser.avatarColor,
        role: invite.role,
        joinedAt: now,
      });
    }
  } else {
    if (!input.name || !input.password) {
      throw new ConflictError("This is a new account — a name and password are required to accept.");
    }
    userId = randomUUID();
    await UserModel.create({
      id: userId,
      workspaceId,
      email: invite.email,
      name: input.name,
      displayName: input.name,
      initials: initialsFrom(input.name),
      avatarColor: avatarColorFrom(invite.email),
      role: invite.role,
      joinedAt: now,
    });
    await AuthCredentialModel.create({ userId, passwordHash: await hashPassword(input.password) });
  }

  await WorkspaceMembershipModel.updateOne(
    { userId, workspaceId },
    { $set: { status: "active" } },
    { upsert: true },
  );
  await assignSystemRole(userId, workspaceId, invite.role);

  await announceUser(workspaceId, userId);
  await consumeInvite(workspaceId, invite.id);

  const issued = await createSession(userId, workspaceId, ctx);
  return { issued, userId, workspaceId };
}
