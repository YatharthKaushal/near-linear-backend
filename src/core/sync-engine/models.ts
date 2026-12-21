import { Schema, model } from "mongoose";

/**
 * The durable action log the delta stream (GET /api/sync/events, Phase 6) replays from and
 * Change Streams broadcast from. One workspace-monotonic sequence per workspace
 * (docs/IMPLEMENTATION_PLAN.md §1, "Sync-id sequencing" decision) — `syncId` is that sequence
 * value. `_id` is an ordinary ObjectId, not the sync id itself: two different workspaces both
 * allocate `syncId` 1, 2, 3, ... independently, so `syncId` can only be unique *combined with*
 * `workspaceId` (same reasoning as the wire models' `{workspaceId, id}` compound key, §1).
 *
 * `data` mirrors `frontend/src/lib/data/types.ts:SyncAction["data"]`: the full row for an insert,
 * the changed fields for an update, absent for a delete.
 */
const syncActionSchema = new Schema(
  {
    workspaceId: { type: String, required: true, index: true },
    syncId: { type: Number, required: true },
    modelName: { type: String, required: true },
    modelId: { type: String, required: true },
    action: { type: String, enum: ["I", "U", "A", "D", "V"], required: true },
    data: { type: Schema.Types.Mixed, required: false },
    /**
     * Phase 19: where the row sat after this action (`access`) and, for an update that moved it,
     * where it sat before (`accessPrev`) - see accessScope.ts. Lets the event stream withhold,
     * remove or reveal a row per subscriber without re-deriving history.
     */
    access: { type: Schema.Types.Mixed, required: false },
    accessPrev: { type: Schema.Types.Mixed, required: false },
    createdAt: { type: String, required: true },
  },
  { versionKey: false },
);
syncActionSchema.index({ workspaceId: 1, syncId: 1 }, { unique: true });

export const SyncActionModel = model("SyncAction", syncActionSchema, "sync_actions");

/**
 * One counter document per workspace, incremented atomically (`$inc`, Phase 6's
 * `nextWorkspaceSyncId`) to allocate `SyncAction._id` / `MutationResponse.lastSyncId` /
 * the bootstrap trailer's `lastSyncId`. Never read-then-write this value.
 */
const workspaceCounterSchema = new Schema(
  {
    _id: { type: String, required: true }, // == workspaceId
    lastSyncId: { type: Number, required: true, default: 0 },
  },
  { versionKey: false },
);

export const WorkspaceCounterModel = model(
  "WorkspaceCounter",
  workspaceCounterSchema,
  "workspace_counters",
);
