/**
 * The fixed attribute vocabulary (docs/IMPLEMENTATION_PLAN.md Phase 5, task 2). Every key here
 * must correspond to a real `can()` check somewhere in the code — this list is not admin-editable
 * (§4.1); extend it as later phases add write paths that need finer authorization, not
 * speculatively ahead of need.
 */
export interface AttributeDefinition {
  key: string;
  name: string;
  description: string;
  scope: "workspace" | "team" | "project";
}

export const ATTRIBUTE_CATALOGUE: AttributeDefinition[] = [
  { key: "issue:create", name: "Create issues", description: "Create new issues in a team", scope: "team" },
  {
    key: "issue:update",
    name: "Update issues",
    description: "Edit any field on an existing issue",
    scope: "team",
  },
  {
    key: "issue:delete:own",
    name: "Delete own issues",
    description: "Delete issues this user created",
    scope: "team",
  },
  {
    key: "issue:delete:any",
    name: "Delete any issue",
    description: "Delete any issue regardless of who created it",
    scope: "team",
  },
  {
    key: "project:manage",
    name: "Manage projects",
    description: "Create, edit, and archive projects",
    scope: "team",
  },
  {
    key: "team:manage",
    name: "Manage teams",
    description: "Edit team settings, workflow states, and membership",
    scope: "team",
  },
  { key: "comment:create", name: "Comment", description: "Post comments on issues", scope: "team" },
  {
    key: "admin:users:manage",
    name: "Manage members",
    description: "Invite, remove, and change roles for workspace members",
    scope: "workspace",
  },
  {
    key: "admin:roles:manage",
    name: "Manage roles",
    description: "Create and edit custom roles and attribute assignments",
    scope: "workspace",
  },
  {
    key: "admin:invites:manage",
    name: "Manage invites",
    description: "Send and revoke workspace invites",
    scope: "workspace",
  },
  {
    key: "admin:integrations:manage",
    name: "Manage integrations",
    description: "Connect chat providers and configure their routing rules",
    scope: "workspace",
  },
  {
    key: "workspace:see_all",
    name: "See everything",
    description:
      "Read every project, team and issue in the workspace, whether or not you were put on it. Admins hold this.",
    scope: "workspace",
  },
  {
    key: "project:people:manage",
    name: "Manage project people",
    description: "Add people to a project, change their project role and remove them",
    scope: "project",
  },
];

export type SystemRoleName = "admin" | "member" | "guest";

/** Default attribute sets for the three seeded system roles (docs/IMPLEMENTATION_PLAN.md §4.1). */
export const SYSTEM_ROLE_ATTRIBUTES: Record<SystemRoleName, string[]> = {
  admin: ATTRIBUTE_CATALOGUE.map((a) => a.key),
  member: ["issue:create", "issue:update", "issue:delete:own", "comment:create"],
  guest: ["comment:create"],
};

/**
 * Built-in PROJECT roles (docs/IMPLEMENTATION_PLAN.md Phase 19). A project role is a Role with
 * `kind: "project"`, assigned to a user with `scopeProjectId` - holding any of them, even one that
 * grants nothing, makes that project visible to the holder.
 */
export const SYSTEM_PROJECT_ROLES: { name: string; description: string; attributes: string[] }[] = [
  {
    name: "Project manager",
    description: "Runs the project: edits its details, manages every issue and the project's people.",
    attributes: [
      "project:manage",
      "project:people:manage",
      "issue:create",
      "issue:update",
      "issue:delete:any",
      "issue:delete:own",
      "comment:create",
    ],
  },
  {
    name: "Project member",
    description: "Works on the project's issues.",
    attributes: ["issue:create", "issue:update", "issue:delete:own", "comment:create"],
  },
  {
    name: "Project viewer",
    description: "Can see the project and comment, but not change issues.",
    attributes: ["comment:create"],
  },
];

export const PROJECT_MANAGER_ROLE = "Project manager";
export const PROJECT_MEMBER_ROLE = "Project member";
