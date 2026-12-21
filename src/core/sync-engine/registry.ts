import type { Model } from "mongoose";
import type { z } from "zod";
import { ActivityModel, activityRowSchema } from "../../modules/activities";
import { CommentModel, commentAfterApply, commentRowSchema } from "../../modules/comments";
import { CycleModel, cycleRowSchema } from "../../modules/cycles";
import { FavoriteModel, favoriteRowSchema } from "../../modules/favorites";
import { InitiativeModel, initiativeBeforeApply, initiativeRowSchema } from "../../modules/initiatives";
import { InviteModel, inviteAfterApply, inviteRowSchema } from "../../modules/invites";
import { IssueModel, issueAfterApply, issueBeforeApply, issueRowSchema } from "../../modules/issues";
import { LabelModel, labelRowSchema } from "../../modules/labels";
import { MilestoneModel, milestoneRowSchema } from "../../modules/milestones";
import {
  ProjectFileModel,
  projectFileAfterApply,
  projectFileAuthorizationFor,
  projectFileRowSchema,
} from "../../modules/project-files";
import { ProjectPhaseModel, phaseBeforeApply, projectPhaseRowSchema } from "../../modules/phases";
import { StageModel, requireStageOf, stageBeforeApply, stageRowSchema } from "../../modules/stages";
import { TaskModel, taskBeforeApply, taskRowSchema } from "../../modules/tasks";
import { NotificationModel, notificationRowSchema } from "../../modules/notifications";
import {
  ProjectModel,
  ProjectUpdateModel,
  projectAfterApply,
  projectBeforeApply,
  projectRowSchema,
  projectUpdateRowSchema,
} from "../../modules/projects";
import { TeamModel, teamRowSchema } from "../../modules/teams";
import { UserModel, userRowSchema } from "../../modules/users";
import {
  UserSettingsModel,
  ViewPreferenceModel,
  userSettingsRowSchema,
  viewPreferenceRowSchema,
} from "../../modules/view-preferences";
import { WorkflowStateModel, workflowStateRowSchema } from "../../modules/workflow-states";
import { WorkspaceModel, workspaceRowSchema } from "../../modules/workspaces";
import { attribute, attributeOrOwner, member, owner, serverOnly, type AuthzRequirement } from "./authorization";
import { toUpdateSchema } from "./validation";
import type { ModelName, TransactionKind } from "./wireTypes";

export interface ActorContext {
  userId: string;
  workspaceId: string;
}

export interface HookContext {
  actor: ActorContext;
  kind: TransactionKind;
  modelId: string;
  /** Fields being applied (create: full row; update/archive/unarchive: the changed fields). */
  data: Record<string, unknown>;
  /** The row as it was before this transaction — null for create. */
  existing: Record<string, unknown> | null;
}

export interface RegistryEntry {
  model: Model<any>;
  createSchema: z.ZodTypeAny;
  updateSchema: z.ZodTypeAny;
  /** Forced to the actor's id on create; stripped (never applied) on update — §8.1 item 4. */
  identityFields: string[];
  /**
   * Fields only the server writes. A client's value is dropped on create and on update, never
   * applied. `User.role` is the display mirror of a role assignment: changing it through sync used to
   * move the label without changing what the person could do (use POST /admin/members/:id/role).
   */
  serverOwnedFields?: string[];
  /** Set when the row is created and never changed after: an update that names one is ignored. */
  immutableFields?: string[];
  authorizationFor: (kind: TransactionKind) => AuthzRequirement;
  hooks?: {
    beforeApply?: (ctx: HookContext) => Promise<void> | void;
    afterApply?: (ctx: HookContext) => Promise<void> | void;
  };
}

const always = <T>(value: T) => () => value;

/** Runs several hooks in order; the first to throw stops the rest. */
const composeHooks =
  (...hooks: Array<(ctx: HookContext) => Promise<void> | void>) =>
  async (ctx: HookContext): Promise<void> => {
    for (const hook of hooks) await hook(ctx);
  };

/**
 * One entry per sync-wire model (docs/IMPLEMENTATION_PLAN.md Phase 6, task 1). Every entry here
 * has empty hooks — Issue numbering (Phase 8), server-generated Activity (Phase 10), and every
 * other entity-specific business rule are explicitly out of scope for this phase; later phases
 * add hooks to their own model's entry, never new engine code.
 *
 * `authorizationFor` choices reflect the current attribute catalogue (core/authz/catalogue.ts) —
 * a few models (Comment, Activity, Notification, Favorite, ViewPreference, UserSettings) use an
 * ownership check instead of a dedicated attribute because no finer catalogue entry exists yet
 * for e.g. "delete your own comment"; extend the catalogue in a later phase if that's ever not
 * fine-grained enough, per §4.1's "don't enumerate every future attribute now."
 */
