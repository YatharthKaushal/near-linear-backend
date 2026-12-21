import type { Request, Response } from "express";
import { logger } from "../logger";
import { getAccessContext } from "../authz/access";
import { WorkspaceCounterModel } from "./models";
import { readFilterFor } from "./accessScope";
import { REGISTRY } from "./registry";
import { toWireShape } from "./schemaHelpers";
import { MODEL_NAMES, SCHEMA_VERSION } from "./wireTypes";

/**
 * GET /api/sync/bootstrap (docs/IMPLEMENTATION_PLAN.md Phase 6, task 4; frontend/BACKEND_API.md
 * §3.1). Requires `requireAuth` to have already run — workspace scoping is "inferred from
 * session" (§1), so there is no separate workspace param to trust or validate.
 */
export async function bootstrapHandler(req: Request, res: Response): Promise<void> {
  const actor = req.actor!;

  // Read the high-water mark FIRST, before querying any rows: the trailer must be the workspace's
  // sync-id counter *as of this snapshot*. A write racing in after this read is still delivered
  // correctly later — it gets a syncId > this trailer's value, so the client's subsequent SSE
  // replay (since=trailer.lastSyncId) picks it up. Reading the counter after the row queries
  // instead would risk a write landing in between, its row already reflected in this bootstrap but
  // its syncId now <= the trailer — which the client would then never ask to replay.
  const counter = await WorkspaceCounterModel.findById(actor.workspaceId).lean();
  const lastSyncId = counter?.lastSyncId ?? 0;
  // Phase 19: resolved once per bootstrap, before any rows are read, so the fingerprint in the
  // trailer describes exactly the access these rows were filtered under.
  const access = await getAccessContext(actor.userId, actor.workspaceId);

  res.status(200);
  res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
  res.setHeader("Cache-Control", "no-store, no-transform");

  try {
    for (const modelName of MODEL_NAMES) {
      const entry = REGISTRY[modelName];
      const scope = await readFilterFor(actor.workspaceId, modelName, access);
      if (scope === false) continue;
      const rows = await entry.model
        .find({ workspaceId: actor.workspaceId, ...(scope ?? {}) })
        .lean<Record<string, unknown>[]>();
      for (const row of rows) {
        res.write(`${JSON.stringify({ model: modelName, data: toWireShape(row) })}\n`);
      }
    }
    res.write(
      `${JSON.stringify({ _trailer: true, lastSyncId, schemaVersion: SCHEMA_VERSION, accessFingerprint: access.fingerprint })}\n`,
    );
  } catch (err) {
    // Headers (and likely some rows) are already flushed — there is no clean way to turn this
    // into an error status at this point. Ending the stream without a trailer is honest: the
    // client throws "bootstrap stream ended without trailer" and the user reloads.
    logger.error({ err, workspaceId: actor.workspaceId }, "Bootstrap stream failed mid-write");
  } finally {
    res.end();
  }
}
