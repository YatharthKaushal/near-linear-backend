import { AuthCredentialModel, revokeAllSessions } from "../../modules/auth";
import { ActivityModel } from "../../modules/activities";
import { CommentModel } from "../../modules/comments";
import { CycleModel } from "../../modules/cycles";
import { FavoriteModel } from "../../modules/favorites";
import { InitiativeModel } from "../../modules/initiatives";
import { IntegrationRuleModel } from "../../modules/integrations/ruleModel";
import { IssueModel } from "../../modules/issues";
import { assigneesOf } from "../../modules/issues/model";
import { ProjectPhaseModel } from "../../modules/phases/model";
import { removeProjectFileBlobs } from "../../modules/project-files/hooks";
import { ProjectFileModel } from "../../modules/project-files/model";
import { TaskModel } from "../../modules/tasks/model";
import { LabelModel } from "../../modules/labels";
import { MilestoneModel } from "../../modules/milestones";
import { NotificationModel } from "../../modules/notifications";
import { ProjectModel, ProjectUpdateModel } from "../../modules/projects";
import { TeamModel } from "../../modules/teams";
import { WorkflowStateModel, WorkflowTransitionRuleModel } from "../../modules/workflow-states";
import { WorkspaceMembershipModel } from "../../modules/workspaces";
import { AttributeAssignmentModel, RoleAssignmentModel } from "../authz";
import { recordAction } from "./recordAction";
import type { ModelName } from "./wireTypes";

interface Row {
  id: string;
}

/** Deletes every row matching `filter`, echoing a `D` SyncAction per row (§10 item 24 — every dependent removal must reach connected clients, not just live silently in Mongo). */
async function cascadeDeleteRows(
  workspaceId: string,
  model: { find: (f: object) => any; deleteOne: (f: object) => any },
  dependentModelName: ModelName,
  filter: Record<string, unknown>,
  scope: { workspaceId: string },
): Promise<void> {
  const rows = (await model.find({ ...scope, ...filter }).select("id").lean()) as Row[];
  for (const row of rows) {
    await model.deleteOne({ ...scope, id: row.id });
    await recordAction(workspaceId, dependentModelName, row.id, "D", undefined);
  }
}

/** Clears a single scalar field to wire `null` on every matching row, echoing a `U` SyncAction per row. */
async function cascadeClearField(
  workspaceId: string,
  model: { find: (f: object) => any; updateMany: (f: object, u: object) => any },
  dependentModelName: ModelName,
  field: string,
  matchValue: string,
  scope: { workspaceId: string },
): Promise<void> {
  const rows = (await model.find({ ...scope, [field]: matchValue }).select("id").lean()) as Row[];
  if (rows.length === 0) return;
  await model.updateMany({ ...scope, [field]: matchValue }, { $unset: { [field]: "" } });
  for (const row of rows) {
    await recordAction(workspaceId, dependentModelName, row.id, "U", { id: row.id, [field]: null });
  }
}

/**
 * Takes a deleted user off every issue they are assigned to: out of `assigneeIds`, and `assigneeId`
 * (the list's first entry) moves to whoever is next, or clears when nobody is left.
 */
async function cascadeRemoveAssignee(workspaceId: string, userId: string, scope: { workspaceId: string }): Promise<void> {
  const rows = (await IssueModel.find({ ...scope, $or: [{ assigneeId: userId }, { assigneeIds: userId }] })
    .select("id assigneeId assigneeIds")
    .lean()) as unknown as { id: string; assigneeId?: string; assigneeIds?: string[] }[];
  for (const row of rows) {
    const remaining = assigneesOf(row).filter((assignee) => assignee !== userId);
    if (remaining.length > 0) {
      await IssueModel.updateOne({ ...scope, id: row.id }, { $set: { assigneeIds: remaining, assigneeId: remaining[0] } });
      await recordAction(workspaceId, "Issue", row.id, "U", { id: row.id, assigneeIds: remaining, assigneeId: remaining[0] });
    } else {
      await IssueModel.updateOne({ ...scope, id: row.id }, { $unset: { assigneeIds: "", assigneeId: "" } });
      await recordAction(workspaceId, "Issue", row.id, "U", { id: row.id, assigneeIds: null, assigneeId: null });
    }
  }
}

/** Pulls one value out of an array field on every matching row, echoing the resulting full array per row (arrays are always sent whole, never diffed — matches every other array update in this codebase). */
async function cascadePullFromArray(
  workspaceId: string,
  model: { find: (f: object) => any; findOneAndUpdate: (f: object, u: object, o: object) => any },
  dependentModelName: ModelName,
  field: string,
  pullValue: string,
  scope: { workspaceId: string },
): Promise<void> {
  const rows = (await model.find({ ...scope, [field]: pullValue }).select("id").lean()) as Row[];
  for (const row of rows) {
    const updated = (await model
      .findOneAndUpdate({ ...scope, id: row.id }, { $pull: { [field]: pullValue } }, { new: true })
      .select(field)
      .lean()) as Record<string, string[]> | null;
    await recordAction(workspaceId, dependentModelName, row.id, "U", {
      id: row.id,
      [field]: updated?.[field] ?? [],
    });
  }
}

