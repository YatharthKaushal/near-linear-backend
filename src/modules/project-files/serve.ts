import { stat } from "node:fs/promises";
import type { NextFunction, Request, Response } from "express";
import { AppError, BadRequestError } from "../../core/errors";
import { absolutePathOf } from "./storage";

/**
 * Reading an uploaded file off a raw-body request, and serving a stored one back. Shared by project
 * files (routes.ts) and pasted attachments (modules/uploads), which store their bytes the same way.
 */

/** Types a browser shows safely as they are. Anything else is served as a download. */
const INLINE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
  "image/x-icon",
  "application/pdf",
  "video/mp4",
  "video/webm",
  "video/ogg",
  "video/quicktime",
  "audio/mpeg",
  "audio/mp4",
  "audio/ogg",
  "audio/wav",
  "audio/webm",
  "audio/aac",
  "audio/flac",
]);
/** Shown, but in a sandbox with no scripts: markup can carry them. */
const SANDBOXED_TYPES = new Set(["image/svg+xml", "text/html", "application/xhtml+xml", "application/xml", "text/xml"]);
/** Text the app's viewer reads and displays itself. */
const TEXT_EXTENSIONS = new Set([
  "txt", "md", "markdown", "csv", "tsv", "json", "yaml", "yml", "toml", "ini", "env", "log", "sql", "dbml", "prisma", "graphql", "gql",
  "mmd", "mermaid", "puml", "plantuml", "dot", "gv", "drawio", "xml", "html", "htm", "css", "scss", "js", "jsx", "ts", "tsx", "mjs",
  "cjs", "py", "rb", "go", "rs", "java", "kt", "swift", "c", "h", "cpp", "hpp", "cs", "php", "sh", "bash", "zsh", "ps1", "dockerfile",
  "tf", "proto", "svg",
]);

/** The file name from `X-File-Name`, without any folder part a browser or client put in front. */
export function fileNameFrom(req: Request): string {
  const header = req.header("x-file-name");
  if (header === undefined || header.trim() === "") throw new BadRequestError("Name the file in the X-File-Name header");
  let name: string;
  try {
    name = decodeURIComponent(header);
  } catch {
    throw new BadRequestError("X-File-Name must be URI-encoded");
  }
  name = name.split(/[\\/]/).pop()!.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (name === "" || name.length > 255) throw new BadRequestError("A file name must be 1 to 255 characters");
  return name;
}

/**
 * Reads and discards what is left of a request body (for at most `maxMs`), so an early refusal
 * reaches the client as the answer it is. Answering a large upload before reading it makes Node
 * reset the connection, and the browser then reports a network error instead of "too large".
 */
export function discardBody(req: Request, maxMs = 15_000): Promise<void> {
  return new Promise((resolve) => {
    if (req.readableEnded || req.destroyed) return resolve();
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, maxMs);
    req.once("end", done);
    req.once("close", done);
    req.resume();
  });
}

/** The declared type, reduced to a plain `type/subtype`. */
export function mimeTypeFrom(req: Request): string {
  const declared = (req.header("x-file-type") ?? "").split(";")[0]!.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(declared) ? declared : "application/octet-stream";
}

/**
 * The error to answer with when saving an upload failed on the disk itself: full, or a folder the
 * app may not write to (a volume mounted with the wrong owner). Undefined for anything else.
 */
export function diskErrorOf(err: unknown): AppError | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === "ENOSPC") return new AppError(507, "storage_full", "The server is out of disk space for uploads");
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
    return new AppError(507, "storage_unwritable", "The server can't save files: its uploads folder isn't writable");
  }
  return undefined;
}

/** RFC 6266 filename, with a plain-ASCII fallback for old clients. */
function contentDisposition(kind: "inline" | "attachment", name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

export interface StoredFile {
  name: string;
  mimeType: string;
  extension?: string;
  storagePath: string;
}

/**
 * Sends a stored file: inline when the browser can show it safely (markup in a script-free
 * sandbox), as a download otherwise or when `download` is set.
 */
export async function sendStoredFile(
  res: Response,
  next: NextFunction,
  file: StoredFile,
  options: { download: boolean; cacheControl: string },
): Promise<void> {
  const full = absolutePathOf(file.storagePath);
  const onDisk = await stat(full).catch(() => null);
  if (onDisk === null) throw new AppError(410, "file_missing", "This file's contents are no longer on the server");

  const { download } = options;
  const text = file.extension !== undefined && TEXT_EXTENSIONS.has(file.extension);
  const downloadName =
    file.extension !== undefined && !file.name.toLowerCase().endsWith(`.${file.extension}`) ? `${file.name}.${file.extension}` : file.name;

  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", options.cacheControl);
  if (!download && SANDBOXED_TYPES.has(file.mimeType)) {
    res.setHeader("Content-Type", file.mimeType);
    res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; font-src data:");
    res.setHeader("Content-Disposition", contentDisposition("inline", downloadName));
  } else if (!download && INLINE_TYPES.has(file.mimeType)) {
    res.setHeader("Content-Type", file.mimeType);
    // The browser's own PDF viewer won't start under a restrictive policy; the rest don't need one.
    if (file.mimeType === "application/pdf") res.removeHeader("Content-Security-Policy");
    res.setHeader("Content-Disposition", contentDisposition("inline", downloadName));
  } else if (!download && text) {
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Content-Disposition", contentDisposition("inline", downloadName));
  } else {
    res.setHeader("Content-Type", download ? file.mimeType : "application/octet-stream");
    res.setHeader("Content-Disposition", contentDisposition("attachment", downloadName));
  }

  // sendFile answers Range requests (seeking in a video) and conditional requests itself.
  res.sendFile(full, { dotfiles: "allow", lastModified: true, cacheControl: false }, (err) => {
    if (err !== undefined && !res.headersSent) next(err);
  });
}
