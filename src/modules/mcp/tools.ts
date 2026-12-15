/**
 * The original MCP tools (docs/IMPLEMENTATION_PLAN.md Phase 13, frontend/BACKEND_API.md §11.5) were ported
 * from frontend/src/server/mcp/tools.ts against this backend's real MongoDB collections instead of
 * the reference's in-memory `ServerSyncStore`, and through this backend's real
 * `applyTransactionBatch` (Phase 6) for every write instead of a bespoke in-memory `applyMutation`.
 *
 * Two things Phase 10/Phase 9 already give this backend that the reference has to do by hand:
 *   - `update_issue` only ever submits the Issue's changed fields — Phase 10's `issueAfterApply`
 *     hook generates the stateChanged/priorityChanged/assigneeChanged/projectChanged Activity rows
 *     automatically. `create_issue`/`create_project` still pair their own
 *     `Activity{type:"created"}` transaction — Phase 10 never auto-generates that one (the browser
 *     client is expected to send it itself, same as it always has).
 *   - `create_project` never computes its own slug — Phase 9's `projectBeforeApply` hook mints
 *     `name-slug-<12hex>` when the client omits one, so this just omits it.
 */

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { applyTransactionBatch } from "../../core/sync-engine/applyTransactionBatch";
import type { TransactionData } from "../../core/sync-engine/wireTypes";
import { CommentModel } from "../comments";
import { IssueModel } from "../issues";
import { LabelModel } from "../labels";
import { ProjectModel } from "../projects";
import { TeamModel } from "../teams";
import { WorkflowStateModel } from "../workflow-states";
import {
  DEFAULT_TEAM_COLOR,
  DEFAULT_TEAM_ICON,
  DEFAULT_TEAM_STATES,
  deriveWorkspaceTeamKey,
} from "../workspaces/defaultTeam";
import { toolDoc } from "./catalogue";
import {
  PRIORITY_LABELS,
  ToolError,
  bullets,
  defaultStateFor,
  isStateCategory,
  norm,
  resolveActor,
  resolveLabels,
  resolvePriority,
  resolveProject,
  resolveState,
  resolveTeam,
  resolveUser,
  stateName,
  statesForTeam,
  topSortOrder,
  userName,
} from "./resolvers";

export interface ToolContext {
  actor?: { id: string; displayName: string };
  workspaceId: string;
}

export interface ToolDefinition {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: Record<string, z.ZodTypeAny>;
  run(rawArgs: unknown, ctx: ToolContext): Promise<string>;
}

function defineTool<S extends Record<string, z.ZodTypeAny>>(def: {
  name: string;
  inputSchema: S;
  run: (args: z.infer<z.ZodObject<S>>, ctx: ToolContext) => Promise<string>;
}): ToolDefinition {
  const schema = z.object(def.inputSchema);
  const doc = toolDoc(def.name);
  return {
    name: def.name,
    title: doc.title,
    description: doc.description,
    inputSchema: def.inputSchema,
    async run(rawArgs, ctx) {
      const parsed = schema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        const detail = parsed.error.issues
          .map((issue) => {
            const path = issue.path.join(".");
            return path === "" ? issue.message : `${path}: ${issue.message}`;
          })
          .join("; ");
        throw new ToolError(`Invalid arguments for ${def.name} — ${detail}`);
      }
      return def.run(parsed.data, ctx);
    },
  };
}

/* ---------- shared field schemas ---------- */

const teamField = z.string().min(1).describe('Team key ("TRENDZO"), name ("Trendzo") or id');
const priorityField = z.union([z.number().int(), z.string()]).describe("0–4 or urgent/high/medium/low/none");
const limitField = z.number().int().min(1).max(200).optional().describe("Max rows to return (default 50)");
const DEFAULT_LIMIT = 50;

/* ---------- human-readable rendering (tool results are prose, not JSON) ---------- */

interface IssueDoc {
  id: string;
  identifier: string;
  title: string;
  stateId: string;
  priority: number;
  assigneeId?: string;
  creatorId: string;
  teamId: string;
  projectId?: string;
  labelIds: string[];
  description?: string;
  createdAt: string;
  updatedAt: string;
}

