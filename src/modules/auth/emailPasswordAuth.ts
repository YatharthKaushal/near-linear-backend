import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { env } from "../../config/env";
import { ConflictError, ForbiddenError, UnauthorizedError } from "../../core/errors";
import { assignSystemRole } from "../../core/authz";
import { UserModel } from "../users";
// Direct imports (not the `../invites` barrel) - its router imports this module's `requireAuth`.
import { announceUser, consumeInvite, findPendingInviteForEmail } from "../invites/signupInvite";
// Direct file imports — see the comment in ./controller.ts for why not `../workspaces`.
import { WorkspaceMembershipModel } from "../workspaces/membershipModel";
import { WorkspaceModel } from "../workspaces/model";
import { WorkspaceSettingsModel } from "../workspaces/settingsModel";
import { AuthCredentialModel } from "./credentialModel";
import { hashPassword, verifyPassword } from "./password";
import { createSession, type IssuedTokens, type RequestContext } from "./service";
import type { LoginInput, SignupInput } from "./validators";

export interface AuthOutcome {
  issued: IssuedTokens;
  userId: string;
  workspaceId: string;
}

/**
 * Computed once at startup, never used to authenticate anything — `login` runs a real bcrypt
 * compare against this even when no user/credential exists, so "unknown email" and "wrong
 * password" take the same amount of time and can't be told apart by a timing side channel.
 */
const DUMMY_HASH = bcrypt.hashSync("no-such-account", 10);

export function initialsFrom(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const initials = parts.length >= 2 ? `${parts[0]![0]}${parts[1]![0]}` : name.slice(0, 2);
  return initials.toUpperCase();
}

/** Deterministic, no-dependency placeholder avatar color — good enough until real avatars exist. */
export function avatarColorFrom(seed: string): string {
  let hash = 0;
  for (const char of seed) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return `hsl(${hash % 360}, 65%, 55%)`;
}

/**
 * There's no *per-caller* workspace-selection mechanism for signup, the Phase 12 webhook's
 * zero-config fallback, or a Phase 13 MCP tool call — none of those carry an authenticated session
 * that could name one (docs/IMPLEMENTATION_PLAN.md Phase 7 built real multi-workspace support via
 * `POST /workspaces`, but only for an already-authenticated actor choosing to create another one).
 * So all three deterministically resolve to the OLDEST real workspace — in every seeded deployment
 * this project ships, that's the one demo workspace, by construction (it's seeded once, before
 * anything else could ever create another).
 *
 * Originally threw when more than one existed ("ambiguous, refuse to guess"). Changed because that
 * was actively wrong once three independent features started calling this on every request: Phase
 * 7's `workspaces.create.test.ts` legitimately creates (and quickly deletes) real extra workspaces
 * to test `POST /workspaces` itself, and once Phase 13 started calling this on literally every MCP
 * tool call, the odds of at least one call landing in one of those brief windows during a full
 * suite run stopped being a rare fluke and became a near-certainty — 8 of 18 `mcp.test.ts` tests
 * failed in one observed run purely from this. Picking the oldest is strictly more correct than
 * throwing: production behavior for the one-workspace case is identical, and the "ambiguous"
 * case was never actually ambiguous in practice — the real seeded workspace is always the oldest.
 *
 * Filters to documents where `id === workspaceId` — a real Workspace row is always stamped with
 * its own id as its `workspaceId` (docs/IMPLEMENTATION_PLAN.md §1). A row inserted under some
 * *other* workspaceId (e.g. a test's disposable scope, reusing the same fixture id) is not a
 * workspace this backend actually serves, and must not be miscounted here.
 */
export async function getSoleWorkspaceOrThrow(): Promise<{ id: string }> {
  const [oldest] = await WorkspaceModel.find({ $expr: { $eq: ["$id", "$workspaceId"] } })
    .sort({ createdAt: 1 })
    .limit(1)
    .lean();
  if (!oldest) {
    throw new Error(
      "Expected at least one workspace to exist, found none. This needs Phase 7's real workspace " +
        "creation to have run at least once before signup/the integrations webhook/an MCP tool call can proceed.",
    );
  }
  return { id: oldest.id as string };
}

export async function signup(input: SignupInput, ctx: RequestContext): Promise<AuthOutcome> {
  const existing = await UserModel.findOne({ email: input.email }).lean();
  if (existing) {
    throw new ConflictError("An account with this email already exists — log in instead.");
  }

  // An admin-issued invite for this address wins: the person joins the inviting workspace with the
  // invited role, and that invite counts as the approval (so `signupApprovalRequired` is skipped).
  // Without one, signup is either closed (SIGNUP_REQUIRE_INVITE) or joins the oldest workspace as a
  // plain member exactly as before.
  const invite = await findPendingInviteForEmail(input.email);
  if (!invite && env.SIGNUP_REQUIRE_INVITE === "true") {
    throw new ForbiddenError(
      "Sign-up is by invitation only. Ask a workspace admin to invite this email address.",
    );
  }
  const workspace = invite ? { id: invite.workspaceId } : await getSoleWorkspaceOrThrow();
  const role = invite?.role ?? "member";
  const userId = randomUUID();
  const displayName = input.name ?? input.email.split("@")[0]!;

  await UserModel.create({
    id: userId,
    workspaceId: workspace.id,
    email: input.email,
    name: input.name ?? input.email,
    displayName,
    initials: initialsFrom(displayName),
    avatarColor: avatarColorFrom(input.email),
    role,
    joinedAt: new Date().toISOString(),
  });

  await AuthCredentialModel.create({ userId, passwordHash: await hashPassword(input.password) });

  // Phase 11, task 3 — approval flow. A missing settings row (every workspace before this phase,
  // and every workspace that never opts in) means `signupApprovalRequired` is effectively `false`
  // — zero behavior change for anything that predates this. Real authorization needs a real
  // role_assignment, not just the display-only `role` field set above; skipping it while pending
  // is deliberate defense-in-depth on top of the membership-status gate (core/sync-engine/routes.ts)
  // — a pending user has no effective attributes at all until an admin approves them.
  const settings = await WorkspaceSettingsModel.findOne({ workspaceId: workspace.id }).lean<{
    signupApprovalRequired: boolean;
  } | null>();
  const requiresApproval = invite === null && settings?.signupApprovalRequired === true;

  await WorkspaceMembershipModel.create({
    userId,
    workspaceId: workspace.id,
    status: requiresApproval ? "pending" : "active",
  });
  if (!requiresApproval) {
    await assignSystemRole(userId, workspace.id, role);
  }
  await announceUser(workspace.id, userId);
  if (invite) {
    await consumeInvite(workspace.id, invite.id);
  }

  const issued = await createSession(userId, workspace.id, ctx);
  return { issued, userId, workspaceId: workspace.id };
}

export async function login(input: LoginInput, ctx: RequestContext): Promise<AuthOutcome> {
  const user = await UserModel.findOne({ email: input.email }).lean<{
    id: string;
    workspaceId: string;
  } | null>();
  const credential = user
    ? await AuthCredentialModel.findOne({ userId: user.id }).lean<{ passwordHash: string } | null>()
    : null;

  const passwordOk = await verifyPassword(input.password, credential?.passwordHash ?? DUMMY_HASH);

  if (!user || !credential || !passwordOk) {
    throw new UnauthorizedError("Invalid email or password", "invalid_credentials");
  }

  const issued = await createSession(user.id, user.workspaceId, ctx);
  return { issued, userId: user.id, workspaceId: user.workspaceId };
}
