import type { AccessContext } from "../authz/access";
import { ProjectPhaseModel } from "../../modules/phases/model";
import { IssueModel } from "../../modules/issues";
import type { ModelName } from "./wireTypes";

/**
 * Phase 19 - where a row "sits" for read-scope purposes, and who may therefore read it.
 *
 * A placement says which project and/or team a row belongs to:
 *   - project-owned rows (Project, Milestone, ProjectUpdate, ProjectPhase, Task) sit in a project;
 *   - an Issue sits in its project, or - with none - in its team; Comments and issue Activity follow
 *     their issue, project Activity follows its project;
 *   - Team / WorkflowState / Cycle sit in a team and are readable by everyone who can see the team
 *     (`teamRow`), which is slightly wider than "belongs to it" - see `AccessContext.visibleTeamIds`.
 * Every other model has no placement and stays readable by everyone, exactly as before.
 */
export interface Placement {
  projectId?: string;
  teamId?: string;
  /** A team-owned row (Team, WorkflowState, Cycle) rather than an issue that merely has a team. */
  teamRow?: boolean;
}

type Row = Record<string, unknown>;
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

async function issuePlacement(workspaceId: string, issueId: unknown): Promise<Placement | null> {
  const id = str(issueId);
  if (!id) return null;
  const issue = await IssueModel.findOne({ workspaceId, id }).select("projectId teamId").lean<Row | null>();
  if (!issue) return null;
  return { projectId: str(issue.projectId), teamId: str(issue.teamId) };
}

export async function placementOf(workspaceId: string, modelName: ModelName, row: Row): Promise<Placement | null> {
  switch (modelName) {
    case "Project":
      return { projectId: str(row.id) };
    case "Milestone":
    case "ProjectUpdate":
    case "ProjectPhase":
    case "ProjectFile":
      return { projectId: str(row.projectId) };
    case "Task": {
      // A task sits in the project it is attached to, directly or through a phase. Once stored,
      // `projectId` is server-derived and authoritative (it survives the phase being deleted, which
      // matters for the delete event). Only a row that has none yet (a create, before the hook has
      // run) is worked out from its attachment, never from a client-supplied value.
      if (typeof row.projectId === "string" && row.projectId !== "") return { projectId: row.projectId };
      if (str(row.entityType) === "project") return { projectId: str(row.entityId) };
      if (str(row.entityType) === "phase") {
        const phase = await ProjectPhaseModel.findOne({ workspaceId, id: str(row.entityId) }).select("projectId").lean<Row | null>();
        return { projectId: str(phase?.projectId) };
      }
      return { projectId: str(row.projectId) };
    }
    case "Issue":
      return { projectId: str(row.projectId), teamId: str(row.teamId) };
    case "Comment":
      return issuePlacement(workspaceId, row.issueId);
    case "Activity": {
      if (str(row.issueId)) return issuePlacement(workspaceId, row.issueId);
      return { projectId: str(row.projectId) }; // neither id set = orphan, hidden from non-see-all
    }
    case "Team":
      return { teamId: str(row.id), teamRow: true };
    case "WorkflowState":
    case "Cycle":
      return { teamId: str(row.teamId), teamRow: true };
    default:
      return null;
  }
}

/** Whether `ctx` may read a row that sits at `placement`. `null` = unscoped = everyone. */
export function canSeePlacement(ctx: AccessContext, placement: Placement | null): boolean {
  if (ctx.seeAll || placement === null) return true;
  if (placement.projectId !== undefined) return ctx.projectIds.has(placement.projectId);
  if (placement.teamId !== undefined) {
    return placement.teamRow ? ctx.visibleTeamIds.has(placement.teamId) : ctx.memberTeamIds.has(placement.teamId);
  }
  // A scoped row with neither a project nor a team is an orphan; only see-all readers get it.
  return false;
}

/** Compact form stored on a SyncAction (`access` / `accessPrev`). */
export interface StoredPlacement {
  p?: string;
  t?: string;
  r?: 1;
}
export function toStored(placement: Placement | null): StoredPlacement | undefined {
  if (placement === null) return undefined;
  return {
    ...(placement.projectId !== undefined ? { p: placement.projectId } : {}),
    ...(placement.teamId !== undefined ? { t: placement.teamId } : {}),
    ...(placement.teamRow ? { r: 1 as const } : {}),
  };
}
export function fromStored(stored: StoredPlacement | undefined): Placement | null {
  if (stored === undefined) return null;
  return { projectId: stored.p, teamId: stored.t, teamRow: stored.r === 1 };
}

/**
 * The Mongo filter that selects the rows of `modelName` a context may read, for the bootstrap.
 * Returns `null` for "no restriction", `false` for "nothing at all".
 */
export async function readFilterFor(
  workspaceId: string,
  modelName: ModelName,
  ctx: AccessContext,
): Promise<Record<string, unknown> | null | false> {
  if (ctx.seeAll) return null;
  const projects = [...ctx.projectIds];
  const memberTeams = [...ctx.memberTeamIds];
  const visibleTeams = [...ctx.visibleTeamIds];

  const issueFilter = {
    $or: [{ projectId: { $in: projects } }, { projectId: { $in: [null] }, teamId: { $in: memberTeams } }],
  };

  switch (modelName) {
    case "Project":
      return { id: { $in: projects } };
    case "Milestone":
    case "ProjectUpdate":
    case "ProjectPhase":
    case "ProjectFile":
    case "Task":
      return { projectId: { $in: projects } };
    case "Issue":
      return issueFilter;
    case "Comment": {
      const ids = await IssueModel.find({ workspaceId, ...issueFilter }).distinct("id");
      return { issueId: { $in: ids } };
    }
    case "Activity": {
      const ids = await IssueModel.find({ workspaceId, ...issueFilter }).distinct("id");
      return { $or: [{ issueId: { $in: ids } }, { projectId: { $in: projects } }] };
    }
    case "Team":
      return { id: { $in: visibleTeams } };
    case "WorkflowState":
    case "Cycle":
      return { teamId: { $in: visibleTeams } };
    default:
      return null;
  }
}
