import { randomUUID } from "node:crypto";
import { can, getEffectiveAttributes } from "../../core/authz";
import { nextIssueNumber } from "../../core/sync-engine/counters";
import type { HookContext } from "../../core/sync-engine/registry";
import { TransactionRejected } from "../../core/sync-engine/transactionRejection";
import { ActivityModel } from "../activities";
import { LabelModel } from "../labels";
import { MilestoneModel } from "../milestones";
import { ProjectModel } from "../projects";
import { TeamModel } from "../teams";
import { UserModel } from "../users";
import { WorkflowStateModel, WorkflowTransitionRuleModel } from "../workflow-states";
import { IssueModel, assigneesOf } from "./model";

/** frontend/src/lib/data/types.ts:ATTACHMENT_INLINE_MAX_BYTES — enforced server-side too (Phase 8, task 6). */
const ATTACHMENT_INLINE_MAX_BYTES = 1_000_000;

/** frontend/src/server/mcp/tools.ts:PRIORITY_LABELS — the only existing human-readable mapping to port. */
const PRIORITY_LABELS: Record<number, string> = {
  0: "No priority",
  1: "Urgent",
  2: "High",
  3: "Medium",
  4: "Low",
};

/**
 * docs/IMPLEMENTATION_PLAN.md Phase 8's single Issue `beforeApply` hook — dispatches by kind
 * rather than the registry supporting multiple hooks per model, since only Issue needs more than
 * one concern right now (numbering on create, transitions + reactions/attachments hygiene on
 * both create and update).
 */
export async function issueBeforeApply(ctx: HookContext): Promise<void> {
  if (ctx.kind === "create") {
    await allocateIssueNumber(ctx);
  } else if (ctx.kind === "update") {
    await enforceWorkflowTransition(ctx);
  }

  if (ctx.kind === "create" || ctx.kind === "update") {
    syncAssignees(ctx);
    dropEmptyReactionBuckets(ctx);
    enforceAttachmentSizeLimit(ctx);
  }
}

/**
 * Phase 10, task 2: server-generated Activity rows for an Issue update — diffs `ctx.data` (the
 * changed fields only) against `ctx.existing` (the pre-update row; the DB write has already
 * landed by the time `afterApply` runs, so any milestone-completion recompute below sees this
 * issue's own new state). The only existing implementation of this from/to logic anywhere in the
 * codebase is `frontend/src/server/mcp/tools.ts`'s `update_issue` tool (the browser client never
 * wrote these 6 activity types itself) — ported here as faithfully as the different diff shape
 * (a payload of changed fields, not a full before/after pair of live rows) allows.
 */
export async function issueAfterApply(ctx: HookContext): Promise<void> {
  if (ctx.kind !== "update") return;
  const existing = ctx.existing;
  if (!existing) return;

  const now = new Date().toISOString();
  const activities: Record<string, unknown>[] = [];
  const workspaceId = ctx.actor.workspaceId;

  const pushActivity = (type: string, from: string | undefined, to: string | undefined): void => {
    activities.push({
      id: randomUUID(),
      workspaceId,
      issueId: ctx.modelId,
      actorId: ctx.actor.userId,
      type,
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
      createdAt: now,
    });
  };

  if (typeof ctx.data.stateId === "string" && ctx.data.stateId !== existing.stateId) {
    const oldStateId = existing.stateId as string | undefined;
    const [oldState, newState] = await Promise.all([
      oldStateId
        ? WorkflowStateModel.findOne({ workspaceId, id: oldStateId }).lean<{ name: string } | null>()
        : null,
      WorkflowStateModel.findOne({ workspaceId, id: ctx.data.stateId }).lean<{
        name: string;
        category: string;
      } | null>(),
    ]);
    pushActivity("stateChanged", oldState?.name, newState?.name);

    if (newState?.category === "completed") {
      const milestoneId = existing.milestoneId as string | undefined;
      if (milestoneId) await maybeEmitMilestoneCompleted(workspaceId, milestoneId, ctx.actor.userId, now, activities);
    }
  }

  if (typeof ctx.data.priority === "number" && ctx.data.priority !== existing.priority) {
    pushActivity(
      "priorityChanged",
      PRIORITY_LABELS[existing.priority as number],
      PRIORITY_LABELS[ctx.data.priority],
    );
  }

  if ("assigneeIds" in ctx.data || "assigneeId" in ctx.data) {
    const oldIds = assigneesOf(existing);
    const newIds = assigneesOf({
      assigneeId: ctx.data.assigneeId ?? undefined,
      assigneeIds: ctx.data.assigneeIds ?? undefined,
    });
    if (oldIds.join() !== newIds.join()) {
      const users = await UserModel.find({ workspaceId, id: { $in: [...oldIds, ...newIds] } }).lean<
        { id: string; displayName: string }[]
      >();
      const names = (ids: string[]): string | undefined =>
        ids.map((id) => users.find((u) => u.id === id)?.displayName ?? id).join(", ") || undefined;
      pushActivity("assigneeChanged", names(oldIds), names(newIds));
    }
  }

  if (Array.isArray(ctx.data.labelIds)) {
    const oldIds = Array.isArray(existing.labelIds) ? (existing.labelIds as string[]) : [];
    const newIds = ctx.data.labelIds as string[];
    const added = newIds.filter((id) => !oldIds.includes(id));
    const removed = oldIds.filter((id) => !newIds.includes(id));
    if (added.length > 0 || removed.length > 0) {
      const labels = await LabelModel.find({ workspaceId, id: { $in: [...added, ...removed] } }).lean<
        { id: string; name: string }[]
      >();
      const nameOf = (id: string) => labels.find((l) => l.id === id)?.name ?? id;
      for (const id of added) pushActivity("labelAdded", undefined, nameOf(id));
      for (const id of removed) pushActivity("labelRemoved", nameOf(id), undefined);
    }
  }

  if ("projectId" in ctx.data && ctx.data.projectId !== existing.projectId) {
    const oldId = existing.projectId as string | undefined;
    const newId = ctx.data.projectId as string | null;
    const [oldProject, newProject] = await Promise.all([
      oldId ? ProjectModel.findOne({ workspaceId, id: oldId }).lean<{ name: string } | null>() : null,
      newId ? ProjectModel.findOne({ workspaceId, id: newId }).lean<{ name: string } | null>() : null,
    ]);
    pushActivity("projectChanged", oldProject?.name, newProject?.name ?? undefined);
  }

  if (activities.length > 0) await ActivityModel.create(activities);
}

