import { getEffectiveAttributes } from "../../core/authz";
import { REGISTRY, type ActorContext } from "../../core/sync-engine/registry";
import { checkAuthorized } from "../../core/sync-engine/authorization";
import type { ModelName } from "../../core/sync-engine/wireTypes";
import { TOOL_DOCS } from "./catalogue";

const mutations: Record<string, [ModelName, "create" | "update"]> = {
  create_team: ["Team", "create"],
  update_team: ["Team", "update"],
  add_team_member: ["Team", "update"],
  remove_team_member: ["Team", "update"],
  create_label: ["Label", "create"],
  create_invite: ["Invite", "create"],
  update_project: ["Project", "update"],
  create_project: ["Project", "create"],
  create_issue: ["Issue", "create"],
  update_issue: ["Issue", "update"],
  add_comment: ["Comment", "create"],
};

// Reads use the same membership gate as tools/call. Only issue payloads
// carry teamId/projectId in the sync engine's current authorization context.
export async function capabilities({ userId, workspaceId }: ActorContext) {
  const effectiveAttributes = await getEffectiveAttributes(userId, workspaceId);
  return [{ name: "list_workspaces", title: "List workspaces", writes: false }, ...TOOL_DOCS].map(
    ({ name, title, writes }) => {
      const row = { name, title };
      if (!writes) return { ...row, access: "Allowed", scope: name === "list_workspaces" ? "Active memberships" : "Workspace" };
      const operation = mutations[name];
      if (!operation) return { ...row, access: "Denied", scope: "Unavailable" };
      const [model, kind] = operation;
      const requirement = REGISTRY[model].authorizationFor(kind);
      const allowed = (resource: Record<string, unknown>) => checkAuthorized({
        requirement, kind, actorUserId: userId, modelId: "", resource, effectiveAttributes,
      });
      if (allowed({})) return { ...row, access: "Allowed", scope: "Workspace" };
      if (model === "Issue") {
        const matches = effectiveAttributes.filter(a =>
          allowed({ teamId: a.scopeTeamId, projectId: a.scopeProjectId }));
        if (matches.length) {
          const teams = matches.some(a => a.scopeTeamId);
          const projects = matches.some(a => a.scopeProjectId);
          return { ...row, access: "Restricted",
            scope: teams && projects ? "Specific teams and projects" : teams ? "Specific teams" : "Specific projects" };
        }
      }
      return { ...row, access: "Denied", scope: "No applicable permission" };
    });
}
