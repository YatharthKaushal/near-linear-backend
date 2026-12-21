import { logger } from "../../core/logger";
import type { HookContext } from "../../core/sync-engine/registry";
import { removeStoredFile } from "./storage";

/** Deleting a project file deletes its bytes too (Phase 27). The row is gone either way. */
export async function projectFileAfterApply(ctx: HookContext): Promise<void> {
  if (ctx.kind !== "delete" || typeof ctx.existing?.storagePath !== "string") return;
  await removeStoredFile(ctx.existing.storagePath).catch((err) =>
    logger.error({ err, projectFileId: ctx.modelId }, "Couldn't remove a deleted project file from disk"),
  );
}

/** Every stored file of a project, removed from disk when the project itself is deleted (cascade.ts). */
export async function removeProjectFileBlobs(rows: { storagePath?: unknown }[]): Promise<void> {
  for (const row of rows) {
    if (typeof row.storagePath !== "string") continue;
    await removeStoredFile(row.storagePath).catch((err) => logger.error({ err, storagePath: row.storagePath }, "Couldn't remove a project file from disk"));
  }
}
