import { createHash } from "node:crypto";
import { TeamModel } from "../../modules/teams";
import { ProjectModel } from "../../modules/projects";
import { WorkspaceSettingsModel } from "../../modules/workspaces/settingsModel";
import { AttributeAssignmentModel } from "./attributeAssignmentModel";
import { getEffectiveAttributes, type EffectiveAttribute } from "./can";
import { RoleAssignmentModel } from "./roleAssignmentModel";

/**
 * Phase 19 - project-level access. Resolves, for one user in one workspace, WHICH projects and
 * teams they may read, plus a fingerprint that changes whenever that answer (or anything that
 * feeds it) changes. Everything is computed live from the database - no caching - so an admin's
 * change takes effect on the next read, bootstrap or stream tick.
 *
 * When the workspace has not switched project access on (`WorkspaceSettings.projectAccessEnforced`)
 * the context is "open": everybody reads everything, as before Phase 19.
 */
export interface AccessContext {
  /** True when this context reads everything (an admin, the service identity, or enforcement off). */
  seeAll: boolean;
  /** Whether project-level access is switched on for the workspace at all. */
  enforced: boolean;
  /** Projects the user holds any project role on. */
  projectIds: Set<string>;
  /** Teams the user belongs to, plus teams with no member list (open to everyone). */
  memberTeamIds: Set<string>;
  /** `memberTeamIds` plus the teams of every visible project, so an issue's workflow states resolve. */
  visibleTeamIds: Set<string>;
  /** Changes whenever the above, or the user's grants, change. Constant "open" while not enforced. */
  fingerprint: string;
}

const OPEN_FINGERPRINT = "open";

/** An access context that reads everything - the MCP service identity and similar server-side callers. */
export function fullAccess(): AccessContext {
  return {
    seeAll: true,
    enforced: false,
    projectIds: new Set(),
    memberTeamIds: new Set(),
    visibleTeamIds: new Set(),
    fingerprint: OPEN_FINGERPRINT,
  };
}

export async function isProjectAccessEnforced(workspaceId: string): Promise<boolean> {
  const settings = await WorkspaceSettingsModel.findOne({ workspaceId }).lean<{
    projectAccessEnforced?: boolean;
  } | null>();
  return settings?.projectAccessEnforced === true;
}

function holdsSeeAll(attributes: EffectiveAttribute[]): boolean {
  return attributes.some(
    (a) => a.key === "workspace:see_all" && a.scopeTeamId === undefined && a.scopeProjectId === undefined,
  );
}

export async function getAccessContext(userId: string, workspaceId: string): Promise<AccessContext> {
  if (!(await isProjectAccessEnforced(workspaceId))) return fullAccess();

  const attributes = await getEffectiveAttributes(userId, workspaceId);
  if (holdsSeeAll(attributes)) {
    return { ...fullAccess(), enforced: true, fingerprint: "all" };
  }

  // Any role assignment scoped to a project makes the project visible - even a role granting
  // nothing - so this reads the assignments themselves, not the attributes they resolve to.
  const [roleAssignments, directAssignments, ownTeams] = await Promise.all([
    RoleAssignmentModel.find({ userId, workspaceId }).lean<{ scopeProjectId?: string; scopeTeamId?: string }[]>(),
    AttributeAssignmentModel.find({ userId, workspaceId }).lean<{ scopeProjectId?: string; scopeTeamId?: string }[]>(),
    TeamModel.find({
      workspaceId,
      $or: [{ memberIds: userId }, { memberIds: { $exists: false } }],
    })
      .select("id")
      .lean<{ id: string }[]>(),
  ]);

  const projectIds = new Set<string>();
  const memberTeamIds = new Set<string>(ownTeams.map((t) => t.id));
  for (const a of [...roleAssignments, ...directAssignments]) {
    if (a.scopeProjectId) projectIds.add(a.scopeProjectId);
    if (a.scopeTeamId) memberTeamIds.add(a.scopeTeamId);
  }

  const visibleTeamIds = new Set(memberTeamIds);
  if (projectIds.size > 0) {
    const projects = await ProjectModel.find({ workspaceId, id: { $in: [...projectIds] } })
      .select("teamIds")
      .lean<{ teamIds?: string[] }[]>();
    for (const p of projects) for (const t of p.teamIds ?? []) visibleTeamIds.add(t);
  }

  const fingerprint = createHash("sha1")
    .update(
      JSON.stringify({
        p: [...projectIds].sort(),
        t: [...memberTeamIds].sort(),
        v: [...visibleTeamIds].sort(),
        g: attributes.map((a) => `${a.key}|${a.scopeTeamId ?? ""}|${a.scopeProjectId ?? ""}`).sort(),
      }),
    )
    .digest("hex")
    .slice(0, 16);

  return { seeAll: false, enforced: true, projectIds, memberTeamIds, visibleTeamIds, fingerprint };
}
