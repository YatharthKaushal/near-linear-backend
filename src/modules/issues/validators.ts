import { z } from "zod";
import { attachmentValidator, priorityValidator, reactionValidator } from "../../core/sync-engine/sharedValidators";

/** Full-row (create) shape — frontend/BACKEND_API.md §4.5. */
export const issueRowSchema = z.object({
  id: z.string(),
  identifier: z.string(),
  number: z.number(),
  teamId: z.string(),
  title: z.string(),
  description: z.string().optional(),
  stateId: z.string(),
  priority: priorityValidator,
  assigneeId: z.string().optional(),
  /** Everyone on the issue; the server keeps `assigneeId` as the first. */
  assigneeIds: z.array(z.string()).optional(),
  creatorId: z.string(),
  labelIds: z.array(z.string()),
  projectId: z.string().optional(),
  milestoneId: z.string().optional(),
  /** The project phase this issue is grouped under. */
  phaseId: z.string().optional(),
  cycleId: z.string().optional(),
  estimate: z.number().optional(),
  dueDate: z.string().optional(),
  parentId: z.string().optional(),
  subscriberIds: z.array(z.string()),
  reactions: z.array(reactionValidator).optional(),
  attachments: z.array(attachmentValidator).optional(),
  sortOrder: z.number(),
  createdAt: z.string(),
  updatedAt: z.string(),
  archivedAt: z.string().optional(),
});
