import { randomUUID } from "node:crypto";
import path from "node:path";
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { env } from "../../config/env";
import { AppError, NotFoundError } from "../../core/errors";
import { logger } from "../../core/logger";
import { ok } from "../../core/response";
import { requireAuth } from "../auth";
import { discardBody, diskErrorOf, fileNameFrom, mimeTypeFrom, sendStoredFile } from "../project-files/serve";
import { FileTooLargeError, extensionOf, removeStoredFile, writeUpload } from "../project-files/storage";
import { WorkspaceModel } from "../workspaces/model";
import { requireActiveMembership } from "../workspaces/membershipGate";
import { UploadModel } from "./model";

/**
 * Mounted at `/uploads`, before the JSON body parser: an upload's body is the file itself.
 *
 * - `POST /` stores one file. The body is the raw bytes, `X-File-Name` (URI-encoded) names it and
 *   `X-File-Type` gives its type. Answers with the attachment to put on a row:
 *   `{ id, name, size, type, url }`.
 * - `GET /:uploadId` serves it for viewing, or as a download with `?download=1`.
 * - `GET /:uploadId/meta` answers with the same attachment as the upload did, so a copied link to a
 *   file can be pasted somewhere else as the file itself.
 *
 * Any active member of the workspace can read an upload whose id they hold. Attachments are meant
 * to be copied from one comment, note or issue to another, so the file can't inherit the access of
 * a single record; the id is a random UUID that only appears on rows the reader could already see.
 */

const paramsSchema = z.object({ uploadId: z.string().uuid() });

const SEGMENT = /^[a-z0-9][a-z0-9-]{0,150}$/;

/** `<workspace slug>/_uploads/<yyyy-mm>/<id>.<extension>`. The underscore keeps it clear of project slugs. */
export function uploadStoragePath(workspace: { slug?: string; id: string }, id: string, extension: string | undefined, now: Date): string {
  const folder = workspace.slug !== undefined && SEGMENT.test(workspace.slug) ? workspace.slug : workspace.id;
  const month = now.toISOString().slice(0, 7);
  return path.posix.join(folder, "_uploads", month, extension === undefined ? id : `${id}.${extension}`);
}

export function uploadUrl(id: string): string {
  return `/api/uploads/${id}`;
}

async function postUpload(req: Request, res: Response, next: NextFunction): Promise<void> {
  let storedPath: string | undefined;
  try {
    const actor = req.actor!;
    const maxBytes = env.UPLOADS_MAX_FILE_MB * 1024 * 1024;
    const declaredLength = Number(req.header("content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) throw new FileTooLargeError(maxBytes);

    const name = fileNameFrom(req);
    const mimeType = mimeTypeFrom(req);
    const extension = extensionOf(name);
    const id = randomUUID();
    const now = new Date();
    const workspace = await WorkspaceModel.findOne({ id: actor.workspaceId }).select("id slug").lean<{ id: string; slug?: string } | null>();
    const storagePath = uploadStoragePath(workspace ?? { id: actor.workspaceId }, id, extension, now);

    const { sizeBytes, sha256 } = await writeUpload(req, storagePath, maxBytes);
    storedPath = storagePath;

    await UploadModel.create({
      id,
      workspaceId: actor.workspaceId,
      name,
      mimeType,
      ...(extension !== undefined ? { extension } : {}),
      sizeBytes,
      sha256,
      storagePath,
      uploaderId: actor.userId,
      createdAt: now.toISOString(),
    });
    logger.info({ workspaceId: actor.workspaceId, uploadId: id, sizeBytes }, "Attachment uploaded");
    ok(res, { id, name, size: sizeBytes, type: mimeType, url: uploadUrl(id) }, 201);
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

interface UploadRow {
  id: string;
  name: string;
  mimeType: string;
  extension?: string;
  sizeBytes: number;
  storagePath: string;
}

async function findUpload(req: Request): Promise<UploadRow> {
  const parsed = paramsSchema.safeParse(req.params);
  if (!parsed.success) throw new NotFoundError("File not found");
  const file = await UploadModel.findOne({ workspaceId: req.actor!.workspaceId, id: parsed.data.uploadId }).lean<UploadRow | null>();
  if (file === null) throw new NotFoundError("File not found");
  return file;
}

async function getMeta(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const file = await findUpload(req);
    ok(res, { id: file.id, name: file.name, size: file.sizeBytes, type: file.mimeType, url: uploadUrl(file.id) });
  } catch (err) {
    next(err);
  }
}

async function getUpload(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const file = await findUpload(req);
    // An upload never changes once stored, so the browser may keep it.
    await sendStoredFile(res, next, file, { download: req.query.download === "1", cacheControl: "private, max-age=31536000, immutable" });
  } catch (err) {
    next(err);
  }
}

export const uploadsRouter = Router();

uploadsRouter.use(requireAuth, requireActiveMembership);
uploadsRouter.post("/", postUpload);
uploadsRouter.get("/:uploadId", getUpload);
uploadsRouter.get("/:uploadId/meta", getMeta);
