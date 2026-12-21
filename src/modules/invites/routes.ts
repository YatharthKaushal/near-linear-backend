import { Router } from "express";
import { authorize } from "../../core/authz";
import { createRateLimiter } from "../../core/middleware/rateLimit";
import { requireAuth } from "../auth";
import { postAcceptInvite, postInviteLink } from "./controller";

/**
 * Mounted at `/invites` in app.ts. `/:token/accept` is public - see the comment in controller.ts;
 * `/:id/link` is the authenticated, admin-only "copy invite link" endpoint.
 */
export const invitesRouter = Router();

const acceptRateLimit = createRateLimiter({ windowMs: 15 * 60 * 1000, limit: 20 });

invitesRouter.post("/:token/accept", acceptRateLimit, postAcceptInvite);
invitesRouter.post("/:id/link", requireAuth, authorize("admin:invites:manage"), postInviteLink);
