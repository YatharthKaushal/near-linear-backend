import { z } from "zod";

/**
 * Every pipeline that has admin-editable stages. Today only project phases do; the pipeline name is
 * kept on each row so another can be added without a data migration.
 */
export const PIPELINES = ["phase"] as const;
export type Pipeline = (typeof PIPELINES)[number];

export const STAGE_CATEGORIES = ["unstarted", "started", "completed", "canceled"] as const;
export type StageCategory = (typeof STAGE_CATEGORIES)[number];

/** Full-row (create) shape - mirrors stages/model.ts. */
export const stageRowSchema = z.object({
  id: z.string(),
  pipeline: z.enum(PIPELINES),
  name: z.string().trim().min(1).max(80),
  color: z.string(),
  category: z.enum(STAGE_CATEGORIES),
  position: z.number(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
