import { model } from "mongoose";
import { wireSchema } from "../../core/sync-engine/schemaHelpers";

/**
 * ProjectPhaseData: a stretch of a project with its own dates, owner and stage (Discovery, Design,
 * Build, Launch).
 *
 * Distinct from Milestone, which is a point in time ("beta shipped"). A phase has duration, which is
 * what the project timeline draws, and issues can be grouped under one (`Issue.phaseId`) so a phase
 * shows its own progress. Its stage comes from the admin-editable "phase" pipeline.
 */
const phaseSchema = wireSchema({
  projectId: { type: String, required: true },
  name: { type: String, required: true },
  stageId: { type: String, required: true },
  ownerId: { type: String, required: false },
  startDate: { type: String, required: false },
  endDate: { type: String, required: false },
  description: { type: String, required: false },
  sortOrder: { type: Number, required: true },
  createdAt: { type: String, required: true },
  updatedAt: { type: String, required: true },
});

phaseSchema.index({ workspaceId: 1, projectId: 1, sortOrder: 1 });

export const ProjectPhaseModel = model("ProjectPhase", phaseSchema, "project_phases");
