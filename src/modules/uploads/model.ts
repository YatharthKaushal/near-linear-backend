import { Schema, model } from "mongoose";

/**
 * A file someone pasted, dropped or attached anywhere in the app: a screenshot in a comment, a PDF
 * on a note, an image in an issue description. Not a synced model: rows that use the file carry an
 * attachment (`{ id, name, size, type, url }`) pointing at `/api/uploads/:id`, so the same upload can
 * be copied onto as many comments, notes and issues as people like without duplicating the bytes.
 *
 * The bytes live on disk under UPLOADS_DIR, next to project files (project-files/storage.ts).
 */
const uploadSchema = new Schema(
  {
    id: { type: String, required: true },
    workspaceId: { type: String, required: true },
    name: { type: String, required: true },
    mimeType: { type: String, required: true },
    extension: { type: String, required: false },
    sizeBytes: { type: Number, required: true },
    sha256: { type: String, required: true },
    storagePath: { type: String, required: true },
    uploaderId: { type: String, required: true },
    createdAt: { type: String, required: true },
  },
  { versionKey: false },
);

uploadSchema.index({ workspaceId: 1, id: 1 }, { unique: true });

export const UploadModel = model("Upload", uploadSchema, "uploads");
