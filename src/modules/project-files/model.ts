import { model } from "mongoose";
import { wireSchema } from "../../core/sync-engine/schemaHelpers";
import { PROJECT_FILE_CATEGORIES } from "./validators";

/**
 * ProjectFileData (docs/IMPLEMENTATION_PLAN.md Phase 27): a file uploaded to a project, of any type:
 * ERDs, architecture diagrams, designs, specs, recordings.
 *
 * The bytes live on the backend's own disk under UPLOADS_DIR, at `storagePath`:
 * `<workspace slug>/<project slug>/<file slug>.<extension>`, readable by a person browsing the
 * server. The path is fixed at upload, so renaming the file or its project never moves anything.
 * `slug` is the file's address in the app: `/<workspace>/project/<project slug>/files/<file slug>`.
 */
const projectFileSchema = wireSchema({
  projectId: { type: String, required: true },
  name: { type: String, required: true },
  slug: { type: String, required: true },
  category: { type: String, enum: [...PROJECT_FILE_CATEGORIES], required: true },
  description: { type: String, required: false },
  mimeType: { type: String, required: true },
  extension: { type: String, required: false },
  sizeBytes: { type: Number, required: true },
  sha256: { type: String, required: true },
  storagePath: { type: String, required: true },
  creatorId: { type: String, required: true },
  createdAt: { type: String, required: true },
  updatedAt: { type: String, required: true },
});

projectFileSchema.index({ workspaceId: 1, projectId: 1 });
projectFileSchema.index({ workspaceId: 1, slug: 1 }, { unique: true });

export const ProjectFileModel = model("ProjectFile", projectFileSchema, "project_files");
