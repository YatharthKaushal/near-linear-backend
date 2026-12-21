import type { Request, Response } from "express";
import { getAccessContext, type AccessContext } from "../authz/access";
import { logger } from "../logger";
import { SyncActionModel, WorkspaceCounterModel } from "./models";
import { canSeePlacement, fromStored, placementOf, type StoredPlacement } from "./accessScope";
import { membershipRefusal } from "../../modules/workspaces/membershipGate";
import { REGISTRY } from "./registry";
import { toWireShape } from "./schemaHelpers";
import { MODEL_NAMES, SCHEMA_VERSION, type ModelName } from "./wireTypes";

const HEARTBEAT_MS = 25_000;
/** How often a stream re-reads its subscriber's access to notice an admin's change (Phase 19). */
const ACCESS_RECHECK_MS = 5_000;

interface SyncActionDoc {
  workspaceId: string;
  syncId: number;
  modelName: string;
  modelId: string;
  action: string;
  data?: Record<string, unknown>;
  access?: StoredPlacement;
  accessPrev?: StoredPlacement;
}

/**
 * GET /api/sync/events?since=<id> (docs/IMPLEMENTATION_PLAN.md Phase 6, task 5;
 * frontend/BACKEND_API.md §3.3). The whole point of building this on MongoDB Change Streams
 * instead of an in-process EventEmitter (what the reference mock does) is that it's correct from
 * day one under horizontal scaling — a write handled by *any* backend instance reaches every SSE
 * subscriber on *every* instance, because they're all watching the same durable collection, not
 * each other's memory.
 */