async function describeIssue(workspaceId: string, issue: IssueDoc): Promise<string> {
  const parts = [
    issue.identifier,
    issue.title,
    `[${await stateName(workspaceId, issue.stateId)}]`,
    PRIORITY_LABELS[issue.priority],
    await userName(workspaceId, issue.assigneeId),
  ];
  if (issue.projectId !== undefined) {
    const project = await ProjectModel.findOne({ workspaceId, id: issue.projectId }).lean<{ name: string } | null>();
    parts.push(`project: ${project?.name ?? "unknown"}`);
  }
  return parts.join(" · ");
}

function findByIdentifier(workspaceId: string, identifier: string) {
  // Case-insensitive per frontend/src/lib/data/store.ts:issueByIdentifier — the same collation the
  // schema's unique index uses (schemaHelpers.ts's issueSchema.index).
  return IssueModel.findOne({ workspaceId, identifier }).collation({ locale: "en", strength: 2 });
}

/* ================================================================
 * The catalogue
 * ================================================================ */

const listTeamsTool = defineTool({
  name: "list_teams",
  inputSchema: {},
  async run(_args, ctx) {
    const teams = await TeamModel.find({ workspaceId: ctx.workspaceId })
      .sort({ sortOrder: 1 })
      .lean<{ id: string; key: string; name: string }[]>();
    const lines = await Promise.all(
      teams.map(async (team) => {
        const count = await IssueModel.countDocuments({ workspaceId: ctx.workspaceId, teamId: team.id });
        const states = await statesForTeam(ctx.workspaceId, team.id);
        const stateNames = states.map((s) => s.name).join(", ");
        return `${team.key} · ${team.name} · ${count} issues · states: ${stateNames === "" ? "none" : stateNames}`;
      }),
    );
    return bullets(lines, "This workspace has no teams yet.");
  },
});

const createTeamTool = defineTool({
  name: "create_team",
  inputSchema: {
    name: z.string().min(1).max(100).describe("Team name"),
    key: z.string().min(2).max(5).optional().describe("Unique 2–5 character key, e.g. TECH. Omit to derive from name."),
    description: z.string().max(1000).optional().describe("Optional team description"),
  },
  async run(args, ctx) {
    const name = args.name.trim();
    if (!name) throw new ToolError("Team name cannot be blank");
    const key = (args.key ?? deriveWorkspaceTeamKey(name)).trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9]{1,4}$/.test(key)) {
      throw new ToolError("Team key must be 2–5 letters/numbers and start with a letter");
    }

    const existing = await TeamModel.find({ workspaceId: ctx.workspaceId })
      .lean<{ key: string; name: string; sortOrder: number }[]>();
    if (existing.some((team) => norm(team.key) === norm(key))) {
      throw new ToolError(`Team key ${key} is already in use. Choose another key or use list_teams.`);
    }
    if (existing.some((team) => norm(team.name) === norm(name))) {
      throw new ToolError(`A team named "${name}" already exists. Use list_teams instead.`);
    }

    const actor = ctx.actor ?? await resolveActor(ctx.workspaceId);
    const sortOrder = existing.reduce((max, team) => Math.max(max, team.sortOrder), -1) + 1;
    const teamId = randomUUID();
    const now = new Date().toISOString();
    const stateIds = DEFAULT_TEAM_STATES.map(() => randomUUID());
    const transactions: TransactionData[] = [
      {
        id: randomUUID(),
        kind: "create",
        modelName: "Team",
        modelId: teamId,
        payload: {
          id: teamId,
          key,
          name,
          icon: DEFAULT_TEAM_ICON,
          color: DEFAULT_TEAM_COLOR,
          sortOrder,
          cyclesEnabled: false,
          triageEnabled: false,
          issueCounter: 1,
          memberIds: [actor.id],
          ...(args.description?.trim() ? { description: args.description.trim() } : {}),
        },
        batchIndex: 0,
        createdAt: now,
        status: "executing",
      },
      ...DEFAULT_TEAM_STATES.map((seed, index): TransactionData => ({
        id: randomUUID(),
        kind: "create",
        modelName: "WorkflowState",
        modelId: stateIds[index]!,
        payload: {
          id: stateIds[index]!,
          teamId,
          name: seed.name,
          color: seed.color,
          category: seed.category,
          position: seed.position,
        },
        batchIndex: index + 1,
        createdAt: now,
        status: "executing",
      })),
    ];
    const result = await applyTransactionBatch({ userId: actor.id, workspaceId: ctx.workspaceId }, transactions, { stopOnFailure: true });
    if (!result.ok) {
      const [reason] = Object.values(result.rejected ?? {});
      throw new ToolError(reason ?? "Could not create the team");
    }
    return `Created team "${name}" (${key}) with ${DEFAULT_TEAM_STATES.length} workflow states. Team id: ${teamId}`;
  },
});

