import { Types } from "mongoose";
import {
  PROJECT_MANAGER_ROLE,
  RoleAssignmentModel,
  RoleModel,
  ensureSystemRolesForWorkspace,
  getEffectiveAttributes,
} from "../../core/authz";
import { BadRequestError, NotFoundError } from "../../core/errors";
import { recordAction } from "../../core/sync-engine/recordAction";
import { ProjectModel } from "../projects";
import { TeamModel } from "../teams";
import { UserModel } from "../users";

export interface ProjectRoleView {
  id: string;
  name: string;
  description?: string;
  isSystem: boolean;
  attributes: string[];
}

export interface ProjectPerson {
  userId: string;
  roleId: string;
  roleName: string;
  assignedAt?: string;
}

export async function listProjectRoles(workspaceId: string): Promise<ProjectRoleView[]> {
  await ensureSystemRolesForWorkspace(workspaceId);
  const roles = await RoleModel.find({ workspaceId, kind: "project" })
    .populate<{ attributeIds: { key: string }[] }>("attributeIds", "key")
    .lean();
  return roles.map((r) => ({
    id: String(r._id),
    name: r.name,
    description: r.description ?? undefined,
    isSystem: r.isSystem,
    attributes: r.attributeIds.map((a) => a.key),
  }));
}

async function requireProject(workspaceId: string, projectId: string) {
  const project = await ProjectModel.findOne({ workspaceId, id: projectId }).lean<{
    id: string;
    leadId?: string;
    memberIds?: string[];
    teamIds?: string[];
  } | null>();
  if (!project) throw new NotFoundError("Project not found");
  return project;
}

export async function listProjectPeople(workspaceId: string, projectId: string): Promise<ProjectPerson[]> {
  await requireProject(workspaceId, projectId);
  const assignments = await RoleAssignmentModel.find({ workspaceId, scopeProjectId: projectId }).lean();
  const roles = await RoleModel.find({ _id: { $in: assignments.map((a) => a.roleId) }, kind: "project" }).lean();
  const roleById = new Map(roles.map((r) => [String(r._id), r]));
  return assignments.flatMap((a) => {
    const role = roleById.get(String(a.roleId));
    return role
      ? [{ userId: a.userId, roleId: String(role._id), roleName: role.name, assignedAt: a.assignedAt?.toISOString() }]
      : [];
  });
}

/**
 * Keeps the wire-visible `Project.leadId` / `Project.memberIds` consistent with the project's roles
 * and tells connected clients (as a normal Project update, which the stream scopes per subscriber).
 */
async function syncProjectPeopleFields(workspaceId: string, projectId: string): Promise<void> {
  const project = await requireProject(workspaceId, projectId);
  const people = await listProjectPeople(workspaceId, projectId);
  const memberIds = [...new Set(people.map((p) => p.userId))];
  const manager = people.find((p) => p.roleName === PROJECT_MANAGER_ROLE);
  const leadStillValid = project.leadId !== undefined && memberIds.includes(project.leadId);
  const leadId = leadStillValid ? project.leadId : manager?.userId;

  const set: Record<string, unknown> = { memberIds };
  const unset: Record<string, ""> = {};
  if (leadId !== undefined) set.leadId = leadId;
  else if (project.leadId !== undefined) unset.leadId = "";
  await ProjectModel.updateOne(
    { workspaceId, id: projectId },
    { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) },
  );
  await recordAction(
    workspaceId,
    "Project",
    projectId,
    "U",
    { id: projectId, memberIds, ...(leadId !== undefined ? { leadId } : { leadId: null }) } as Record<string, unknown> & { id: string },
    { existing: project as unknown as Record<string, unknown> },
  );
}