export async function eventsHandler(req: Request, res: Response): Promise<void> {
  const actor = req.actor!;
  const sinceRaw = req.query.since;
  const since = typeof sinceRaw === "string" && Number.isFinite(Number(sinceRaw)) ? Number(sinceRaw) : 0;

  // Phase 19: the access this client's data was loaded under. If it connects with a fingerprint that
  // no longer matches (an admin changed access while it was offline, or the server restarted), tell
  // it straight away instead of streaming rows it must not have, or missing ones it now should.
  const access: AccessContext = await getAccessContext(actor.userId, actor.workspaceId);
  const clientFingerprint = typeof req.query.access === "string" ? req.query.access : undefined;
  const staleOnConnect = clientFingerprint !== undefined && clientFingerprint !== access.fingerprint;

  // Subscribe BEFORE replaying, and buffer everything that arrives live until the replay query
  // finishes — an async replay could otherwise let a live action overtake older replayed ones,
  // and the client drops any action delivered out of order forever (§3.3 production note).
  const changeStream = SyncActionModel.watch(
    [{ $match: { operationType: "insert", "fullDocument.workspaceId": actor.workspaceId } }],
  );

  let replaying = true;
  const liveBuffer: SyncActionDoc[] = [];
  const emittedSyncIds = new Set<number>();

  changeStream.on("error", (err) => {
    logger.error({ err, workspaceId: actor.workspaceId }, "Sync events change stream error");
  });
  changeStream.on(
    "change",
    (change: { fullDocument?: SyncActionDoc }) => {
      if (!change.fullDocument) return;
      if (replaying) liveBuffer.push(change.fullDocument);
      else enqueue(change.fullDocument);
    },
  );

  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no"); // matters behind nginx
  res.flushHeaders();

  // Once the stream has ended (access changed, client gone) nothing may write to it: a write after
  // end emits an unhandled 'error' on the response and would take the whole process down.
  let ended = false;
  const isOpen = (): boolean => !ended && !res.writableEnded && !res.destroyed;

  function writeEvent(event: string, data: unknown): void {
    if (!isOpen()) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  function sendAction(doc: SyncActionDoc, as?: { action: string; data?: Record<string, unknown> }): void {
    writeEvent("action", {
      id: doc.syncId,
      modelName: doc.modelName,
      modelId: doc.modelId,
      action: as?.action ?? doc.action,
      ...((as ? as.data : doc.data) !== undefined ? { data: as ? as.data : doc.data } : {}),
    });
  }

  /**
   * Applies read scope to one action for this subscriber (Phase 19): delivered as-is when the row is
   * visible before and after; turned into a `D` when it just moved out of view; turned into an `I`
   * carrying the full row when it just moved into view; dropped when it was never in view.
   */
  async function emitAction(doc: SyncActionDoc): Promise<void> {
    if (emittedSyncIds.has(doc.syncId)) return; // de-dupe replay vs. buffered-live overlap
    emittedSyncIds.add(doc.syncId);
    if (access.seeAll || !MODEL_NAMES.includes(doc.modelName as ModelName)) return sendAction(doc);

    const modelName = doc.modelName as ModelName;
    let placement = fromStored(doc.access);
    if (doc.access === undefined && doc.action !== "D") {
      // Recorded without a placement (a cascade write): derive it from the row as it is now.
      const row = await REGISTRY[modelName].model
        .findOne({ workspaceId: actor.workspaceId, id: doc.modelId })
        .lean<Record<string, unknown> | null>();
      placement = row ? await placementOf(actor.workspaceId, modelName, row) : null;
    }
    const prevPlacement = doc.accessPrev !== undefined ? fromStored(doc.accessPrev) : placement;

    const visibleNow = canSeePlacement(access, placement);
    const visiblePrev = canSeePlacement(access, prevPlacement);
    if (doc.action === "D") return visiblePrev ? sendAction(doc) : undefined;
    if (visibleNow && visiblePrev) return sendAction(doc);
    if (!visibleNow && visiblePrev) return sendAction(doc, { action: "D", data: undefined });
    if (visibleNow && !visiblePrev) {
      const row = await REGISTRY[modelName].model
        .findOne({ workspaceId: actor.workspaceId, id: doc.modelId })
        .lean<Record<string, unknown> | null>();
      if (row) sendAction(doc, { action: "I", data: toWireShape(row) as Record<string, unknown> });
    }
  }

  // Events must reach the client in syncId order, but scoping may need a database read per action;
  // a single promise chain keeps them strictly ordered.
  let queue: Promise<void> = Promise.resolve();
  function enqueue(doc: SyncActionDoc): void {
    queue = queue.then(() => emitAction(doc)).catch((err: unknown) => {
      logger.error({ err, workspaceId: actor.workspaceId }, "Failed to deliver sync action");
    });
  }

  // Sent immediately on connect (§3.3 item 1) — the client doesn't consume it today, per the
  // contract, but it's part of the documented wire shape.
  const currentCounter = await WorkspaceCounterModel.findById(actor.workspaceId).lean();
  writeEvent("handshake", { lastSyncId: currentCounter?.lastSyncId ?? 0, schemaVersion: SCHEMA_VERSION });

  // Replay every logged action after `since`, oldest first, from the durable collection — not
  // memory, unlike the reference mock's capped ring buffer.
  const replayRows = await SyncActionModel.find({ workspaceId: actor.workspaceId, syncId: { $gt: since } })
    .sort({ syncId: 1 })
    .lean<SyncActionDoc[]>();
  if (staleOnConnect) {
    writeEvent("access_changed", { fingerprint: access.fingerprint });
    changeStream.close().catch(() => undefined);
    if (isOpen()) res.end();
    ended = true;
    return;
  }
  for (const row of replayRows) enqueue(row);

  // Flush whatever arrived live during the replay query, then switch to emitting live directly.
  replaying = false;
  for (const doc of liveBuffer) enqueue(doc);
  liveBuffer.length = 0;

  let accessChangeSent = false;
  const accessTimer = setInterval(() => {
    // Deactivated since this stream opened: end it (the client bootstraps again, which the
    // membership gate refuses with a clear message).
    membershipRefusal(actor.userId, actor.workspaceId)
      .then((refusal) => {
        if (refusal !== undefined && !accessChangeSent) {
          accessChangeSent = true;
          queue = queue.then(() => {
            writeEvent("access_changed", { fingerprint: "removed" });
            if (isOpen()) res.end();
            cleanup();
          });
        }
      })
      .catch(() => undefined);
    getAccessContext(actor.userId, actor.workspaceId)
      .then((current) => {
        if (accessChangeSent || current.fingerprint === access.fingerprint) return;
        accessChangeSent = true;
        // Finish whatever is already queued under the old access, then end the stream: the client
        // fetches a fresh bootstrap and reconnects with the new fingerprint.
        queue = queue.then(() => {
          writeEvent("access_changed", { fingerprint: current.fingerprint });
          if (isOpen()) res.end();
          cleanup();
        });
      })
      .catch((err: unknown) => logger.error({ err, workspaceId: actor.workspaceId }, "Access re-check failed"));
  }, ACCESS_RECHECK_MS);

  const heartbeat = setInterval(() => {
    if (!isOpen()) return;
    res.write(`: heartbeat ${Date.now()}\n\n`);
  }, HEARTBEAT_MS);

  const cleanup = (): void => {
    ended = true;
    clearInterval(heartbeat);
    clearInterval(accessTimer);
    changeStream.close().catch((err: unknown) => {
      logger.error({ err, workspaceId: actor.workspaceId }, "Failed to close sync events change stream");
    });
  };
  req.on("close", cleanup);
}
