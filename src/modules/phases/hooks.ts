import type { HookContext } from "../../core/sync-engine/registry";
import { TransactionRejected } from "../../core/sync-engine/transactionRejection";

/** A phase that ends before it starts would draw backwards on the timeline: refuse it. */
export function phaseBeforeApply(ctx: HookContext): void {
  if (ctx.kind !== "create" && ctx.kind !== "update") return;
  const start = "startDate" in ctx.data ? ctx.data.startDate : ctx.existing?.startDate;
  const end = "endDate" in ctx.data ? ctx.data.endDate : ctx.existing?.endDate;
  if (typeof start === "string" && typeof end === "string" && end < start) {
    throw new TransactionRejected("A phase cannot end before it starts");
  }
  if (ctx.kind === "update" && "projectId" in ctx.data && ctx.data.projectId !== ctx.existing?.projectId) {
    throw new TransactionRejected("A phase cannot be moved to a different project");
  }
}