export async function setProjectPerson(
  workspaceId: string,
  projectId: string,
  userId: string,
  roleId: string,
  assignedBy: string,
): Promise<ProjectPerson[]> {
  await requireProject(workspaceId, projectId);
  if (!(await UserModel.exists({ workspaceId, id: userId }))) throw new NotFoundError("User not found");
  if (!Types.ObjectId.isValid(roleId)) throw new BadRequestError("Unknown project role");
  const role = await RoleModel.findOne({ _id: roleId, workspaceId, kind: "project" }).lean();
  if (!role) throw new BadRequestError("Unknown project role");

  // One project role per person per project: replace whatever they held.
  const projectRoleIds = (await RoleModel.find({ workspaceId, kind: "project" }).select("_id").lean()).map((r) => r._id);
  await RoleAssignmentModel.deleteMany({ workspaceId, userId, scopeProjectId: projectId, roleId: { $in: projectRoleIds } });
  await RoleAssignmentModel.create({ workspaceId, userId, roleId: role._id, scopeProjectId: projectId, assignedBy });
  await syncProjectPeopleFields(workspaceId, projectId);
  return listProjectPeople(workspaceId, projectId);
}

export async function removeProjectPerson(
  workspaceId: string,
  projectId: string,
  userId: string,
): Promise<ProjectPerson[]> {
  await requireProject(workspaceId, projectId);
  const projectRoleIds = (await RoleModel.find({ workspaceId, kind: "project" }).select("_id").lean()).map((r) => r._id);
  await RoleAssignmentModel.deleteMany({ workspaceId, userId, scopeProjectId: projectId, roleId: { $in: projectRoleIds } });
  await syncProjectPeopleFields(workspaceId, projectId);
  return listProjectPeople(workspaceId, projectId);
}

export interface MemberAccess {
  userId: string;
  role: string;
  seeAll: boolean;
  permissions: { key: string }[];
  teams: { id: string; name: string; key: string; member: boolean; openToEveryone: boolean }[];
  projects: { id: string; name: string; roleId: string | null; roleName: string | null }[];
}

export async function getMemberAccess(workspaceId: string, userId: string): Promise<MemberAccess> {
  const user = await UserModel.findOne({ workspaceId, id: userId }).lean<{ id: string; role?: string } | null>();
  if (!user) throw new NotFoundError("User not found");
  const [effective, teams, projects, assignments] = await Promise.all([
    getEffectiveAttributes(userId, workspaceId),
    TeamModel.find({ workspaceId }).lean<{ id: string; name: string; key: string; memberIds?: string[] }[]>(),
    ProjectModel.find({ workspaceId }).lean<{ id: string; name: string }[]>(),
    RoleAssignmentModel.find({ workspaceId, userId, scopeProjectId: { $exists: true } }).lean(),
  ]);
  const roles = await RoleModel.find({ _id: { $in: assignments.map((a) => a.roleId) } }).lean();
  const roleById = new Map(roles.map((r) => [String(r._id), r]));
  const roleFor = new Map(assignments.map((a) => [a.scopeProjectId as string, roleById.get(String(a.roleId))]));
  const unscoped = effective.filter((a) => a.scopeProjectId === undefined && a.scopeTeamId === undefined);
  return {
    userId,
    role: user.role ?? "member",
    seeAll: unscoped.some((a) => a.key === "workspace:see_all"),
    permissions: [...new Set(unscoped.map((a) => a.key))].map((key) => ({ key })),
    teams: teams.map((t) => ({
      id: t.id,
      name: t.name,
      key: t.key,
      member: t.memberIds === undefined ? true : t.memberIds.includes(userId),
      openToEveryone: t.memberIds === undefined,
    })),
    projects: projects.map((p) => {
      const role = roleFor.get(p.id);
      return { id: p.id, name: p.name, roleId: role ? String(role._id) : null, roleName: role?.name ?? null };
    }),
  };
}

/** Sets which teams (with an explicit member list) a person belongs to. Open teams are left alone. */
export async function setMemberTeams(workspaceId: string, userId: string, teamIds: string[]): Promise<MemberAccess> {
  if (!(await UserModel.exists({ workspaceId, id: userId }))) throw new NotFoundError("User not found");
  const teams = await TeamModel.find({ workspaceId }).lean<{ id: string; memberIds?: string[] }[]>();
  for (const team of teams) {
    if (team.memberIds === undefined) continue;
    const isMember = team.memberIds.includes(userId);
    const shouldBe = teamIds.includes(team.id);
    if (isMember === shouldBe) continue;
    const memberIds = shouldBe ? [...team.memberIds, userId] : team.memberIds.filter((m) => m !== userId);
    await TeamModel.updateOne({ workspaceId, id: team.id }, { $set: { memberIds } });
    await recordAction(workspaceId, "Team", team.id, "U", { id: team.id, memberIds }, { existing: team as Record<string, unknown> });
  }
  return getMemberAccess(workspaceId, userId);
}