const listProjectsTool = defineTool({
  name: "list_projects",
  inputSchema: {
    team: teamField.optional(),
    status: z
      .enum(["backlog", "planned", "started", "completed", "canceled"])
      .optional()
      .describe("Filter by project status category"),
    limit: limitField,
  },
  async run(args, ctx) {
    let teamId: string | undefined;
    if (args.team !== undefined) teamId = (await resolveTeam(ctx.workspaceId, args.team)).id;

    let projects = await ProjectModel.find({ workspaceId: ctx.workspaceId })
      .sort({ sortOrder: 1 })
      .lean<{ id: string; name: string; statusCategory: string; health: string; leadId?: string; teamIds: string[] }[]>();
    if (teamId !== undefined) projects = projects.filter((p) => p.teamIds.includes(teamId!));
    if (args.status !== undefined) projects = projects.filter((p) => p.statusCategory === args.status);

    const limit = args.limit ?? DEFAULT_LIMIT;
    const lines = await Promise.all(
      projects.slice(0, limit).map(async (project) => {
        const count = await IssueModel.countDocuments({ workspaceId: ctx.workspaceId, projectId: project.id });
        const lead = await userName(ctx.workspaceId, project.leadId);
        return `${project.name} · ${project.statusCategory} · health ${project.health} · lead ${lead} · ${count} issues`;
      }),
    );
    return bullets(lines, "No projects match that filter.");
  },
});

const listIssuesTool = defineTool({
  name: "list_issues",
  inputSchema: {
    team: teamField.optional(),
    state: z
      .string()
      .min(1)
      .optional()
      .describe('Workflow state name ("In Progress") or category (triage/backlog/unstarted/started/completed/canceled)'),
    assignee: z.string().min(1).optional().describe("Member name, email or id"),
    project: z.string().min(1).optional().describe("Project name, slug or id"),
    limit: limitField,
  },
  async run(args, ctx) {
    const query: Record<string, unknown> = { workspaceId: ctx.workspaceId, archivedAt: { $exists: false } };

    if (args.team !== undefined) query.teamId = (await resolveTeam(ctx.workspaceId, args.team)).id;
    if (args.state !== undefined) {
      const needle = norm(args.state);
      let ids: string[];
      if (isStateCategory(needle)) {
        const states = await WorkflowStateModel.find({ workspaceId: ctx.workspaceId, category: needle }).lean<
          { id: string }[]
        >();
        ids = states.map((s) => s.id);
      } else {
        const states = await WorkflowStateModel.find({ workspaceId: ctx.workspaceId }).lean<
          { id: string; name: string }[]
        >();
        const matched = states.filter((s) => norm(s.name) === needle);
        if (matched.length === 0) {
          throw new ToolError(`No workflow state matches "${args.state}" (try a name or a category)`);
        }
        ids = matched.map((s) => s.id);
      }
      query.stateId = { $in: ids };
    }
    if (args.assignee !== undefined) query.assigneeId = (await resolveUser(ctx.workspaceId, args.assignee)).id;
    if (args.project !== undefined) query.projectId = (await resolveProject(ctx.workspaceId, args.project)).id;

    const all = await IssueModel.find(query).lean<IssueDoc[]>();
    const limit = args.limit ?? DEFAULT_LIMIT;
    const sorted = all.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const lines = await Promise.all(sorted.slice(0, limit).map((issue) => describeIssue(ctx.workspaceId, issue)));
    const header =
      sorted.length > limit
        ? `${sorted.length} issues match; showing the first ${limit}.\n`
        : `${sorted.length} issue${sorted.length === 1 ? "" : "s"} match.\n`;
    return sorted.length === 0 ? "No issues match that filter." : header + bullets(lines, "");
  },
});

