import { nextWorkspaceSyncId } from "./counters";
import { SyncActionModel } from "./models";
import { placementOf, toStored } from "./accessScope";
import type { ModelName, SyncActionType } from "./wireTypes";

/**
 * Split out of applyTransactionBatch.ts (Phase 15) so cascade.ts can record dependent-row deltas
 * without an import cycle — every write path (mutation route, invites/service.ts, cascade.ts)
 * shares this one function so a sync id is never handed out except through here.
 *
 * Phase 19: also records where the row sits (and, for an update, where it sat before) so the event
 * stream can apply read scope per subscriber. `opts.existing` is the row as it was before this
 * action - passed by the mutation path, which has it; callers without it (cascades) record no
 * placement and the stream derives one from the current row instead.
 */
export async function recordAction(
  workspaceId: string,
  modelName: ModelName,
  modelId: string,
  action: SyncActionType,
  data: (Record<string, unknown> & { id: string }) | undefined,
  opts: { existing?: Record<string, unknown> | null } = {},
): Promise<number> {
  let access: ReturnType<typeof toStored>;
  let accessPrev: ReturnType<typeof toStored>;
  const existing = opts.existing ?? undefined;
  if (existing !== undefined) {
    const prev = await placementOf(workspaceId, modelName, existing);
    accessPrev = toStored(prev);
    if (action === "D") {
      access = accessPrev;
    } else {
      access = toStored(await placementOf(workspaceId, modelName, { ...existing, ...(data ?? {}) }));
    }
  } else if (action === "I" && data !== undefined) {
    access = toStored(await placementOf(workspaceId, modelName, data));
  }

  const syncId = await nextWorkspaceSyncId(workspaceId);
  await SyncActionModel.create({
    workspaceId,
    syncId,
    modelName,
    modelId,
    action,
    data,
    ...(access !== undefined ? { access } : {}),
    ...(accessPrev !== undefined ? { accessPrev } : {}),
    createdAt: new Date().toISOString(),
  });
  return syncId;
}
