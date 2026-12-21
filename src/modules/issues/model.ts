import { model } from "mongoose";
import { wireSchema } from "../../core/sync-engine/schemaHelpers";
import { attachmentSchema, reactionSchema } from "../../core/sync-engine/sharedSchemas";

/**
 * frontend/BACKEND_API.md §4.5 — IssueData. `number`/`identifier` are guesses from the client;
 * Phase 8's create hook reallocates both from Team.issueCounter and echoes the corrected values.
 * `sortOrder` is fractional — never round it or treat it as an integer.
 */
const issueSchema = wireSchema({
  identifier: { type: String, required: true }, // "TRENDZO-37" — lookup is case-insensitive
  number: { type: Number, required: true },
  teamId: { type: String, required: true },
  title: { type: String, required: true },
  description: { type: String, required: false },
  stateId: { type: String, required: true },
  priority: { type: Number, enum: [0, 1, 2, 3, 4], required: true },
  assigneeId: { type: String, required: false }, // the first of assigneeIds
  assigneeIds: { type: [String], required: false, default: undefined }, // everyone on the issue; see assigneesOf
  creatorId: { type: String, required: true },
  labelIds: { type: [String], required: true }, // always present, may be []
  projectId: { type: String, required: false },
  milestoneId: { type: String, required: false },
  phaseId: { type: String, required: false }, // grouped under a ProjectPhase
  cycleId: { type: String, required: false },
  estimate: { type: Number, required: false },
  dueDate: { type: String, required: false },
  parentId: { type: String, required: false },
  subscriberIds: { type: [String], required: true }, // always present
  // `default: undefined` suppresses Mongoose's automatic `[]` default for array paths — an
  // absent optional array must stay absent on read (§4.0), not materialize as `[]`.
  reactions: { type: [reactionSchema], required: false, default: undefined }, // empty buckets are dropped, not stored
  attachments: { type: [attachmentSchema], required: false, default: undefined },
  sortOrder: { type: Number, required: true }, // fractional — never an integer
  createdAt: { type: String, required: true },
  updatedAt: { type: String, required: true },
  archivedAt: { type: String, required: false }, // presence = archived
});

// Case-insensitive per frontend/src/lib/data/store.ts:issueByIdentifier.
issueSchema.index(
  { workspaceId: 1, identifier: 1 },
  { unique: true, collation: { locale: "en", strength: 2 } },
);
issueSchema.index({ workspaceId: 1, teamId: 1, stateId: 1 });
issueSchema.index({ workspaceId: 1, parentId: 1 }); // Phase 8, task 5 — the sub-issues panel's query pattern

// Phase 14, task 4 (index review against real query patterns from Phases 7-10): {workspaceId,
// teamId, stateId} above can't serve a query on stateId alone (teamId is a "gap" a compound index
// can't skip over) — but issues/hooks.ts, modules/integrations/issueCreation.ts, and
// modules/mcp/resolvers.ts ALL query exactly `{workspaceId, stateId}` sorted by sortOrder on every
// single issue create (to insert at the top of its state), with no teamId in scope at that point.
// That's now three call sites hitting this shape on the hottest write path in the schema.
issueSchema.index({ workspaceId: 1, stateId: 1, sortOrder: 1 });
// My Issues (frontend) and the MCP list_issues/get_issue tools both filter/join on assignee.
issueSchema.index({ workspaceId: 1, assigneeId: 1 });
issueSchema.index({ workspaceId: 1, assigneeIds: 1 });
// Project overview issue counts (list_projects, get_issue's reverse project lookup) filter on this.
issueSchema.index({ workspaceId: 1, projectId: 1 });

export const IssueModel = model("Issue", issueSchema, "issues");

/**
 * Everyone on an issue. `assigneeIds` lists them and `assigneeId` is kept as the first, so code that
 * reads one assignee keeps working. A row without the list (written before it existed) has just its
 * `assigneeId`.
 */
export function assigneesOf(issue: { assigneeId?: unknown; assigneeIds?: unknown }): string[] {
  const ids = Array.isArray(issue.assigneeIds) ? (issue.assigneeIds as string[]) : [];
  if (ids.length > 0 && ids[0] === issue.assigneeId) return ids;
  return typeof issue.assigneeId === "string" ? [issue.assigneeId] : [];
}