const getIssueTool = defineTool({
  name: "get_issue",
  inputSchema: {
    identifier: z.string().min(1).describe('Issue identifier, e.g. "TRENDZO-37"'),
  },
  async run(args, ctx) {
    const issue = await findByIdentifier(ctx.workspaceId, args.identifier).lean<IssueDoc | null>();
    if (!issue) throw new ToolError(`No issue with identifier "${args.identifier}"`);

    const labels =
      issue.labelIds.length > 0
        ? await LabelModel.find({ workspaceId: ctx.workspaceId, id: { $in: issue.labelIds } }).lean<
            { name: string }[]
          >()
        : [];
    const commentCount = await CommentModel.countDocuments({ workspaceId: ctx.workspaceId, issueId: issue.id });
    const team = await TeamModel.findOne({ workspaceId: ctx.workspaceId, id: issue.teamId }).lean<
      { name: string } | null
    >();
    const project =
      issue.projectId !== undefined
        ? await ProjectModel.findOne({ workspaceId: ctx.workspaceId, id: issue.projectId }).lean<
            { name: string } | null
          >()
        : undefined;

    const lines = [
      `${issue.identifier} — ${issue.title}`,
      `Team: ${team?.name ?? issue.teamId}`,
      `State: ${await stateName(ctx.workspaceId, issue.stateId)}`,
      `Priority: ${PRIORITY_LABELS[issue.priority]}`,
      `Assignee: ${await userName(ctx.workspaceId, issue.assigneeId)}`,
      `Creator: ${await userName(ctx.workspaceId, issue.creatorId)}`,
      `Labels: ${labels.length > 0 ? labels.map((l) => l.name).join(", ") : "none"}`,
      `Project: ${issue.projectId !== undefined ? (project?.name ?? "unknown") : "none"}`,
      `Created: ${issue.createdAt}`,
      `Updated: ${issue.updatedAt}`,
      `Comments: ${commentCount}`,
      "",
      issue.description !== undefined && issue.description !== "" ? issue.description : "(no description)",
    ];
    return lines.join("\n");
  },
});

