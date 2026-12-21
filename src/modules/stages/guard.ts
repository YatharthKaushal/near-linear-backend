import type { HookContext } from "../../core/sync-engine/registry";
import { TransactionRejected } from "../../core/sync-engine/transactionRejection";
import { StageModel } from "./model";
import type { Pipeline } from "./validators";

/**
 * Rejects a `stageId` that isn't a stage of `pipeline`. Without it a client could point a phase at
 * a stage that does not exist, where it would fall off every board.
 */
export function requireStageOf(pipeline: Pipeline, field = "stageId") {
  return async (ctx: HookContext): Promise<void> => {
    if (ctx.kind !== "create" && ctx.kind !== "update") return;
    const stageId = ctx.data[field];
    if (typeof stageId !== "string") return;
    const stage = await StageModel.findOne({ workspaceId: ctx.actor.workspaceId, id: stageId })
      .select("pipeline")
      .lean<{ pipeline: string } | null>();
    if (stage === null || stage.pipeline !== pipeline) {
      throw new TransactionRejected(`Stage "${stageId}" is not a ${pipeline} stage`);
    }
  };
}
