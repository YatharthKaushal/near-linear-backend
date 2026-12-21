/**
 * Lenient name-resolution rules (frontend/BACKEND_API.md §11.5), ported from
 * frontend/src/server/mcp/tools.ts against this backend's real MongoDB collections instead of the
 * reference's single in-memory `ServerSyncStore`. Every resolver is scoped to one `workspaceId` —
 * unlike the reference (one global store), this backend is multi-workspace; see pipeline.ts's doc
 * comment in the integrations module for why MCP tool calls resolve to the sole demo workspace the
 * same way `emailPasswordAuth.signup` and Phase 12's webhook fallback already do.
 */

import { IssueModel } from "../issues";
import { assigneesOf } from "../issues/model";
import { LabelModel } from "../labels";
import { ProjectModel } from "../projects";
import { TeamModel } from "../teams";
import { UserModel } from "../users";
import { WorkflowStateModel } from "../workflow-states";

/** A failure the caller can act on ("no team matches 'foo'") — surfaces as an `isError` tool result, never a crash. */
export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolError";
  }
}

export function norm(value: string): string {
  return value.trim().toLowerCase();
}

interface TeamDoc {
  id: string;
  key: string;
  name: string;
  sortOrder: number;
  issueCounter: number;
}

/** Team by key ("TRENDZO"), name ("Trendzo"), id, or unique prefix. */
export async function resolveTeam(workspaceId: string, hint: string): Promise<TeamDoc> {
  const all = await TeamModel.find({ workspaceId }).lean<TeamDoc[]>();
  if (all.length === 0) throw new ToolError("This workspace has no teams yet");
  const needle = norm(hint);
  const found =
    all.find((team) => norm(team.key) === needle) ??
    all.find((team) => norm(team.name) === needle) ??
    all.find((team) => team.id === hint) ??
    all.find((team) => norm(team.name).startsWith(needle)) ??
    all.find((team) => norm(team.key).startsWith(needle));
  if (!found) {
    const known = all.map((team) => `${team.key} (${team.name})`).join(", ");
    throw new ToolError(`No team matches "${hint}". Known teams: ${known}`);
  }
  return found;
}

interface StateDoc {
  id: string;
  name: string;
  category: string;
  position: number;
}

export async function statesForTeam(workspaceId: string, teamId: string): Promise<StateDoc[]> {
  return WorkflowStateModel.find({ workspaceId, teamId })
    .sort({ position: 1 })
    .lean<StateDoc[]>();
}

const STATE_CATEGORIES = ["triage", "backlog", "unstarted", "started", "completed", "canceled"];

export function isStateCategory(value: string): boolean {
  return STATE_CATEGORIES.includes(value);
}

/** Workflow state by name ("In Progress"), category ("started") or id. */
export async function resolveState(workspaceId: string, teamId: string, hint: string): Promise<StateDoc> {
  const states = await statesForTeam(workspaceId, teamId);
  if (states.length === 0) throw new ToolError("That team has no workflow states");
  const needle = norm(hint);
  const found =
    states.find((state) => norm(state.name) === needle) ??
    states.find((state) => state.id === hint) ??
    (isStateCategory(needle) ? states.find((state) => state.category === needle) : undefined) ??
    states.find((state) => norm(state.name).startsWith(needle));
  if (!found) {
    const known = states.map((state) => `${state.name} (${state.category})`).join(", ");
    throw new ToolError(`No state matches "${hint}". Team states: ${known}`);
  }
  return found;
}

/** The state a new issue lands in: first backlog-category state, else the first state. */
export async function defaultStateFor(workspaceId: string, teamId: string): Promise<StateDoc> {
  const states = await statesForTeam(workspaceId, teamId);
  const state = states.find((s) => s.category === "backlog") ?? states[0];
  if (!state) throw new ToolError("That team has no workflow states");
  return state;
}

/** Insert above the state's current top row (ascending sortOrder). */
export async function topSortOrder(workspaceId: string, stateId: string): Promise<number> {
  const top = await IssueModel.findOne({ workspaceId, stateId })
    .sort({ sortOrder: 1 })
    .lean<{ sortOrder: number } | null>();
  return top ? top.sortOrder - 1 : 1000;
}

/**
 * Last-resort substring matches must be unambiguous: silently taking the first of several would
 * assign work to / file it under the wrong person or project. Zero matches fall through to the
 * caller's own "no match" error.
 */
function uniqueMatch<T>(matches: T[], hint: string, noun: string, label: (item: T) => string): T | undefined {
  if (matches.length <= 1) return matches[0];
  throw new ToolError(
    `"${hint}" matches several ${noun}s (${matches.map(label).join(", ")}). Be more specific.`,
  );
}

interface UserDoc {
  id: string;
  email: string;
  name: string;
  displayName: string;
  initials: string;
}

