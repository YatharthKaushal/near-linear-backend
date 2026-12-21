/**
 * Based on frontend/src/lib/mcp/catalogue.ts — tool names/titles/descriptions as data,
 * read by both the JSON-RPC transport (`tools/list`) and (per the reference) a settings page. This
 * backend has no such settings page yet, but keeping the catalogue as its own data module (rather
 * than inlining title/description into each tool definition) matches the reference's own reasoning
 * for the split, and costs nothing.
 */

export const MCP_SERVER_NAME = "synquic";
export const MCP_SERVER_VERSION = "1.0.0";
export const MCP_PROTOCOL_VERSION = "2025-06-18";
export const MCP_ENDPOINT_PATH = "/api/mcp";

export interface ToolDoc {
  name: string;
  title: string;
  description: string;
  writes: boolean;
}

export const TOOL_DOCS: readonly ToolDoc[] = [
  {
    name: "list_teams",
    title: "List teams",
    description:
      "List every team in the workspace with its key, issue count and workflow states. Start here when you do not know which team to file against.",
    writes: false,
  },
  {
    name: "create_team",
    title: "Create a team",
    description:
      "Create a team with six default workflow states so issues can be filed immediately. The key is 2–5 letters/numbers starting with a letter; omit it to derive one from the name. Requires team management permission.",
    writes: true,
  },
  {
    name: "update_team",
    title: "Update a team",
    description: "Rename a team or change its description. The team key never changes. Requires team management permission.",
    writes: true,
  },
  {
    name: "add_team_member",
    title: "Add a member to a team",
    description:
      "Add a workspace member to a team's member list. A team with no member list is open to everyone and cannot be added to. Requires team management permission.",
    writes: true,
  },
  {
    name: "remove_team_member",
    title: "Remove a member from a team",
    description: "Remove a member from a team's member list. Requires team management permission.",
    writes: true,
  },
  {
    name: "list_members",
    title: "List members",
    description:
      "List workspace members with email and role (optionally filtered by a name/email fragment). Use it to find who can be an assignee or project lead.",
    writes: false,
  },
  {
    name: "create_invite",
    title: "Invite a member",
    description:
      "Invite an email address to the workspace with a role (admin, member or guest). No email is sent: the result contains a shareable accept link, and the person can also simply sign up with that address. Requires invite management permission.",
    writes: true,
  },
  {
    name: "list_labels",
    title: "List labels",
    description: "List issue labels: workspace-wide ones plus those scoped to a team.",
    writes: false,
  },
  {
    name: "create_label",
    title: "Create a label",
    description: "Create an issue label, workspace-wide or scoped to one team. Requires team management permission.",
    writes: true,
  },
  {
    name: "list_projects",
    title: "List projects",
    description: "List projects, optionally only those a given team works on.",
    writes: false,
  },
  {
    name: "update_project",
    title: "Update a project",
    description:
      "Change a project's name, summary, description, status, health, priority, lead or dates. Only the fields you pass are touched.",
    writes: true,
  },
  {
    name: "list_issues",
    title: "List issues",
    description:
      "List issues filtered by team, workflow state or state category, assignee and project. Each line carries the identifier the other tools take.",
    writes: false,
  },
  {
    name: "get_issue",
    title: "Get an issue",
    description: "Fetch one issue by its identifier, with description, labels, project and comment count.",
    writes: false,
  },
  {
    name: "list_comments",
    title: "List comments on an issue",
    description: "Read the comments on an issue, oldest first, with author and timestamp.",
    writes: false,
  },
  {
    name: "search_issues",
    title: "Search issues",
    description: "Case-insensitive substring search over issue titles and descriptions. Title matches rank first.",
    writes: false,
  },
  {
    name: "create_issue",
    title: "Create an issue",
    description:
      "Create an issue on a team. The identifier is allocated from the team's counter and the issue lands at the top of the team's backlog state unless another state is named.",
    writes: true,
  },
  {
    name: "update_issue",
    title: "Update an issue",
    description:
      "Change an existing issue's state, priority, assignee, title, description, project, labels, due date or estimate. Only the fields you pass are touched.",
    writes: true,
  },
  {
    name: "add_comment",
    title: "Comment on an issue",
    description: "Append a comment to an issue and record it in the activity feed.",
    writes: true,
  },
  {
    name: "create_project",
    title: "Create a project",
    description: "Create a project and attach it to one or more teams. The slug matches the app's route shape so the returned link resolves.",
    writes: true,
  },
];

export function toolDoc(name: string): ToolDoc {
  const doc = TOOL_DOCS.find((entry) => entry.name === name);
  if (!doc) throw new Error(`No catalogue entry for MCP tool "${name}" (modules/mcp/catalogue.ts)`);
  return doc;
}
