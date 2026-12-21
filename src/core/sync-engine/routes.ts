import { Router } from "express";
import { requireAuth } from "../../modules/auth";
import { requireActiveMembership } from "../../modules/workspaces/membershipGate";
import { getAccessContext } from "../authz/access";
import { ok } from "../response";
import { bootstrapHandler } from "./bootstrap";
import { eventsHandler } from "./events";
import { mutationHandler } from "./mutation";

/**
 * The three endpoints frontend/BACKEND_API.md §3 defines, all behind `requireAuth` — workspace
 * scoping is inferred from the session (§1), never a URL/body param a client could tamper with.
 * `requireActiveMembership` (Phase 11, task 3) additionally blocks a pending/rejected/removed
 * membership from the actual app data — this is the real enforcement point; `GET /auth/me`
 * reporting `membershipStatus` is what lets the frontend show a waiting screen instead of erroring.
 */
export const syncRouter = Router();

syncRouter.get("/bootstrap", requireAuth, requireActiveMembership, (req, res, next) => {
  bootstrapHandler(req, res).catch(next);
});

syncRouter.post("/mutation", requireAuth, requireActiveMembership, (req, res, next) => {
  mutationHandler(req, res).catch(next);
});

syncRouter.get("/events", requireAuth, requireActiveMembership, (req, res, next) => {
  eventsHandler(req, res).catch(next);
});

/** GET /api/sync/access - the caller's current access fingerprint, compared on a warm start (Phase 19). */
syncRouter.get("/access", requireAuth, requireActiveMembership, (req, res, next) => {
  const actor = req.actor!;
  getAccessContext(actor.userId, actor.workspaceId)
    .then((access) => ok(res, { fingerprint: access.fingerprint }))
    .catch(next);
});
