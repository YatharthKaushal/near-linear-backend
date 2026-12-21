import { z } from "zod";
import { ENTITY_TYPES } from "../../core/sync-engine/entityTypes";

export const TASK_STATUSES = ["todo", "in_progress", "done", "cancelled"] as const;

export const taskRowSchema = z.object({
  id: z.string(),
  title: z.string().trim().min(1).max(500),
  description: z.string().max(200_000).optional(),
  status: z.enum(TASK_STATUSES),
  priority: z.number().int().min(0).max(4),
  assigneeId: z.string().optional(),
  watcherIds: z.array(z.string()).default([]),
  creatorId: z.string(),
  startDate: z.string().optional(),
  dueDate: z.string().optional(),
  completedAt: z.string().optional(),
  entityType: z.enum(ENTITY_TYPES as [string, ...string[]]),
  entityId: z.string(),
  projectId: z.string().optional(),
  parentTaskId: z.string().optional(),
  checklist: z.array(z.object({ id: z.string(), text: z.string().max(500), done: z.boolean() })).max(200).optional(),
  sortOrder: z.number(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
