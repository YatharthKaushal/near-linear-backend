import { z } from "zod";

export const projectPhaseRowSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  name: z.string().trim().min(1).max(120),
  stageId: z.string(),
  ownerId: z.string().optional(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  description: z.string().max(20_000).optional(),
  sortOrder: z.number(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
