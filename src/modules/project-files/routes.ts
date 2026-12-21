import { randomUUID } from "node:crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { env } from "../../config/env";
import { getEffectiveAttributes } from "../../core/authz";
import { getAccessContext } from "../../core/authz/access";
import { AppError, ForbiddenError, NotFoundError } from "../../core/errors";
import { logger } from "../../core/logger";
import { ok } from "../../core/response";
import { checkAuthorized } from "../../core/sync-engine/authorization";
import { recordAction } from "../../core/sync-engine/recordAction";
import { deriveSlug } from "../../core/sync-engine/slug";
import { requireAuth } from "../auth";
import { ProjectModel } from "../projects/model";
import { WorkspaceModel } from "../workspaces/model";
import { requireActiveMembership } from "../workspaces/membershipGate";
import { projectFileAuthorizationFor } from "./authorization";
import { ProjectFileModel } from "./model";
import { discardBody, diskErrorOf, fileNameFrom, mimeTypeFrom, sendStoredFile } from "./serve";
import { FileTooLargeError, extensionOf, removeStoredFile, storagePathFor, writeUpload } from "./storage";
import { PROJECT_FILE_CATEGORIES } from "./validators";

/**
 * Mounted at `/projects/:projectId/files` (docs/IMPLEMENTATION_PLAN.md Phase 27), before the JSON
 * body parser: an upload's body is the file itself, whatever its type.
 *
 * - `POST /` uploads one file. The body is the raw bytes; `X-File-Name` (URI-encoded) names it, and
 *   `category` / `description` query parameters describe it. The row is then written and emitted
 *   like any other, so it appears on every open screen.
 * - `GET /:fileId/content` serves it for viewing, or as a download with `?download=1`.
 *
 * Renaming, recategorising and deleting go through the sync engine (ProjectFile in registry.ts).
 */

type Row = Record<string, unknown>;

const paramsSchema = z.object({ projectId: z.string().min(1).max(200) });
const fileParamsSchema = paramsSchema.extend({ fileId: z.string().min(1).max(200) });
const uploadQuerySchema = z.object({
  category: z.enum(PROJECT_FILE_CATEGORIES).optional(),
  description: z.string().max(4000).optional(),
});

async function loadProject(req: Request, projectId: string) {
  const actor = req.actor!;
  const [access, effective, project] = await Promise.all([
    getAccessContext(actor.userId, actor.workspaceId),
    getEffectiveAttributes(actor.userId, actor.workspaceId),
    ProjectModel.findOne({ workspaceId: actor.workspaceId, id: projectId }).lean<(Row & { id: string; slug?: string }) | null>(),
  ]);
  // A project the caller can't see is reported exactly like one that doesn't exist.
  if (project === null || !(access.seeAll || access.projectIds.has(projectId))) throw new NotFoundError("Project not found");
  return { actor, effective, project };
}

async function postUpload(req: Request, res: Response, next: NextFunction): Promise<void> {
  let storedPath: string | undefined;
  try {
    const { projectId } = paramsSchema.parse(req.params);
    const query = uploadQuerySchema.parse(req.query);
    const { actor, effective, project } = await loadProject(req, projectId);

    const allowed = checkAuthorized({
      requirement: projectFileAuthorizationFor("create"),
      kind: "create",
      actorUserId: actor.userId,
      modelId: "",
      resource: { projectId },
      effectiveAttributes: effective,
      projectId,
    });
    if (!allowed) throw new ForbiddenError("Only people who can add issues to this project can upload files to it");

    const maxBytes = env.UPLOADS_MAX_FILE_MB * 1024 * 1024;
    const declaredLength = Number(req.header("content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) throw new FileTooLargeError(maxBytes);

    const name = fileNameFrom(req);
    const extension = extensionOf(name);
    const id = randomUUID();
    const slug = deriveSlug(extension === undefined ? name : name.slice(0, -(extension.length + 1)), id);
    const workspace = await WorkspaceModel.findOne({ id: actor.workspaceId }).select("id slug").lean<{ id: string; slug?: string } | null>();
    const storagePath = storagePathFor(workspace ?? { id: actor.workspaceId }, project, slug, extension);

    const { sizeBytes, sha256 } = await writeUpload(req, storagePath, maxBytes);
    storedPath = storagePath;

    const now = new Date().toISOString();
    const row = {
      id,
      projectId,
      name,
      slug,
      category: query.category ?? "other",
      ...(query.description !== undefined && query.description.trim() !== "" ? { description: query.description.trim() } : {}),
      mimeType: mimeTypeFrom(req),
      ...(extension !== undefined ? { extension } : {}),
      sizeBytes,
      sha256,
      storagePath,
      creatorId: actor.userId,
      createdAt: now,
      updatedAt: now,
    };
    await ProjectFileModel.create({ ...row, workspaceId: actor.workspaceId });
    await recordAction(actor.workspaceId, "ProjectFile", id, "I", row);
    logger.info({ workspaceId: actor.workspaceId, projectId, projectFileId: id, sizeBytes }, "Project file uploaded");
    ok(res, row, 201);
  } catch (err) {
    if (storedPath !== undefined) await removeStoredFile(storedPath).catch(() => undefined);
    if (err instanceof FileTooLargeError) {
      await discardBody(req);
      next(new AppError(413, "file_too_large", err.message));
      return;
    }
    const diskError = diskErrorOf(err);
    if (diskError !== undefined) {
      next(diskError);
      return;
    }
    next(err);
  }
}

async function getContent(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { projectId, fileId } = fileParamsSchema.parse(req.params);
    const { actor } = await loadProject(req, projectId);
    const file = await ProjectFileModel.findOne({ workspaceId: actor.workspaceId, id: fileId, projectId }).lean<
      (Row & { name: string; mimeType: string; extension?: string; storagePath: string; sizeBytes: number }) | null
    >();
    if (file === null) throw new NotFoundError("File not found");
    await sendStoredFile(res, next, file, { download: req.query.download === "1", cacheControl: "private, max-age=300" });
  } catch (err) {
    next(err);
  }
}

export const projectFilesRouter = Router({ mergeParams: true });

projectFilesRouter.use(requireAuth, requireActiveMembership);
projectFilesRouter.post("/", postUpload);
projectFilesRouter.get("/:fileId/content", getContent);
