import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm, rmdir, stat } from "node:fs/promises";
import path from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { env } from "../../config/env";

/**
 * Project files on the backend's own disk (docs/IMPLEMENTATION_PLAN.md Phase 27).
 *
 * Everything lives under UPLOADS_DIR. A stored path is always relative to it and is resolved through
 * `absolutePathOf`, which refuses a path that would step outside, so a bad row can never read or
 * delete anything else on the server. Uploads are streamed to a `.part` file next to their final
 * name and renamed into place once complete: a dropped connection leaves nothing half-written
 * behind under a real name.
 *
 * On the EC2 server this is /opt/near-linear/backend/shared/uploads (UPLOADS_DIR, set by the server
 * config workflow): a folder outside the releases, so a deploy never empties it.
 */

export function uploadsRoot(): string {
  return path.resolve(env.UPLOADS_DIR);
}

export function absolutePathOf(storagePath: string): string {
  const root = uploadsRoot();
  const full = path.resolve(root, storagePath);
  if (!full.startsWith(root + path.sep)) throw new Error("A stored file path points outside the uploads folder");
  return full;
}

/** "ERD v2.drawio" -> "drawio". Only a short, plain extension counts. */
export function extensionOf(fileName: string): string | undefined {
  const extension = path.extname(fileName).slice(1).toLowerCase();
  return /^[a-z0-9]{1,12}$/.test(extension) ? extension : undefined;
}

const SEGMENT = /^[a-z0-9][a-z0-9-]{0,150}$/;

/** `<workspace slug>/<project slug>/<file slug>.<extension>`, with any unusual segment replaced by its id. */
export function storagePathFor(
  workspace: { slug?: string; id: string },
  project: { slug?: string; id: string },
  fileSlug: string,
  extension: string | undefined,
): string {
  const segment = (value: string | undefined, fallback: string) => (value !== undefined && SEGMENT.test(value) ? value : fallback);
  return path.posix.join(
    segment(workspace.slug, workspace.id),
    segment(project.slug, project.id),
    extension === undefined ? fileSlug : `${fileSlug}.${extension}`,
  );
}

export class FileTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`Files can be up to ${Math.round(maxBytes / (1024 * 1024))} MB`);
  }
}

/** Streams `source` to `storagePath`, counting and hashing as it goes. */
export async function writeUpload(source: Readable, storagePath: string, maxBytes: number): Promise<{ sizeBytes: number; sha256: string }> {
  const target = absolutePathOf(storagePath);
  await mkdir(path.dirname(target), { recursive: true });
  const partial = `${target}.${randomUUID()}.part`;
  const hash = createHash("sha256");
  let sizeBytes = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      sizeBytes += chunk.length;
      if (sizeBytes > maxBytes) {
        callback(new FileTooLargeError(maxBytes));
        return;
      }
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  try {
    await pipeline(source, meter, createWriteStream(partial, { flags: "wx" }));
    await rename(partial, target);
  } catch (err) {
    await rm(partial, { force: true });
    throw err;
  }
  return { sizeBytes, sha256: hash.digest("hex") };
}

/** Whether a stored file's bytes are still on disk. */
export async function isStored(storagePath: string): Promise<boolean> {
  return (await stat(absolutePathOf(storagePath)).catch(() => null))?.isFile() === true;
}

/** Deletes a stored file, and its project's folder once that is empty. Missing files are fine. */
export async function removeStoredFile(storagePath: string): Promise<void> {
  const full = absolutePathOf(storagePath);
  await rm(full, { force: true });
  await rmdir(path.dirname(full)).catch(() => undefined);
}
