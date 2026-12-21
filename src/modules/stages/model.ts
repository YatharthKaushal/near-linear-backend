import { model } from "mongoose";
import { wireSchema } from "../../core/sync-engine/schemaHelpers";
import { PIPELINES, STAGE_CATEGORIES } from "./validators";

/**
 * StageData: one step in an admin-editable pipeline (today, the stages a project phase moves through).
 *
 * Records point at a stage by id (`ProjectPhase.stageId`), never by name, so renaming "In progress"
 * to "Building" changes every phase and pill at once with no rewrite of the records themselves.
 *
 * `category` is the part logic is allowed to depend on - name and colour are presentation. A phase
 * counts as finished because its stage's category is `completed`, not because the stage is called
 * "Completed". It reuses WorkflowState's vocabulary so a stage and an issue status mean the same
 * thing by the same word.
 */
const stageSchema = wireSchema({
  pipeline: { type: String, enum: PIPELINES, required: true },
  name: { type: String, required: true },
  color: { type: String, required: true },
  category: { type: String, enum: STAGE_CATEGORIES, required: true },
  position: { type: Number, required: true }, // fractional, ascending left-to-right on a board
  createdAt: { type: String, required: true },
  updatedAt: { type: String, required: true },
});

stageSchema.index({ workspaceId: 1, pipeline: 1, position: 1 });

export const StageModel = model("Stage", stageSchema, "stages");