/**
 * `milestoneCompleted` has no writer anywhere in the existing codebase (browser client or MCP) to
 * port — `frontend/src/lib/data/store.ts` has no such trigger; milestone completion is instead a
 * *live-computed* percentage in `Insights.tsx`/`DetailsRail.tsx` ("all issues scoped to this
 * milestone are in the `completed` category"), never a stored flag. This mirrors that exact
 * definition: recomputed from sibling Issues whenever one of them just moved into the `completed`
 * category, firing only on the transition that makes the set 100% complete. Attaches to the
 * milestone's *project* (`projectId`, not `issueId`) — the one real consumer,
 * `ProjectActivityView.tsx`, filters Activity rows by `activity.projectId === project.id`.
 */
async function maybeEmitMilestoneCompleted(
  workspaceId: string,
  milestoneId: string,
  actorId: string,
  now: string,
  activities: Record<string, unknown>[],
): Promise<void> {
  const siblings = await IssueModel.find({ workspaceId, milestoneId }).lean<{ stateId: string }[]>();
  if (siblings.length === 0) return;

  const stateIds = [...new Set(siblings.map((s) => s.stateId))];
  const states = await WorkflowStateModel.find({ workspaceId, id: { $in: stateIds } }).lean<
    { id: string; category: string }[]
  >();
  const categoryOf = (id: string) => states.find((s) => s.id === id)?.category;
  const allCompleted = siblings.every((s) => categoryOf(s.stateId) === "completed");
  if (!allCompleted) return;

  const milestone = await MilestoneModel.findOne({ workspaceId, id: milestoneId }).lean<{
    name: string;
    projectId: string;
  } | null>();
  if (!milestone) return;

  activities.push({
    id: randomUUID(),
    workspaceId,
    projectId: milestone.projectId,
    actorId,
    type: "milestoneCompleted",
    to: milestone.name,
    createdAt: now,
  });
}

/**
 * Task 2: the client's `number`/`identifier` are documented guesses (frontend/BACKEND_API.md
 * §4.5) — always reallocate from the team's atomic counter and overwrite, regardless of what was
 * sent. The corrected values ride out in the same `I` delta automatically (applyTransactionBatch
 * broadcasts whatever's in `data` after every hook has run).
 */
async function allocateIssueNumber(ctx: HookContext): Promise<void> {
  const teamId = ctx.data.teamId;
  if (typeof teamId !== "string") {
    throw new TransactionRejected("Issue.teamId is required to allocate an issue number");
  }
  const team = await TeamModel.findOne({ workspaceId: ctx.actor.workspaceId, id: teamId }).lean<{
    key: string;
  } | null>();
  if (!team) {
    throw new TransactionRejected(`Unknown Team id "${teamId}" for Issue create`);
  }

  const number = await nextIssueNumber(ctx.actor.workspaceId, teamId);
  ctx.data.number = number;
  ctx.data.identifier = `${team.key}-${number}`;
}

/**
 * Task 4: opt-in, off by default. A team with zero configured rules behaves exactly like today's
 * fully-permissive frontend — any state to any state — so this only ever adds restriction, never
 * changes v1 behavior for a team nobody has configured.
 */
