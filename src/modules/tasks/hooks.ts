import { can, getEffectiveAttributes } from "../../core/authz";
import { getAccessContext } from "../../core/authz/access";
import type { HookContext } from "../../core/sync-engine/registry";
import { TransactionRejected } from "../../core/sync-engine/transactionRejection";
import { ProjectModel } from "../projects";
import { ProjectPhaseModel } from "../phases/model";

/**
 * Task rules. A task belongs to a project, directly or through one of its phases, and everything
 * about who may touch it follows from that project.
 *
 * - **Create:** anyone who can see the project, for themselves or a colleague. The task's project is
 *   derived from what it is attached to.
 * - **Update:** the creator, the assignee, whoever manages the project, and admins. Watchers follow
 *   along; they don't edit.
 * - **Delete:** the creator, whoever manages the project, and admins.
 * - `completedAt` is stamped when a task becomes done and cleared if it's reopened; `projectId` is
 *   derived and never client-written.
 */

async function projectOf(workspaceId: string, entityType: unknown, entityId: unknown): Promise<string | undefined> {
  if (typeof entityId !== "string") return undefined;
  if (entityType === "project") {
    const project = await ProjectModel.findOne({ workspaceId, id: entityId }).select("id").lean<{ id: string } | null>();
    return project?.id;
  }
  if (entityType === "phase") {
    const phase = await ProjectPhaseModel.findOne({ workspaceId, id: entityId }).select("projectId").lean<{ projectId?: string } | null>();
    return phase?.projectId;
  }
  return undefined;
}

export async function taskBeforeApply(ctx: HookContext): Promise<void> {
  const { workspaceId, userId } = ctx.actor;
  const access = await getAccessContext(userId, workspaceId);

  if (ctx.kind === "create") {
    const projectId = await projectOf(workspaceId, ctx.data.entityType, ctx.data.entityId);
    if (projectId === undefined) throw new TransactionRejected("A task must be attached to a project or one of its phases");
    if (!access.seeAll && !access.projectIds.has(projectId)) throw new TransactionRejected("Not authorized to create Task");
    ctx.data.projectId = projectId;
    if (ctx.data.status === "done") ctx.data.completedAt = new Date().toISOString();
    else delete ctx.data.completedAt;
    return;
  }

  if (ctx.existing === null) return;
  const existing = ctx.existing;
  const projectId = typeof existing.projectId === "string" ? existing.projectId : undefined;
  const isCreator = existing.creatorId === userId;
  const isAssignee = existing.assigneeId === userId;
  const effective = await getEffectiveAttributes(userId, workspaceId);
  // `seeAll` is about what someone may READ (it is true for everyone while project access is not
  // enforced), so it must not decide who may change a task: only the project:manage grant does.
  const manages = projectId !== undefined && can(userId, effective, "project:manage", { projectId });

  if (ctx.kind === "delete") {
    if (!isCreator && !manages) throw new TransactionRejected("Only the task's creator, or whoever manages its project, can delete it");
    return;
  }

  if (!isCreator && !isAssignee && !manages) {
    throw new TransactionRejected("Only the task's creator, its assignee, or whoever manages its project can change it");
  }
  // What a task is attached to is fixed once created (immutableFields), and derived fields are the server's.
  delete ctx.data.projectId;
  if (typeof ctx.data.status === "string" && ctx.data.status !== existing.status) {
    ctx.data.completedAt = ctx.data.status === "done" ? new Date().toISOString() : null;
  }
}
