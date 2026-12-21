import { Router } from "express";
import { authorize } from "../../core/authz";
import { requireAuth } from "../auth";
import {
  getMembers,
  postApproveMember,
  postMemberRole,
  postDeactivateMember,
  postReactivateMember,
  postRejectMember,
} from "./membersController";
import {
  deleteRole,
  deleteRoleAttribute,
  deleteUserAttribute,
  deleteUserRole,
  getAttributes,
  getRoles,
  getUserRoles,
  patchRole,
  postRole,
  postRoleAttribute,
  postUserAttribute,
  postUserRole,
} from "./rolesController";
import { getAdminSettings, patchAdminSettings } from "./settingsController";
import {
  deleteTransitionRule,
  getTransitionRules,
  postTransitionRule,
} from "./transitionRulesController";

/**
 * Mounted at `/admin` in app.ts. Every route here is `requireAuth` + `authorize(attribute)`
 * (docs/IMPLEMENTATION_PLAN.md Phase 11, task 6) — normal HTTP 401/403 semantics apply, unlike the
 * sync-engine's mutation path. Workflow transition rules are gated by `team:manage` (the same
 * attribute Phase 8's engine and the sync-engine's WorkflowState/Team entries already use) rather
 * than a new `admin:*` key — there is no dedicated catalogue entry for "manage transition rules"
 * and §4.1 says not to add one speculatively; `team:manage`'s existing definition ("edit team
 * settings, workflow states, and membership") already covers it.
 */
export const adminRouter = Router();

adminRouter.use(requireAuth);

adminRouter.get("/members", authorize("admin:users:manage"), getMembers);
adminRouter.post("/members/:id/approve", authorize("admin:users:manage"), postApproveMember);
adminRouter.post("/members/:id/reject", authorize("admin:users:manage"), postRejectMember);
adminRouter.post("/members/:id/role", authorize("admin:users:manage"), postMemberRole);
adminRouter.post("/members/:id/deactivate", authorize("admin:users:manage"), postDeactivateMember);
adminRouter.post("/members/:id/reactivate", authorize("admin:users:manage"), postReactivateMember);

adminRouter.get("/roles", authorize("admin:roles:manage"), getRoles);
adminRouter.post("/roles", authorize("admin:roles:manage"), postRole);
adminRouter.patch("/roles/:id", authorize("admin:roles:manage"), patchRole);
adminRouter.delete("/roles/:id", authorize("admin:roles:manage"), deleteRole);
adminRouter.post("/roles/:id/attributes/:attributeId", authorize("admin:roles:manage"), postRoleAttribute);
adminRouter.delete("/roles/:id/attributes/:attributeId", authorize("admin:roles:manage"), deleteRoleAttribute);

adminRouter.get("/attributes", authorize("admin:roles:manage"), getAttributes);

adminRouter.get("/users/:id/roles", authorize("admin:roles:manage"), getUserRoles);
adminRouter.post("/users/:id/roles/:roleId", authorize("admin:roles:manage"), postUserRole);
adminRouter.delete("/users/:id/roles/:roleId", authorize("admin:roles:manage"), deleteUserRole);
adminRouter.post("/users/:id/attributes/:attributeId", authorize("admin:roles:manage"), postUserAttribute);
adminRouter.delete("/users/:id/attributes/:attributeId", authorize("admin:roles:manage"), deleteUserAttribute);

adminRouter.get("/teams/:id/transition-rules", authorize("team:manage"), getTransitionRules);
adminRouter.post("/teams/:id/transition-rules", authorize("team:manage"), postTransitionRule);
adminRouter.delete("/teams/:id/transition-rules/:ruleId", authorize("team:manage"), deleteTransitionRule);

adminRouter.get("/settings", authorize("admin:users:manage"), getAdminSettings);
adminRouter.patch("/settings", authorize("admin:users:manage"), patchAdminSettings);
