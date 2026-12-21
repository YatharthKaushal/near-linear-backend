import { model } from "mongoose";
import { wireSchema } from "../../core/sync-engine/schemaHelpers";

/**
 * TaskData: a to-do assigned to a person, attached to a project or one of its phases. Distinct from
 * an Issue, which is engineering work tracked through a team's workflow: a task is "send the
 * kickoff notes by Friday".
 */
const taskSchema = wireSchema({
  title: { type: String, required: true },
  description: { type: String, required: false },
  status: { type: String, enum: ["todo", "in_progress", "done", "cancelled"], required: true },
  /** 0 none, 1 urgent, 2 high, 3 medium, 4 low - the same scale as issues. */
  priority: { type: Number, required: true, default: 0 },
  assigneeId: { type: String, required: false },
  watcherIds: { type: [String], required: true, default: [] },
  creatorId: { type: String, required: true },
  startDate: { type: String, required: false },
  dueDate: { type: String, required: false },
  completedAt: { type: String, required: false },
  entityType: { type: String, enum: ["project", "phase"], required: true },
  entityId: { type: String, required: true },
  /** Server-derived from the project or phase, so project filters and access don't need a lookup. */
  projectId: { type: String, required: true },
  parentTaskId: { type: String, required: false },
  checklist: {
    type: [{ _id: false, id: { type: String, required: true }, text: { type: String, required: true }, done: { type: Boolean, required: true } }],
    required: false,
    default: undefined,
  },
  sortOrder: { type: Number, required: true },
  createdAt: { type: String, required: true },
  updatedAt: { type: String, required: true },
});

taskSchema.index({ workspaceId: 1, assigneeId: 1, status: 1 });
taskSchema.index({ workspaceId: 1, entityType: 1, entityId: 1 });
taskSchema.index({ workspaceId: 1, projectId: 1 });

export const TaskModel = model("Task", taskSchema, "tasks");
