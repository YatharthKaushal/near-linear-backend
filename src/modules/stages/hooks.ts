import type { Model } from "mongoose";
import type { HookContext } from "../../core/sync-engine/registry";
import { recordAction } from "../../core/sync-engine/recordAction";
import { TransactionRejected } from "../../core/sync-engine/transactionRejection";
import type { ModelName } from "../../core/sync-engine/wireTypes";
import { ProjectPhaseModel } from "../phases/model";
import { StageModel } from "./model";
import type { Pipeline } from "./validators";

/** Which records sit in each pipeline: the ones a deleted stage's records must move out of. */
const PIPELINE_RECORDS: Record<Pipeline, { model: Model<any>; modelName: ModelName }> = {
  phase: { model: ProjectPhaseModel, modelName: "ProjectPhase" },
};

/**
 * Stage writes.
 *
 * A stage's `pipeline` is fixed once created. Deleting a stage never strands records: its records
 * move to a surviving stage of the SAME category where one exists (so a deleted "Completed" becomes
 * another completed stage, and the phase stays counted as finished), otherwise to the first stage
 * of the pipeline; and the last stage of a pipeline can't be deleted at all. This runs before the
 * row is removed, while its pipeline and category are still readable, and every move is emitted so
 * open boards update live.
 */
export async function stageBeforeApply(ctx: HookContext): Promise<void> {
  if (ctx.kind === "update" && "pipeline" in ctx.data) {
    if (ctx.data.pipeline !== ctx.existing?.pipeline) {
      throw new TransactionRejected("A stage cannot be moved to a different pipeline");
    }
  }

  if (ctx.kind !== "delete" || ctx.existing === null) return;

  const pipeline = ctx.existing.pipeline as Pipeline;
  const survivors = await StageModel.find({
    workspaceId: ctx.actor.workspaceId,
    pipeline,
    id: { $ne: ctx.modelId },
  })
    .sort({ position: 1 })
    .lean<{ id: string; category: string }[]>();

  if (survivors.length === 0) {
    throw new TransactionRejected("A pipeline must keep at least one stage");
  }

  const replacement = survivors.find((s) => s.category === ctx.existing!.category) ?? survivors[0]!;
  const { model, modelName } = PIPELINE_RECORDS[pipeline];
  const affected = await model
    .find({ workspaceId: ctx.actor.workspaceId, stageId: ctx.modelId })
    .select("id projectId") // a phase's project decides who receives the move
    .lean<{ id: string; projectId?: string }[]>();
  if (affected.length === 0) return;

  const now = new Date().toISOString();
  await model.updateMany(
    { workspaceId: ctx.actor.workspaceId, stageId: ctx.modelId },
    { $set: { stageId: replacement.id, updatedAt: now } },
  );
  for (const row of affected) {
    await recordAction(
      ctx.actor.workspaceId,
      modelName,
      row.id,
      "U",
      { id: row.id, stageId: replacement.id, updatedAt: now },
      { existing: row },
    );
  }
}
