import { randomUUID } from "node:crypto";
import { ensureDefaultStages } from "../stages";
import { reissueAccessTokenForWorkspace } from "../auth";
import { assignSystemRole } from "../../core/authz";
import { ConflictError, ForbiddenError, NotFoundError } from "../../core/errors";
import { toWireShape } from "../../core/sync-engine/schemaHelpers";
import { TeamModel } from "../teams";
import { UserModel } from "../users";
import { UserSettingsModel } from "../view-preferences";
import { WorkflowStateModel } from "../workflow-states";
import {
  DEFAULT_TEAM_COLOR,
  DEFAULT_TEAM_ICON,
  DEFAULT_TEAM_STATES,
  deriveWorkspaceTeamKey,
} from "./defaultTeam";
import { WorkspaceMembershipModel } from "./membershipModel";
import { WorkspaceModel } from "./model";
import type { CreateWorkspaceInput } from "./validators";

export interface CreateWorkspaceResult {
  workspace: Record<string, unknown>;
  team: Record<string, unknown>;
}

/**
 * docs/IMPLEMENTATION_PLAN.md Phase 7, task 2 — real implementation of the
 * frontend/src/lib/workspace/workspaces.ts stub. Sequential (non-transactional) writes are
 * intentional, not an oversight: the contract itself has no batch-level transactionality
 * requirement anywhere (§5.3), and this project has consistently not reached for Mongo
 * multi-document transactions where the contract doesn't demand them (Phase 6).
 *
 * The caller is identified from their *current* session (`actorCurrentWorkspaceId`) purely to
 * copy display fields (email, name, avatar) onto their brand-new profile row in the new
 * workspace — this account is not required to have ever been in this new workspace before, since
 * the workspace didn't exist until this call.
 */
export async function createWorkspace(
  actorUserId: string,
  actorCurrentWorkspaceId: string,
  input: CreateWorkspaceInput,
): Promise<CreateWorkspaceResult> {
  const existing = await WorkspaceModel.findOne({ slug: input.slug }).lean();
  if (existing) {
    throw new ConflictError("This workspace URL is already taken.");
  }

  const actorProfile = await UserModel.findOne({
    id: actorUserId,
    workspaceId: actorCurrentWorkspaceId,
  }).lean<Record<string, unknown> | null>();
  if (!actorProfile) {
    throw new NotFoundError("Could not find your profile to copy into the new workspace.");
  }

  const workspaceId = randomUUID();
  const now = new Date().toISOString();

  await WorkspaceModel.create({
    id: workspaceId,
    workspaceId,
    slug: input.slug,
    name: input.name,
    createdAt: now,
  });

  await UserModel.create({
    id: actorUserId,
    workspaceId,
    email: actorProfile.email,
    name: actorProfile.name,
    displayName: actorProfile.displayName,
    initials: actorProfile.initials,
    avatarColor: actorProfile.avatarColor,
    role: "admin", // whoever creates a workspace owns it
    joinedAt: now,
  });

  await UserSettingsModel.create({
    id: actorUserId,
    workspaceId,
    homeView: "agent",
    theme: "system",
    firstDayOfWeek: "Monday",
    displayFullNames: true,
    convertEmoticons: true,
    commentSubmitKey: "Enter",
    fontSize: "default",
    pointerCursor: false,
    underlineLinks: false,
    disableAnimations: false,
    openInDesktop: false,
    autoAssignSelf: false,
    assignOnStart: false,
  });

  const teamId = randomUUID();
  await TeamModel.create({
    id: teamId,
    workspaceId,
    key: deriveWorkspaceTeamKey(input.name),
    name: input.name,
    icon: DEFAULT_TEAM_ICON,
    color: DEFAULT_TEAM_COLOR,
    sortOrder: 0,
    cyclesEnabled: false,
    triageEnabled: false,
    issueCounter: 1,
    memberIds: [actorUserId],
  });

  for (const seed of DEFAULT_TEAM_STATES) {
    await WorkflowStateModel.create({
      id: randomUUID(),
      workspaceId,
      teamId,
      name: seed.name,
      color: seed.color,
      category: seed.category,
      position: seed.position,
    });
  }

  await assignSystemRole(actorUserId, workspaceId, "admin");
  await ensureDefaultStages(workspaceId);
  await WorkspaceMembershipModel.create({ userId: actorUserId, workspaceId, status: "active" });

  const [workspaceDoc, teamDoc] = await Promise.all([
    WorkspaceModel.findOne({ workspaceId, id: workspaceId }).lean(),
    TeamModel.findOne({ workspaceId, id: teamId }).lean(),
  ]);

  return {
    workspace: toWireShape(workspaceDoc as Record<string, unknown>),
    team: toWireShape(teamDoc as Record<string, unknown>),
  };
}

export interface SwitchWorkspaceResult {
  accessToken: string;
  workspace: Record<string, unknown>;
}

/** docs/IMPLEMENTATION_PLAN.md Phase 7, task 3. */
export async function switchWorkspace(
  actor: { userId: string; sessionId: string },
  targetWorkspaceId: string,
): Promise<SwitchWorkspaceResult> {
  const membership = await WorkspaceMembershipModel.findOne({
    userId: actor.userId,
    workspaceId: targetWorkspaceId,
    status: "active",
  }).lean();
  if (!membership) {
    throw new ForbiddenError("You are not an active member of that workspace.");
  }

  const workspaceDoc = await WorkspaceModel.findOne({
    workspaceId: targetWorkspaceId,
    id: targetWorkspaceId,
  }).lean();
  if (!workspaceDoc) throw new NotFoundError("Workspace not found");

  const accessToken = await reissueAccessTokenForWorkspace(
    actor.sessionId,
    actor.userId,
    targetWorkspaceId,
  );

  return { accessToken, workspace: toWireShape(workspaceDoc as Record<string, unknown>) };
}