/**
 * Idempotent backfill, run at server start: every project lead and listed member that has no
 * project role yet gets one (leads -> Project manager, members -> Project member). Existing
 * assignments are never changed, so re-running it - or running it after an admin has set people up -
 * is harmless.
 */
export async function backfillProjectRoles(workspaceId: string): Promise<number> {
  await ensureSystemRolesForWorkspace(workspaceId);
  const roles = await RoleModel.find({ workspaceId, kind: "project", isSystem: true }).lean();
  const manager = roles.find((r) => r.name === PROJECT_MANAGER_ROLE);
  const member = roles.find((r) => r.name === "Project member");
  if (!manager || !member) return 0;

  const projectRoleIds = roles.map((r) => r._id);
  const projects = await ProjectModel.find({ workspaceId }).lean<{ id: string; leadId?: string; memberIds?: string[] }[]>();
  let created = 0;
  for (const project of projects) {
    const held = new Set(
      (
        await RoleAssignmentModel.find({ workspaceId, scopeProjectId: project.id, roleId: { $in: projectRoleIds } })
          .select("userId")
          .lean<{ userId: string }[]>()
      ).map((a) => a.userId),
    );
    const wanted: [string, typeof manager][] = [];
    if (project.leadId) wanted.push([project.leadId, manager]);
    for (const id of project.memberIds ?? []) wanted.push([id, member]);
    for (const [userId, role] of wanted) {
      if (held.has(userId)) continue;
      if (!(await UserModel.exists({ workspaceId, id: userId }))) continue;
      await RoleAssignmentModel.create({ workspaceId, userId, roleId: role._id, scopeProjectId: project.id, assignedBy: "backfill" });
      held.add(userId);
      created++;
    }
  }
  return created;
}

/**
 * After a Project is created or has its `memberIds`/`leadId` edited through the normal sync path
 * (the member picker), brings project roles in step: listed people without a project role become
 * Project members (the lead a Project manager), and - on an edit that touched the people - people no
 * longer listed lose their project role. `keepUserId` (the actor) is never stripped, so editing a
 * project's people can't lock yourself out of it.
 */
export async function reconcileProjectRolesFromFields(
  workspaceId: string,
  projectId: string,
  opts: { removeUnlisted: boolean; keepUserId: string; assignedBy: string },
): Promise<void> {
  await ensureSystemRolesForWorkspace(workspaceId);
  const project = await ProjectModel.findOne({ workspaceId, id: projectId }).lean<{ leadId?: string; memberIds?: string[] } | null>();
  if (!project) return;
  const roles = await RoleModel.find({ workspaceId, kind: "project", isSystem: true }).lean();
  const manager = roles.find((r) => r.name === PROJECT_MANAGER_ROLE);
  const member = roles.find((r) => r.name === "Project member");
  if (!manager || !member) return;

  const listed = new Set([...(project.memberIds ?? []), ...(project.leadId ? [project.leadId] : [])]);
  const projectRoleIds = (await RoleModel.find({ workspaceId, kind: "project" }).select("_id").lean()).map((r) => r._id);
  const held = await RoleAssignmentModel.find({ workspaceId, scopeProjectId: projectId, roleId: { $in: projectRoleIds } })
    .select("userId")
    .lean<{ userId: string }[]>();
  const heldIds = new Set(held.map((h) => h.userId));

  for (const userId of listed) {
    if (heldIds.has(userId)) continue;
    if (!(await UserModel.exists({ workspaceId, id: userId }))) continue;
    const role = userId === project.leadId ? manager : member;
    await RoleAssignmentModel.create({ workspaceId, userId, roleId: role._id, scopeProjectId: projectId, assignedBy: opts.assignedBy });
  }
  if (opts.removeUnlisted) {
    const stale = [...heldIds].filter((id) => !listed.has(id) && id !== opts.keepUserId);
    if (stale.length) {
      await RoleAssignmentModel.deleteMany({
        workspaceId,
        scopeProjectId: projectId,
        userId: { $in: stale },
        roleId: { $in: projectRoleIds },
      });
    }
  }
}