/**
 * frontend/BACKEND_API.md §4.0: "Referential integrity ... Not enforced anywhere on the client
 * ... The server must keep these consistent," and its own worked example for `delete` — "If you
 * delete a Project, emit the Issue updates that clear projectId yourself." §10 items 34/35 say the
 * same for the conformance checklist — every dependent change must be *emitted* (a live SyncAction),
 * not just applied silently in Mongo, or connected clients never see it. Runs after the row itself
 * is gone (docs/IMPLEMENTATION_PLAN.md Phase 15, task 1), scoped to relations actually reachable
 * through the app today (grep-audited every `enqueue("delete", ...)` call site in the frontend).
 * Models with no dependents (ProjectUpdate, Activity, Notification, Favorite, Invite, Initiative as
 * a *target*, WorkflowState, which no real UI delete path reaches) fall through the default.
 */
export async function cascadeDelete(modelName: ModelName, id: string, workspaceId: string): Promise<void> {
  const scope = { workspaceId };
  switch (modelName) {
    case "Project": {
      const milestones = await MilestoneModel.find({ ...scope, projectId: id }).select("id").lean<Row[]>();
      for (const m of milestones) {
        await cascadeDelete("Milestone", m.id, workspaceId); // clears Issue.milestoneId first
        await MilestoneModel.deleteOne({ ...scope, id: m.id });
        await recordAction(workspaceId, "Milestone", m.id, "D", undefined);
      }
      // Phases are part of the project and go with it (each clearing its own issue links and tasks first).
      const phases = await ProjectPhaseModel.find({ ...scope, projectId: id }).select("id").lean<Row[]>();
      for (const phase of phases) {
        await cascadeDelete("ProjectPhase", phase.id, workspaceId);
        await ProjectPhaseModel.deleteOne({ ...scope, id: phase.id });
        await recordAction(workspaceId, "ProjectPhase", phase.id, "D", undefined, { existing: { id: phase.id, projectId: id } });
      }
      // Every task on the project, directly or through a phase, carries its projectId.
      await cascadeDeleteRows(workspaceId, TaskModel, "Task", { projectId: id }, scope);
      // Its uploaded files go with it, bytes included.
      const files = await ProjectFileModel.find({ ...scope, projectId: id }).select("storagePath").lean<{ storagePath?: string }[]>();
      await cascadeDeleteRows(workspaceId, ProjectFileModel, "ProjectFile", { projectId: id }, scope);
      await removeProjectFileBlobs(files);
      await cascadeDeleteRows(workspaceId, ProjectUpdateModel, "ProjectUpdate", { projectId: id }, scope);
      await cascadeDeleteRows(workspaceId, ActivityModel, "Activity", { projectId: id }, scope);
      await cascadeDeleteRows(workspaceId, FavoriteModel, "Favorite", { entityType: "project", entityId: id }, scope);
      await cascadeClearField(workspaceId, IssueModel, "Issue", "projectId", id, scope);
      await cascadePullFromArray(workspaceId, InitiativeModel, "Initiative", "projectIds", id, scope);
      return;
    }
    case "Milestone": {
      await cascadeClearField(workspaceId, IssueModel, "Issue", "milestoneId", id, scope);
      return;
    }
    case "ProjectPhase": {
      await cascadeClearField(workspaceId, IssueModel, "Issue", "phaseId", id, scope);
      await cascadeDeleteRows(workspaceId, TaskModel, "Task", { entityType: "phase", entityId: id }, scope);
      return;
    }
    case "Task": {
      // Subtasks keep existing as tasks of their own.
      await cascadeClearField(workspaceId, TaskModel, "Task", "parentTaskId", id, scope);
      return;
    }
    case "Label": {
      await cascadePullFromArray(workspaceId, IssueModel, "Issue", "labelIds", id, scope);
      await cascadePullFromArray(workspaceId, ProjectModel, "Project", "labelIds", id, scope);
      return;
    }
    case "Issue": {
      await cascadeDeleteRows(workspaceId, CommentModel, "Comment", { issueId: id }, scope);
      await cascadeDeleteRows(workspaceId, ActivityModel, "Activity", { issueId: id }, scope);
      await cascadeDeleteRows(workspaceId, NotificationModel, "Notification", { issueId: id }, scope);
      await cascadeDeleteRows(workspaceId, FavoriteModel, "Favorite", { entityType: "issue", entityId: id }, scope);
      await cascadeClearField(workspaceId, IssueModel, "Issue", "parentId", id, scope);
      return;
    }
    /**
     * Deleting a team deletes its work: every issue in the team, and every project that belongs to
     * this team alone, each through its own cascade. A project shared with other teams stays with
     * them, minus this team. Its statuses, cycles, team labels, transition and chat routing rules and
     * team-scoped grants go with it. It takes the workspace-wide `team:delete` grant (registry.ts),
     * not team:manage, because it removes this much work.
     */
    case "Team": {
      const issues = await IssueModel.find({ ...scope, teamId: id }).lean<(Row & Record<string, unknown>)[]>();
      for (const issue of issues) {
        await IssueModel.deleteOne({ ...scope, id: issue.id });
        await cascadeDelete("Issue", issue.id, workspaceId);
        await recordAction(workspaceId, "Issue", issue.id, "D", undefined, { existing: issue });
      }
      const projects = await ProjectModel.find({ ...scope, teamIds: id }).lean<(Row & { teamIds?: string[] } & Record<string, unknown>)[]>();
      for (const project of projects) {
        if ((project.teamIds ?? []).some((teamId) => teamId !== id)) continue; // shared: unlinked below
        await ProjectModel.deleteOne({ ...scope, id: project.id });
        await cascadeDelete("Project", project.id, workspaceId);
        await recordAction(workspaceId, "Project", project.id, "D", undefined, { existing: project });
      }
      await cascadePullFromArray(workspaceId, ProjectModel, "Project", "teamIds", id, scope);
      const labels = await LabelModel.find({ ...scope, teamId: id }).select("id").lean<Row[]>();
      for (const label of labels) {
        await LabelModel.deleteOne({ ...scope, id: label.id });
        await cascadeDelete("Label", label.id, workspaceId);
        await recordAction(workspaceId, "Label", label.id, "D", undefined);
      }
      await cascadeDeleteRows(workspaceId, CycleModel, "Cycle", { teamId: id }, scope);
      await cascadeDeleteRows(workspaceId, WorkflowStateModel, "WorkflowState", { teamId: id }, scope);
      await cascadeDeleteRows(workspaceId, FavoriteModel, "Favorite", { entityType: "team", entityId: id }, scope);
      // Server-internal rows: nothing to sync, but they must not point at a team that no longer exists.
      await WorkflowTransitionRuleModel.deleteMany({ workspaceId, teamId: id });
      await IntegrationRuleModel.deleteMany({ workspaceId, teamId: id });
      await RoleAssignmentModel.deleteMany({ workspaceId, scopeTeamId: id });
      await AttributeAssignmentModel.deleteMany({ workspaceId, scopeTeamId: id });
      return;
    }
    case "User": {
      await cascadeRemoveAssignee(workspaceId, id, scope);
      // Their tasks stay, unassigned; they stop watching others'.
      await cascadeClearField(workspaceId, TaskModel, "Task", "assigneeId", id, scope);
      await cascadePullFromArray(workspaceId, TaskModel, "Task", "watcherIds", id, scope);
      await cascadeClearField(workspaceId, ProjectPhaseModel, "ProjectPhase", "ownerId", id, scope);
      await cascadePullFromArray(workspaceId, IssueModel, "Issue", "subscriberIds", id, scope);
      await cascadeClearField(workspaceId, ProjectModel, "Project", "leadId", id, scope);
      await cascadePullFromArray(workspaceId, ProjectModel, "Project", "memberIds", id, scope);
      await cascadePullFromArray(workspaceId, TeamModel, "Team", "memberIds", id, scope);
      await cascadeClearField(workspaceId, InitiativeModel, "Initiative", "ownerId", id, scope);
      await cascadeDeleteRows(workspaceId, NotificationModel, "Notification", { userId: id }, scope);
      await cascadeDeleteRows(workspaceId, FavoriteModel, "Favorite", { userId: id }, scope);
      // Server-internal, non-wire consistency — not part of the 18-model contract, but a genuine
      // security gap otherwise: `requireAuth` (modules/auth/middleware.ts) only checks
      // `Session.revokedAt`, never that the `User` row still exists, so without this a deleted
      // user's live access/refresh tokens keep working until they naturally expire.
      await revokeAllSessions(id, "user_deleted");
      await AuthCredentialModel.deleteOne({ userId: id });
      await WorkspaceMembershipModel.deleteMany({ workspaceId, userId: id });
      await RoleAssignmentModel.deleteMany({ workspaceId, userId: id });
      await AttributeAssignmentModel.deleteMany({ workspaceId, userId: id });
      return;
    }
    default:
      return;
  }
}