const searchIssuesTool = defineTool({
  name: "search_issues",
  inputSchema: {
    query: z.string().min(1).describe("Text to look for in title or description"),
    team: teamField.optional(),
    limit: limitField,
  },
  async run(args, ctx) {
    const needle = norm(args.query);
    const query: Record<string, unknown> = { workspaceId: ctx.workspaceId, archivedAt: { $exists: false } };
    if (args.team !== undefined) query.teamId = (await resolveTeam(ctx.workspaceId, args.team)).id;

    const issues = await IssueModel.find(query).lean<IssueDoc[]>();
    const scored = issues
      .map((issue) => {
        const inTitle = norm(issue.title).includes(needle);
        const inBody = (issue.description ?? "").toLowerCase().includes(needle);
        return { issue, score: inTitle ? 2 : inBody ? 1 : 0 };
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || b.issue.updatedAt.localeCompare(a.issue.updatedAt));

    if (scored.length === 0) return `No issues match "${args.query}".`;
    const limit = args.limit ?? DEFAULT_LIMIT;
    const lines = await Promise.all(scored.slice(0, limit).map((entry) => describeIssue(ctx.workspaceId, entry.issue)));
    return `${scored.length} match${scored.length === 1 ? "" : "es"} for "${args.query}".\n${bullets(lines, "")}`;
  },
});

const createIssueTool = defineTool({
  name: "create_issue",
  inputSchema: {
    team: teamField,
    title: z.string().min(1).max(400).describe("Issue title"),
    description: z.string().optional().describe("Markdown body"),
    priority: priorityField.optional(),
    assignee: z.string().min(1).optional().describe("Member name, email or id"),
    project: z.string().min(1).optional().describe("Project name, slug or id"),
    labels: z.array(z.string().min(1)).optional().describe("Label names; unknown names are reported back, not invented"),
    state: z
      .string()
      .min(1)
      .optional()
      .describe("Workflow state name or category (default: the team's backlog state)"),
  },
  async run(args, ctx) {
    const team = await resolveTeam(ctx.workspaceId, args.team);
    const actor = ctx.actor ?? await resolveActor(ctx.workspaceId);
    const state =
      args.state !== undefined
        ? await resolveState(ctx.workspaceId, team.id, args.state)
        : await defaultStateFor(ctx.workspaceId, team.id);
    const assignee = args.assignee !== undefined ? await resolveUser(ctx.workspaceId, args.assignee) : undefined;
    const project = args.project !== undefined ? await resolveProject(ctx.workspaceId, args.project) : undefined;
    const labels = await resolveLabels(ctx.workspaceId, team.id, args.labels ?? []);
    const sortOrder = await topSortOrder(ctx.workspaceId, state.id);
    const priority = args.priority !== undefined ? resolvePriority(args.priority) : 0;

    const issueId = randomUUID();
    const activityId = randomUUID();
    const now = new Date().toISOString();

    const transactions: TransactionData[] = [
      {
        id: randomUUID(),
        kind: "create",
        modelName: "Issue",
        modelId: issueId,
        payload: {
          id: issueId,
          identifier: "PENDING-0", // reallocated by Phase 8's issueBeforeApply regardless
          number: 0,
          teamId: team.id,
          title: args.title.trim(),
          ...(args.description !== undefined ? { description: args.description } : {}),
          stateId: state.id,
          priority,
          creatorId: actor.id, // overwritten by identityFields regardless — required by the zod schema first
          ...(assignee !== undefined ? { assigneeId: assignee.id } : {}),
          ...(project !== undefined ? { projectId: project.id } : {}),
          labelIds: labels.ids,
          subscriberIds: [actor.id],
          sortOrder,
          createdAt: now,
          updatedAt: now,
        },
        batchIndex: 0,
        createdAt: now,
        status: "executing",
      },
      {
        id: randomUUID(),
        kind: "create",
        modelName: "Activity",
        modelId: activityId,
        payload: { id: activityId, issueId, actorId: actor.id, type: "created", createdAt: now },
        batchIndex: 1,
        createdAt: now,
        status: "executing",
      },
    ];

    const result = await applyTransactionBatch({ userId: actor.id, workspaceId: ctx.workspaceId }, transactions, { stopOnFailure: true });
    if (!result.ok) {
      const [reason] = Object.values(result.rejected ?? {});
      throw new ToolError(reason ?? "Could not create the issue");
    }
    const created = await IssueModel.findOne({ workspaceId: ctx.workspaceId, id: issueId }).lean<IssueDoc | null>();
    if (!created) throw new ToolError("Could not create the issue");

    const notes: string[] = [];
    if (assignee !== undefined) notes.push(`assigned to ${assignee.displayName}`);
    if (project !== undefined) notes.push(`in project ${project.name}`);
    if (labels.ids.length > 0) notes.push(`${labels.ids.length} label(s)`);
    if (labels.missing.length > 0) notes.push(`unknown labels ignored: ${labels.missing.join(", ")}`);

    return [
      `Created ${created.identifier} — ${created.title}`,
      `State ${state.name} · ${PRIORITY_LABELS[priority]}${notes.length > 0 ? ` · ${notes.join(" · ")}` : ""}`,
    ].join("\n");
  },
});

const updateIssueTool = defineTool({
  name: "update_issue",
  inputSchema: {
    identifier: z.string().min(1).describe('Issue identifier, e.g. "TRENDZO-37"'),
    state: z.string().min(1).optional().describe("Workflow state name or category"),
    priority: priorityField.optional(),
    assignee: z.string().min(1).optional().describe('Member name/email/id, or "none" to unassign'),
    title: z.string().min(1).max(400).optional(),
    description: z.string().optional(),
    project: z.string().min(1).optional().describe('Project name/slug/id, or "none" to detach'),
  },
  async run(args, ctx) {
    const issue = await findByIdentifier(ctx.workspaceId, args.identifier).lean<IssueDoc | null>();
    if (!issue) throw new ToolError(`No issue with identifier "${args.identifier}"`);

    const actor = ctx.actor ?? await resolveActor(ctx.workspaceId);
    const changes: Record<string, unknown> = {};
    const notes: string[] = [];

    if (args.state !== undefined) {
      const next = await resolveState(ctx.workspaceId, issue.teamId, args.state);
      if (next.id !== issue.stateId) {
        const previous = await stateName(ctx.workspaceId, issue.stateId);
        changes.stateId = next.id;
        notes.push(`state ${previous} → ${next.name}`);
      }
    }
    if (args.priority !== undefined) {
      const next = resolvePriority(args.priority);
      if (next !== issue.priority) {
        changes.priority = next;
        notes.push(`priority ${PRIORITY_LABELS[issue.priority]} → ${PRIORITY_LABELS[next]}`);
      }
    }
    if (args.assignee !== undefined) {
      if (norm(args.assignee) === "none") {
        if (issue.assigneeId !== undefined) {
          changes.assigneeId = null; // wire null clears a field (§5.4)
          notes.push("unassigned");
        }
      } else {
        const user = await resolveUser(ctx.workspaceId, args.assignee);
        if (user.id !== issue.assigneeId) {
          changes.assigneeId = user.id;
          notes.push(`assignee → ${user.displayName}`);
        }
      }
    }
    if (args.title !== undefined && args.title.trim() !== issue.title) {
      changes.title = args.title.trim();
      notes.push("title updated");
    }
    if (args.description !== undefined && args.description !== issue.description) {
      changes.description = args.description;
      notes.push("description updated");
    }
    if (args.project !== undefined) {
      if (norm(args.project) === "none") {
        if (issue.projectId !== undefined) {
          changes.projectId = null;
          notes.push("removed from its project");
        }
      } else {
        const project = await resolveProject(ctx.workspaceId, args.project);
        if (project.id !== issue.projectId) {
          changes.projectId = project.id;
          notes.push(`project → ${project.name}`);
        }
      }
    }

    if (notes.length === 0) {
      return `${issue.identifier} already matches those values — nothing changed.`;
    }

    const now = new Date().toISOString();
    changes.updatedAt = now;

    // Only the changed fields ride out — Phase 10's issueAfterApply hook diffs this same payload
    // against the pre-update row and generates the matching Activity rows itself.
    const transactions: TransactionData[] = [
      {
        id: randomUUID(),
        kind: "update",
        modelName: "Issue",
        modelId: issue.id,
        payload: changes,
        batchIndex: 0,
        createdAt: now,
        status: "executing",
      },
    ];
    const result = await applyTransactionBatch({ userId: actor.id, workspaceId: ctx.workspaceId }, transactions, { stopOnFailure: true });
    if (!result.ok) {
      const [reason] = Object.values(result.rejected ?? {});
      throw new ToolError(reason ?? "Could not update the issue");
    }

    return `Updated ${issue.identifier} — ${issue.title}\n${notes.map((note) => `- ${note}`).join("\n")}`;
  },
});

const addCommentTool = defineTool({
  name: "add_comment",
  inputSchema: {
    identifier: z.string().min(1).describe('Issue identifier, e.g. "TRENDZO-37"'),
    body: z.string().min(1).describe("Comment text (markdown)"),
    author: z.string().min(1).optional().describe("Legacy shared connector only. Omit for personal connections."),
  },
  async run(args, ctx) {
    const issue = await findByIdentifier(ctx.workspaceId, args.identifier).lean<IssueDoc | null>();
    if (!issue) throw new ToolError(`No issue with identifier "${args.identifier}"`);

    if (ctx.actor && args.author !== undefined) throw new ToolError("Omit author. Comments use your PMS account.");
    const author = ctx.actor ?? (args.author !== undefined ? await resolveUser(ctx.workspaceId, args.author) : await resolveActor(ctx.workspaceId));
    const now = new Date().toISOString();
    const commentId = randomUUID();

    const transactions: TransactionData[] = [
      {
        id: randomUUID(),
        kind: "create",
        modelName: "Comment",
        modelId: commentId,
        payload: { id: commentId, issueId: issue.id, authorId: author.id, body: args.body, createdAt: now, updatedAt: now },
        batchIndex: 0,
        createdAt: now,
        status: "executing",
      },
      {
        id: randomUUID(),
        kind: "update",
        modelName: "Issue",
        modelId: issue.id,
        payload: { updatedAt: now },
        batchIndex: 1,
        createdAt: now,
        status: "executing",
      },
    ];
    // A guest may comment without permission to edit the parent issue.
    if (ctx.actor) transactions.splice(1);
    // Phase 10's commentAfterApply hook generates the "commented" Activity itself.
    const result = await applyTransactionBatch({ userId: author.id, workspaceId: ctx.workspaceId }, transactions, { stopOnFailure: true });
    if (!result.ok) {
      const [reason] = Object.values(result.rejected ?? {});
      throw new ToolError(reason ?? "Could not add the comment");
    }

    const preview = args.body.length > 80 ? `${args.body.slice(0, 80)}…` : args.body;
    return `Commented on ${issue.identifier} as ${author.displayName}: "${preview}"`;
  },
});

const createProjectTool = defineTool({
  name: "create_project",
  inputSchema: {
    name: z.string().min(1).max(200).describe("Project name"),
    teams: z.array(teamField).optional().describe("Team keys/names the project belongs to"),
    summary: z.string().optional().describe("One-line summary shown in tables"),
    description: z.string().optional().describe("Markdown overview"),
    lead: z.string().min(1).optional().describe("Member name, email or id"),
    priority: priorityField.optional(),
    status: z
      .enum(["backlog", "planned", "started", "completed", "canceled"])
      .optional()
      .describe("Status category (default: backlog)"),
    targetDate: z.string().optional().describe("ISO date, e.g. 2026-09-30"),
  },
  async run(args, ctx) {
    const teams = await Promise.all((args.teams ?? []).map((hint) => resolveTeam(ctx.workspaceId, hint)));
    const lead = args.lead !== undefined ? await resolveUser(ctx.workspaceId, args.lead) : undefined;
    const actor = ctx.actor ?? await resolveActor(ctx.workspaceId);

    const projectId = randomUUID();
    const activityId = randomUUID();
    const now = new Date().toISOString();
    const priority = args.priority !== undefined ? resolvePriority(args.priority) : 0;
    const [top] = await ProjectModel.find({ workspaceId: ctx.workspaceId })
      .sort({ sortOrder: -1 })
      .limit(1)
      .lean<{ sortOrder: number }[]>();
    const sortOrder = (top?.sortOrder ?? 0) + 100;

    const transactions: TransactionData[] = [
      {
        id: randomUUID(),
        kind: "create",
        modelName: "Project",
        modelId: projectId,
        payload: {
          id: projectId,
          // `slug` deliberately omitted — Phase 9's projectBeforeApply mints "name-slug-<12hex>".
          name: args.name.trim(),
          color: "#6e79d6",
          ...(args.summary !== undefined && args.summary !== "" ? { summary: args.summary } : {}),
          ...(args.description !== undefined && args.description !== "" ? { description: args.description } : {}),
          statusCategory: args.status ?? "backlog",
          health: "noUpdate",
          priority,
          ...(lead !== undefined ? { leadId: lead.id } : {}),
          memberIds: lead !== undefined ? [lead.id] : [],
          teamIds: teams.map((team) => team.id),
          ...(args.targetDate !== undefined && args.targetDate !== "" ? { targetDate: args.targetDate } : {}),
          sortOrder,
          createdAt: now,
          updatedAt: now,
        },
        batchIndex: 0,
        createdAt: now,
        status: "executing",
      },
      {
        id: randomUUID(),
        kind: "create",
        modelName: "Activity",
        modelId: activityId,
        payload: { id: activityId, projectId, actorId: actor.id, type: "created", createdAt: now },
        batchIndex: 1,
        createdAt: now,
        status: "executing",
      },
    ];

    const result = await applyTransactionBatch({ userId: actor.id, workspaceId: ctx.workspaceId }, transactions, { stopOnFailure: true });
    if (!result.ok) {
      const [reason] = Object.values(result.rejected ?? {});
      throw new ToolError(reason ?? "Could not create the project");
    }
    const created = await ProjectModel.findOne({ workspaceId: ctx.workspaceId, id: projectId }).lean<
      { name: string; statusCategory: string; slug: string } | null
    >();
    if (!created) throw new ToolError("Could not create the project");

    const teamNote = teams.length > 0 ? ` for ${teams.map((team) => team.key).join(", ")}` : "";
    return `Created project "${created.name}"${teamNote} · ${created.statusCategory} · lead ${lead?.displayName ?? "unassigned"}\nslug: ${created.slug}`;
  },
});

/** The catalogue, in the order `tools/list` reports it. */
export const TOOLS: readonly ToolDefinition[] = [
  listTeamsTool,
  createTeamTool,
  listProjectsTool,
  listIssuesTool,
  getIssueTool,
  searchIssuesTool,
  createIssueTool,
  updateIssueTool,
  addCommentTool,
  createProjectTool,
];

export function toolByName(name: string): ToolDefinition | undefined {
  return TOOLS.find((tool) => tool.name === name);
}

/** Run a tool. Returns the text payload plus whether it failed — mapped onto an MCP tool result. */
export async function runTool(
  name: string,
  args: unknown,
  ctx: ToolContext,
): Promise<{ text: string; isError: boolean }> {
  const tool = toolByName(name);
  if (!tool) return { text: `Unknown tool "${name}"`, isError: true };
  try {
    return { text: await tool.run(args, ctx), isError: false };
  } catch (error) {
    if (error instanceof ToolError) return { text: error.message, isError: true };
    return { text: "Internal error running MCP tool", isError: true };
  }
}