/** User by id, email, name, displayName, initials, or a substring of any. */
export async function resolveUser(workspaceId: string, hint: string): Promise<UserDoc> {
  const all = await UserModel.find({ workspaceId }).lean<UserDoc[]>();
  if (all.length === 0) throw new ToolError("This workspace has no members yet");
  const needle = norm(hint);
  const found =
    all.find((user) => user.id === hint) ??
    all.find((user) => norm(user.email) === needle) ??
    all.find((user) => norm(user.name) === needle) ??
    all.find((user) => norm(user.displayName) === needle) ??
    all.find((user) => norm(user.initials) === needle) ??
    uniqueMatch(
      all.filter((user) => norm(user.displayName).includes(needle) || norm(user.email).includes(needle)),
      hint,
      "member",
      (user) => user.email,
    );
  if (!found) {
    const known = all.map((user) => user.displayName).join(", ");
    throw new ToolError(`No member matches "${hint}". Members: ${known}`);
  }
  return found;
}

interface ProjectDoc {
  id: string;
  slug: string;
  name: string;
}

/** Project by id, slug, exact name, or a name substring. */
export async function resolveProject(workspaceId: string, hint: string): Promise<ProjectDoc> {
  const all = await ProjectModel.find({ workspaceId }).lean<ProjectDoc[]>();
  if (all.length === 0) throw new ToolError("This workspace has no projects yet");
  const needle = norm(hint);
  const found =
    all.find((project) => project.id === hint) ??
    all.find((project) => project.slug === hint) ??
    all.find((project) => norm(project.name) === needle) ??
    uniqueMatch(
      all.filter((project) => norm(project.name).includes(needle)),
      hint,
      "project",
      (project) => project.name,
    );
  if (!found) throw new ToolError(`No project matches "${hint}"`);
  return found;
}

/** Labels by name or id, scoped to the team's labels plus workspace-wide labels. */
export async function resolveLabels(
  workspaceId: string,
  teamId: string,
  hints: readonly string[],
): Promise<{ ids: string[]; missing: string[] }> {
  const candidates = await LabelModel.find({
    workspaceId,
    isGroup: { $ne: true },
    $or: [{ teamId: { $exists: false } }, { teamId }],
  }).lean<{ id: string; name: string }[]>();

  const ids: string[] = [];
  const missing: string[] = [];
  for (const hint of hints) {
    const needle = norm(hint);
    const found = candidates.find((l) => l.id === hint) ?? candidates.find((l) => norm(l.name) === needle);
    if (!found) missing.push(hint);
    else if (!ids.includes(found.id)) ids.push(found.id);
  }
  return { ids, missing };
}

const PRIORITY_WORDS: Record<string, number> = {
  none: 0,
  "no priority": 0,
  urgent: 1,
  critical: 1,
  p0: 1,
  high: 2,
  p1: 2,
  medium: 3,
  normal: 3,
  p2: 3,
  low: 4,
  p3: 4,
};

export const PRIORITY_LABELS: Record<number, string> = {
  0: "No priority",
  1: "Urgent",
  2: "High",
  3: "Medium",
  4: "Low",
};

/** Accepts 0-4 or a word ("urgent", "high", "p2"). */
export function resolvePriority(input: number | string): number {
  if (typeof input === "number") {
    if (input === 0 || input === 1 || input === 2 || input === 3 || input === 4) return input;
    throw new ToolError(`Priority must be 0–4, got ${input}`);
  }
  const needle = norm(input);
  const numeric = Number(needle);
  if (needle !== "" && Number.isInteger(numeric)) return resolvePriority(numeric);
  const word = PRIORITY_WORDS[needle];
  if (word === undefined) {
    throw new ToolError(`Unknown priority "${input}". Use 0–4 or urgent/high/medium/low/none`);
  }
  return word;
}

export async function stateName(workspaceId: string, stateId: string): Promise<string> {
  const state = await WorkflowStateModel.findOne({ workspaceId, id: stateId }).lean<{ name: string } | null>();
  return state?.name ?? "Unknown state";
}

export async function userName(workspaceId: string, userId: string | undefined): Promise<string> {
  if (userId === undefined) return "Unassigned";
  const user = await UserModel.findOne({ workspaceId, id: userId }).lean<{ displayName: string } | null>();
  return user?.displayName ?? userId;
}

export function bullets(lines: readonly string[], empty: string): string {
  return lines.length === 0 ? empty : lines.map((line) => `- ${line}`).join("\n");
}

/** Everyone on an issue, by name ("Unassigned" when nobody is). */
export async function userNames(
  workspaceId: string,
  issue: { assigneeId?: string; assigneeIds?: string[] },
): Promise<string> {
  const ids = assigneesOf(issue);
  if (ids.length === 0) return "Unassigned";
  return (await Promise.all(ids.map((id) => userName(workspaceId, id)))).join(", ");
}
