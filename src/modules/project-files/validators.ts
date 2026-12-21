import { z } from "zod";

/**
 * What a project file is, for filtering (docs/IMPLEMENTATION_PLAN.md Phase 27). The upload picks one
 * from the file name when the person doesn't (see the frontend's lib/projects/files.ts).
 */
export const PROJECT_FILE_CATEGORIES = ["erd", "architecture", "design", "document", "media", "other"] as const;

/**
 * Full-row shape of a project file, mirroring ./model.ts. Rows are only ever created by the upload
 * route (./routes.ts), which writes the bytes first; through the sync engine a person may rename a
 * file, recategorise it, describe it or delete it, and nothing else.
 */
export const projectFileRowSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  name: z.string().trim().min(1).max(255),
  slug: z.string(),
  category: z.enum(PROJECT_FILE_CATEGORIES),
  description: z.string().max(4000).optional(),
  mimeType: z.string(),
  extension: z.string().optional(),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string(),
  storagePath: z.string(),
  creatorId: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