async function enforceWorkflowTransition(ctx: HookContext): Promise<void> {
  const newStateId = ctx.data.stateId;
  if (typeof newStateId !== "string") return; // this update doesn't touch stateId at all

  const existing = ctx.existing;
  if (!existing) return; // defensive; applyOneTransaction already guarantees this for update
  const oldStateId = existing.stateId as string | undefined;
  if (oldStateId === newStateId) return; // no-op

  const teamId = existing.teamId as string;
  const rules = await WorkflowTransitionRuleModel.find({
    workspaceId: ctx.actor.workspaceId,
    teamId,
  }).lean();
  if (rules.length === 0) return; // no rules configured for this team -> fully permissive

  const [oldState, newState] = await Promise.all([
    oldStateId
      ? WorkflowStateModel.findOne({ workspaceId: ctx.actor.workspaceId, id: oldStateId }).lean<{
          category: string;
        } | null>()
      : null,
    WorkflowStateModel.findOne({ workspaceId: ctx.actor.workspaceId, id: newStateId }).lean<{
      category: string;
      name: string;
    } | null>(),
  ]);
  // Dangling stateId references aren't enforced anywhere else in this contract (§4.0) — if either
  // side can't be resolved, don't invent a rule violation out of a data problem.
  if (!oldState || !newState) return;
  if (oldState.category === newState.category) return; // moving within the same category is never a "transition"

  const rule = rules.find(
    (r) => r.fromCategory === oldState.category && r.toCategory === newState.category,
  );
  if (!rule) {
    throw new TransactionRejected(
      `Cannot move from ${oldState.category} to ${newState.category}: no transition rule allows it`,
    );
  }

  if (rule.requiredAttribute) {
    const effective = await getEffectiveAttributes(ctx.actor.userId, ctx.actor.workspaceId);
    const allowed = can(ctx.actor.userId, effective, rule.requiredAttribute, {
      teamId,
      resource: existing,
    });
    if (!allowed) {
      throw new TransactionRejected(
        `Cannot move to ${newState.name}: requires the "${rule.requiredAttribute}" attribute`,
      );
    }
  }

  if (rule.requiredFields && rule.requiredFields.length > 0) {
    const resultingRow = { ...existing, ...ctx.data };
    const missing = rule.requiredFields.filter(
      (field) => resultingRow[field] === undefined || resultingRow[field] === null,
    );
    if (missing.length > 0) {
      throw new TransactionRejected(`Cannot move to ${newState.name}: requires ${missing.join(", ")} to be set`);
    }
  }
}

interface ReactionLike {
  userIds?: unknown;
}

/** frontend/src/lib/data/types.ts:ReactionData — "an empty bucket is dropped rather than stored." */
function dropEmptyReactionBuckets(ctx: HookContext): void {
  const reactions = ctx.data.reactions;
  if (!Array.isArray(reactions)) return;
  ctx.data.reactions = reactions.filter(
    (r: ReactionLike) => Array.isArray(r?.userIds) && r.userIds.length > 0,
  );
}

interface AttachmentLike {
  id?: unknown;
  name?: unknown;
  dataUrl?: unknown;
}

/** Decoded byte length of a `data:...;base64,<payload>` (or bare base64) string. */
function decodedBase64ByteLength(dataUrl: string): number {
  const payload = dataUrl.includes(",") ? dataUrl.slice(dataUrl.indexOf(",") + 1) : dataUrl;
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  return Math.floor((payload.length * 3) / 4) - padding;
}

function enforceAttachmentSizeLimit(ctx: HookContext): void {
  const attachments = ctx.data.attachments;
  if (!Array.isArray(attachments)) return;
  for (const attachment of attachments as AttachmentLike[]) {
    if (typeof attachment?.dataUrl !== "string") continue;
    if (decodedBase64ByteLength(attachment.dataUrl) > ATTACHMENT_INLINE_MAX_BYTES) {
      const label = typeof attachment.name === "string" ? attachment.name : (attachment.id ?? "attachment");
      throw new TransactionRejected(
        `Attachment "${label}" exceeds the ${ATTACHMENT_INLINE_MAX_BYTES}-byte inline limit`,
      );
    }
  }
}

/**
 * `assigneeIds` is everyone on the issue and `assigneeId` its first entry. A write that sets only
 * `assigneeId` (MCP, a single-assignee menu) replaces the list; one that sets only the list moves
 * `assigneeId` with it. Either way both ride out in the delta, so the two never drift.
 */
function syncAssignees(ctx: HookContext): void {
  const data = ctx.data;
  if (!("assigneeIds" in data) && !("assigneeId" in data)) return;
  const ids =
    "assigneeIds" in data
      ? [
          ...new Set(
            (Array.isArray(data.assigneeIds) ? (data.assigneeIds as unknown[]) : []).filter(
              (id): id is string => typeof id === "string" && id !== "",
            ),
          ),
        ]
      : typeof data.assigneeId === "string" && data.assigneeId !== ""
        ? [data.assigneeId]
        : [];
  if (ids.length > 0) {
    data.assigneeIds = ids;
    data.assigneeId = ids[0];
  } else if (ctx.kind === "update") {
    data.assigneeIds = null;
    data.assigneeId = null;
  } else {
    delete data.assigneeIds;
    delete data.assigneeId;
  }
}