export const REGISTRY: Record<ModelName, RegistryEntry> = {
  Workspace: {
    model: WorkspaceModel,
    createSchema: workspaceRowSchema,
    updateSchema: toUpdateSchema(workspaceRowSchema),
    identityFields: [],
    // No client write path exists today (frontend/BACKEND_API.md §4.1) — gated behind an
    // admin-only attribute as the closest safe default rather than a bespoke "always deny."
    authorizationFor: always(attribute("admin:users:manage")),
  },
  User: {
    model: UserModel,
    createSchema: userRowSchema,
    updateSchema: toUpdateSchema(userRowSchema),
    identityFields: [],
    serverOwnedFields: ["role"],
    authorizationFor: (kind) =>
      kind === "update"
        ? attributeOrOwner(["admin:users:manage"], "id") // self-profile-edit OR an admin
        : attribute("admin:users:manage"), // create/delete/archive/unarchive: admin only
  },
  Team: {
    model: TeamModel,
    createSchema: teamRowSchema,
    updateSchema: toUpdateSchema(teamRowSchema),
    identityFields: [],
    // Deleting takes the team's issues and projects with it (cascade.ts), so it has its own grant.
    authorizationFor: (kind) => attribute(kind === "delete" ? "team:delete" : "team:manage"),
  },
  WorkflowState: {
    model: WorkflowStateModel,
    createSchema: workflowStateRowSchema,
    updateSchema: toUpdateSchema(workflowStateRowSchema),
    identityFields: [],
    authorizationFor: always(attribute("team:manage")),
  },
  Issue: {
    model: IssueModel,
    createSchema: issueRowSchema,
    updateSchema: toUpdateSchema(issueRowSchema),
    identityFields: ["creatorId"],
    authorizationFor: (kind) => {
      if (kind === "create") return attribute("issue:create");
      if (kind === "delete") return attribute("issue:delete:any", "issue:delete:own");
      return attribute("issue:update"); // update/archive/unarchive
    },
    // Phase 8: server-owned numbering (create), the opt-in workflow transition engine and
    // reactions/attachments hygiene (create + update). Phase 10: server-generated Activity rows
    // (state/priority/assignee/label/project changes, milestone completion). See
    // modules/issues/hooks.ts.
    hooks: { beforeApply: issueBeforeApply, afterApply: issueAfterApply },
  },
  Label: {
    model: LabelModel,
    createSchema: labelRowSchema,
    updateSchema: toUpdateSchema(labelRowSchema),
    identityFields: [],
    authorizationFor: always(attribute("team:manage")),
  },
  Project: {
    model: ProjectModel,
    createSchema: projectRowSchema,
    updateSchema: toUpdateSchema(projectRowSchema),
    identityFields: [],
    authorizationFor: always(attribute("project:manage")),
    // Phase 9, task 2: generates `slug` on create when the client omits it.
    hooks: { beforeApply: projectBeforeApply, afterApply: projectAfterApply },
  },
  ProjectUpdate: {
    model: ProjectUpdateModel,
    createSchema: projectUpdateRowSchema,
    updateSchema: toUpdateSchema(projectUpdateRowSchema),
    identityFields: ["authorId"],
    authorizationFor: always(attribute("project:manage")),
  },
  Milestone: {
    model: MilestoneModel,
    createSchema: milestoneRowSchema,
    updateSchema: toUpdateSchema(milestoneRowSchema),
    identityFields: [],
    authorizationFor: always(attribute("project:manage")),
  },
  Comment: {
    model: CommentModel,
    createSchema: commentRowSchema,
    updateSchema: toUpdateSchema(commentRowSchema),
    identityFields: ["authorId"],
    authorizationFor: (kind) => (kind === "create" ? attribute("comment:create") : owner("authorId")),
    // Phase 10, task 2: emits a `commented` Activity on create.
    hooks: { afterApply: commentAfterApply },
  },
  Activity: {
    model: ActivityModel,
    createSchema: activityRowSchema,
    updateSchema: toUpdateSchema(activityRowSchema),
    identityFields: ["actorId"],
    // No dedicated attribute — you may only ever write an activity row attributed to yourself.
    authorizationFor: always(owner("actorId")),
  },
  Notification: {
    model: NotificationModel,
    createSchema: notificationRowSchema,
    updateSchema: toUpdateSchema(notificationRowSchema),
    identityFields: ["userId"],
    authorizationFor: always(owner("userId")),
  },
  Favorite: {
    model: FavoriteModel,
    createSchema: favoriteRowSchema,
    updateSchema: toUpdateSchema(favoriteRowSchema),
    identityFields: ["userId"],
    authorizationFor: always(owner("userId")),
  },
  ViewPreference: {
    model: ViewPreferenceModel,
    createSchema: viewPreferenceRowSchema,
    updateSchema: toUpdateSchema(viewPreferenceRowSchema),
    identityFields: ["userId"],
    authorizationFor: always(owner("userId")),
    // Phase 10, task 3: SyncClient.ts:453-461 decides create-vs-update from its own local cache,
    // which always reflects reality by the time it fires (the row it just created is already in
    // the local store before any later customization). No hook needed — the generic idempotent
    // `create` upsert plus ordinary `update` semantics already match the client's call pattern.
  },
  UserSettings: {
    model: UserSettingsModel,
    createSchema: userSettingsRowSchema,
    // Phase 10, task 4: §4.15 "send a complete row" — unlike every other model, update never
    // accepts a partial payload here, so this reuses the full-row schema instead of
    // `toUpdateSchema`'s derived partial+nullable shape.
    updateSchema: userSettingsRowSchema,
    identityFields: [], // `id` itself is the userId — no separate field to force/strip.
    authorizationFor: always(owner("id")),
  },
  Invite: {
    model: InviteModel,
    createSchema: inviteRowSchema,
    updateSchema: toUpdateSchema(inviteRowSchema),
    identityFields: ["invitedById"],
    authorizationFor: always(attribute("admin:invites:manage")),
    // Phase 11, task 1: mints an acceptance token and sends the invite email on create. Invite
    // creation/listing/revocation itself needs no other backend code — the frontend already does
    // all three through this generic engine (modules/invites/hooks.ts's doc comment).
    hooks: { afterApply: inviteAfterApply },
  },
  Initiative: {
    model: InitiativeModel,
    createSchema: initiativeRowSchema,
    updateSchema: toUpdateSchema(initiativeRowSchema),
    identityFields: [],
    authorizationFor: always(attribute("project:manage")),
    // Phase 9, task 2: generates `slug` on create when the client omits it.
    hooks: { beforeApply: initiativeBeforeApply },
  },
  Stage: {
    model: StageModel,
    createSchema: stageRowSchema,
    updateSchema: toUpdateSchema(stageRowSchema),
    identityFields: [],
    authorizationFor: always(attribute("admin:pipelines:manage")),
    // Delete moves the stage's phases to a sibling first; the last stage can't be deleted.
    hooks: { beforeApply: stageBeforeApply },
  },
  ProjectPhase: {
    model: ProjectPhaseModel,
    createSchema: projectPhaseRowSchema,
    updateSchema: toUpdateSchema(projectPhaseRowSchema),
    identityFields: [],
    authorizationFor: always(attribute("project:manage")),
    hooks: { beforeApply: composeHooks(requireStageOf("phase"), phaseBeforeApply) },
  },
  Task: {
    model: TaskModel,
    createSchema: taskRowSchema,
    updateSchema: toUpdateSchema(taskRowSchema),
    identityFields: ["creatorId"],
    serverOwnedFields: ["completedAt", "projectId"],
    immutableFields: ["entityType", "entityId"],
    // Who may create, change or delete a task depends on its project; taskBeforeApply decides.
    authorizationFor: always(member()),
    hooks: { beforeApply: taskBeforeApply },
  },
  /**
   * Files uploaded to a project. Only the upload route creates them, after the bytes are on disk
   * (modules/project-files/routes.ts); through here a person renames, recategorises, describes or
   * deletes one, under the same rules as issues in the project. Deleting removes the bytes too.
   */
  ProjectFile: {
    model: ProjectFileModel,
    createSchema: projectFileRowSchema,
    updateSchema: toUpdateSchema(projectFileRowSchema),
    identityFields: ["creatorId"],
    serverOwnedFields: ["projectId", "slug", "mimeType", "extension", "sizeBytes", "sha256", "storagePath"],
    authorizationFor: (kind) => (kind === "create" ? serverOnly() : projectFileAuthorizationFor(kind)),
    hooks: { afterApply: projectFileAfterApply },
  },
  Cycle: {
    model: CycleModel,
    createSchema: cycleRowSchema,
    updateSchema: toUpdateSchema(cycleRowSchema),
    identityFields: [],
    // No client write path exists today (frontend/BACKEND_API.md §4.18) — team:manage is the
    // closest fit if this is ever exercised.
    authorizationFor: always(attribute("team:manage")),
  },
};
