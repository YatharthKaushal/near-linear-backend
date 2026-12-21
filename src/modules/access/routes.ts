import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { authorize, can, getEffectiveAttributes } from "../../core/authz";
import { getAccessContext } from "../../core/authz/access";
import { ForbiddenError, NotFoundError } from "../../core/errors";
import { ok } from "../../core/response";
import { requireAuth } from "../auth";
import { requireActiveMembership } from "../workspaces/membershipGate";
import {
  getMemberAccess,
  listProjectPeople,
  listProjectRoles,
  removeProjectPerson,
  setMemberTeams,
  setProjectPerson,
} from "./service";

/** Mounted at `/access` (and `/api/access` by the frontend proxy) - Phase 19's access administration. */
export const accessRouter = Router();
accessRouter.use(requireAuth, requireActiveMembership);

type Handler = (req: Request) => Promise<unknown>;
const route = (handler: Handler, status = 200) => (req: Request, res: Response, next: NextFunction) => {
  handler(req).then((data) => ok(res, data, status)).catch(next);
};

/** Admins (admin:users:manage) or that project's managers (project:people:manage on the project). */
async function requireProjectPeopleAccess(req: Request): Promise<void> {
  const actor = req.actor!;
  const effective = await getEffectiveAttributes(actor.userId, actor.workspaceId);
  const projectId = String(req.params.projectId);
  if (can(actor.userId, effective, "admin:users:manage") || can(actor.userId, effective, "project:people:manage", { projectId })) return;
  throw new ForbiddenError("Missing required attribute: project:people:manage");
}
const guardProjectPeople = (req: Request, _res: Response, next: NextFunction) => {
  requireProjectPeopleAccess(req).then(() => next(), next);
};

accessRouter.get("/project-roles", route((req) => listProjectRoles(req.actor!.workspaceId)));

accessRouter.get("/members/:userId", authorize("admin:users:manage"), route((req) =>
  getMemberAccess(req.actor!.workspaceId, String(req.params.userId))));

const teamsBody = z.object({ teamIds: z.array(z.string()) });
accessRouter.put("/members/:userId/teams", authorize("admin:users:manage"), route((req) =>
  setMemberTeams(req.actor!.workspaceId, String(req.params.userId), teamsBody.parse(req.body).teamIds)));

// Anyone who can see the project can see who is on it; changing that list needs admin or manager.
accessRouter.get("/projects/:projectId/people", route(async (req) => {
  const actor = req.actor!;
  const projectId = String(req.params.projectId);
  const access = await getAccessContext(actor.userId, actor.workspaceId);
  if (!access.seeAll && !access.projectIds.has(projectId)) throw new NotFoundError("Project not found");
  return listProjectPeople(actor.workspaceId, projectId);
}));

const personBody = z.object({ roleId: z.string().min(1) });
accessRouter.put("/projects/:projectId/people/:userId", guardProjectPeople, route((req) =>
  setProjectPerson(req.actor!.workspaceId, String(req.params.projectId), String(req.params.userId), personBody.parse(req.body).roleId, req.actor!.userId)));

accessRouter.delete("/projects/:projectId/people/:userId", guardProjectPeople, route((req) =>
  removeProjectPerson(req.actor!.workspaceId, String(req.params.projectId), String(req.params.userId))));
