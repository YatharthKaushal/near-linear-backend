import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { connectDb, disconnectDb } from "../src/config/db";
import {
  AttributeAssignmentModel,
  RoleAssignmentModel,
  RoleModel,
  assignSystemRole,
  ensureSystemRolesForWorkspace,
} from "../src/core/authz";
import { SyncActionModel, WorkspaceCounterModel } from "../src/core/sync-engine/models";
import { REGISTRY } from "../src/core/sync-engine/registry";
import { createSession } from "../src/modules/auth/service";
import { IssueModel } from "../src/modules/issues";
import { ProjectPhaseModel } from "../src/modules/phases";
import { StageModel, ensureDefaultStages } from "../src/modules/stages";
import { TaskModel } from "../src/modules/tasks";
import { UserModel } from "../src/modules/users";
import { WorkspaceMembershipModel, WorkspaceModel, WorkspaceSettingsModel } from "../src/modules/workspaces";

/**
 * Project phases, their stages, and project tasks. Runs in its own disposable workspace with
 * project-level access on, so what an outsider can and cannot see is part of what is checked.
 */

type Row = { model: string; data: Record<string, unknown> };
const now = () => new Date().toISOString();

describe("project work: stages, phases, tasks", { timeout: 120_000 }, () => {
  const app = createApp();
  const WORKSPACE_ID = `ws-work-${randomUUID().slice(0, 8)}`;
  let adminId: string;
  let adminCookie: string;
  const users = {} as Record<"manager" | "member" | "other" | "outsider", { id: string; cookie: string }>;
  const projectId = `p-work-${randomUUID().slice(0, 8)}`;
  const teamId = `t-work-${randomUUID().slice(0, 8)}`;
  const issueStateId = `s-work-${randomUUID().slice(0, 8)}`;

  const mutate = (cookie: string, ...transactions: unknown[]) =>
    request(app).post("/api/sync/mutation").set("Cookie", cookie).send({ clientId: "vitest-work", transactions });
  const tx = (kind: string, modelName: string, modelId: string, payload?: Record<string, unknown>) => ({
    id: randomUUID(),
    kind,
    modelName,
    modelId,
    payload,
    batchIndex: 0,
    createdAt: now(),
    status: "executing",
  });
  const rejection = (body: { rejected?: Record<string, string> }) => Object.values(body.rejected ?? {})[0] ?? "";

  async function visible(cookie: string, model: string): Promise<string[]> {
    const res = await request(app).get("/api/sync/bootstrap").set("Cookie", cookie);
    expect(res.status).toBe(200);
    return res.text
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as Row & { _trailer?: boolean })
      .filter((row) => row._trailer !== true && row.model === model)
      .map((row) => row.data.id as string);
  }

  async function makeUser(name: string, role: "admin" | "member") {
    const id = randomUUID();
    await UserModel.create({
      id,
      workspaceId: WORKSPACE_ID,
      email: `${id}@example.test`,
      name,
      displayName: name,
      initials: name.slice(0, 2).toUpperCase(),
      avatarColor: "#000000",
    });
    await assignSystemRole(id, WORKSPACE_ID, role);
    const issued = await createSession(id, WORKSPACE_ID, { userAgent: "vitest" });
    return { id, cookie: `access_token=${issued.accessToken}` };
  }

  const stageIdFor = async (name: string) =>
    (await StageModel.findOne({ workspaceId: WORKSPACE_ID, pipeline: "phase", name }).lean())!.id as string;

  const phaseRow = (id: string, stageId: string, extra: Record<string, unknown> = {}) => ({
    id,
    projectId,
    name: `Phase ${id.slice(0, 4)}`,
    stageId,
    sortOrder: 1,
    createdAt: now(),
    updatedAt: now(),
    ...extra,
  });
  const taskRow = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    title: `Task ${id.slice(0, 4)}`,
    status: "todo",
    priority: 0,
    watcherIds: [],
    creatorId: "stamped-by-the-server",
    entityType: "project",
    entityId: projectId,
    sortOrder: 1,
    createdAt: now(),
    updatedAt: now(),
    ...extra,
  });

  beforeAll(async () => {
    await connectDb();
    await WorkspaceModel.create({ id: WORKSPACE_ID, workspaceId: WORKSPACE_ID, slug: WORKSPACE_ID, name: "Work test workspace", createdAt: now() });
    await WorkspaceSettingsModel.create({ workspaceId: WORKSPACE_ID, projectAccessEnforced: true });
    await ensureSystemRolesForWorkspace(WORKSPACE_ID);
    await ensureDefaultStages(WORKSPACE_ID);

    const admin = await makeUser("Work Admin", "admin");
    adminId = admin.id;
    adminCookie = admin.cookie;
    [users.manager, users.member, users.other, users.outsider] = await Promise.all([
      makeUser("Work Manager", "member"),
      makeUser("Work Member", "member"),
      makeUser("Work Other", "member"),
      makeUser("Work Outsider", "member"),
    ]);

    const stamp = now();
    const res = await mutate(
      adminCookie,
      tx("create", "Team", teamId, { id: teamId, key: `WK${randomUUID().slice(0, 3).toUpperCase()}`, name: teamId, icon: "Team", color: "#000000", sortOrder: 99, cyclesEnabled: false, triageEnabled: false, issueCounter: 0, createdAt: stamp, updatedAt: stamp }),
      tx("create", "WorkflowState", issueStateId, { id: issueStateId, teamId, name: "Todo", color: "#e2e2e2", category: "unstarted", position: 0, createdAt: stamp, updatedAt: stamp }),
      tx("create", "Project", projectId, { id: projectId, name: projectId, icon: "lucide:rocket", color: "#000000", statusCategory: "started", health: "noUpdate", priority: 0, memberIds: [], teamIds: [teamId], sortOrder: 1, createdAt: stamp, updatedAt: stamp }),
    );
    expect(res.body.ok, JSON.stringify(res.body)).toBe(true);

    const roleId = async (name: string) => String((await RoleModel.findOne({ workspaceId: WORKSPACE_ID, name, kind: "project" }).lean())!._id);
    for (const [who, role] of [
      ["manager", "Project manager"],
      ["member", "Project member"],
      ["other", "Project member"],
    ] as const) {
      const put = await request(app)
        .put(`/access/projects/${projectId}/people/${users[who].id}`)
        .set("Cookie", adminCookie)
        .send({ roleId: await roleId(role) });
      expect(put.status, JSON.stringify(put.body)).toBe(200);
    }
  }, 120_000);

  afterAll(async () => {
    for (const entry of Object.values(REGISTRY)) await entry.model.deleteMany({ workspaceId: WORKSPACE_ID });
    await Promise.all([
      SyncActionModel.deleteMany({ workspaceId: WORKSPACE_ID }),
      WorkspaceCounterModel.deleteOne({ _id: WORKSPACE_ID }),
      RoleAssignmentModel.deleteMany({ workspaceId: WORKSPACE_ID }),
      AttributeAssignmentModel.deleteMany({ workspaceId: WORKSPACE_ID }),
      RoleModel.deleteMany({ workspaceId: WORKSPACE_ID }),
      WorkspaceSettingsModel.deleteMany({ workspaceId: WORKSPACE_ID }),
      WorkspaceMembershipModel.deleteMany({ workspaceId: WORKSPACE_ID }),
      UserModel.deleteMany({ workspaceId: WORKSPACE_ID }),
      WorkspaceModel.deleteMany({ id: WORKSPACE_ID }),
    ]);
    await disconnectDb();
  }, 120_000);

  describe("stages", () => {
    it("seeds the default phase stages once, and leaves customised ones alone", async () => {
      const names = (await StageModel.find({ workspaceId: WORKSPACE_ID, pipeline: "phase" }).sort({ position: 1 }).lean()).map((s) => s.name);
      expect(names).toEqual(["Not started", "In progress", "On hold", "Completed", "Canceled"]);
      expect(await ensureDefaultStages(WORKSPACE_ID)).toBe(0);
      expect(await StageModel.countDocuments({ workspaceId: WORKSPACE_ID })).toBe(5);
    });

    it("lets only an admin edit stages", async () => {
      const stamp = now();
      const id = randomUUID();
      const row = { id, pipeline: "phase", name: "Review", color: "#5e6ad2", category: "started", position: 2500, createdAt: stamp, updatedAt: stamp };
      expect(rejection((await mutate(users.manager.cookie, tx("create", "Stage", id, row))).body)).toMatch(/Not authorized/);
      expect((await mutate(adminCookie, tx("create", "Stage", id, row))).body.ok).toBe(true);
      expect((await mutate(adminCookie, tx("delete", "Stage", id))).body.ok).toBe(true);
    });

    it("moves a deleted stage's phases to a stage of the same category, and keeps the last stage", async () => {
      const stamp = now();
      const extra = randomUUID();
      const phaseId = randomUUID();
      const mid = await stageIdFor("In progress");
      expect(
        (await mutate(adminCookie, tx("create", "Stage", extra, { id: extra, pipeline: "phase", name: "Building", color: "#f2c94c", category: "started", position: 1500, createdAt: stamp, updatedAt: stamp }))).body.ok,
      ).toBe(true);
      expect((await mutate(adminCookie, tx("create", "ProjectPhase", phaseId, phaseRow(phaseId, extra)))).body.ok).toBe(true);

      expect((await mutate(adminCookie, tx("delete", "Stage", extra))).body.ok).toBe(true);
      const moved = await ProjectPhaseModel.findOne({ workspaceId: WORKSPACE_ID, id: phaseId }).lean();
      const target = await StageModel.findOne({ workspaceId: WORKSPACE_ID, id: moved!.stageId }).lean();
      expect(target?.category).toBe("started"); // same category, not just "the first stage"
      expect([mid, await stageIdFor("On hold")]).toContain(moved!.stageId);

      // Delete every stage but one: the last cannot go.
      const all = await StageModel.find({ workspaceId: WORKSPACE_ID, pipeline: "phase" }).sort({ position: 1 }).lean();
      for (const stage of all.slice(0, -1)) expect((await mutate(adminCookie, tx("delete", "Stage", stage.id))).body.ok).toBe(true);
      const last = all[all.length - 1]!;
      expect(rejection((await mutate(adminCookie, tx("delete", "Stage", last.id))).body)).toMatch(/at least one stage/);
      await ensureDefaultStages(WORKSPACE_ID); // pipeline still has its last stage, so nothing is re-seeded
      expect(await StageModel.countDocuments({ workspaceId: WORKSPACE_ID, pipeline: "phase" })).toBe(1);
      await StageModel.deleteMany({ workspaceId: WORKSPACE_ID });
      await ensureDefaultStages(WORKSPACE_ID);
    });
  });

  describe("phases", () => {
    it("needs project management, a real phase stage and sane dates", async () => {
      const stage = await stageIdFor("Not started");
      const ok = randomUUID();
      expect(rejection((await mutate(users.member.cookie, tx("create", "ProjectPhase", ok, phaseRow(ok, stage)))).body)).toMatch(/Not authorized/);
      expect((await mutate(users.manager.cookie, tx("create", "ProjectPhase", ok, phaseRow(ok, stage)))).body.ok).toBe(true);

      const bad = randomUUID();
      expect(rejection((await mutate(adminCookie, tx("create", "ProjectPhase", bad, phaseRow(bad, "no-such-stage")))).body)).toMatch(/not a phase stage/);
      expect(rejection((await mutate(adminCookie, tx("create", "ProjectPhase", bad, phaseRow(bad, stage, { startDate: "2026-02-10", endDate: "2026-02-01" })))).body)).toMatch(/cannot end before it starts/);
      expect(rejection((await mutate(adminCookie, tx("update", "ProjectPhase", ok, { projectId: "elsewhere" }))).body)).toMatch(/different project/);
    });

    it("is hidden from people who are not on the project", async () => {
      const phaseId = randomUUID();
      expect((await mutate(adminCookie, tx("create", "ProjectPhase", phaseId, phaseRow(phaseId, await stageIdFor("Not started"))))).body.ok).toBe(true);
      expect(await visible(users.member.cookie, "ProjectPhase")).toContain(phaseId);
      expect(await visible(users.outsider.cookie, "ProjectPhase")).not.toContain(phaseId);
    });

    it("deleting a phase clears it from issues and removes its tasks", async () => {
      const phaseId = randomUUID();
      const issueId = randomUUID();
      const taskId = randomUUID();
      const stamp = now();
      expect(
        (
          await mutate(
            adminCookie,
            tx("create", "ProjectPhase", phaseId, phaseRow(phaseId, await stageIdFor("Not started"))),
            tx("create", "Issue", issueId, { id: issueId, teamId, stateId: issueStateId, title: "In a phase", identifier: "W-0", number: 0, priority: 0, sortOrder: 1, labelIds: [], subscriberIds: [], creatorId: adminId, projectId, phaseId, createdAt: stamp, updatedAt: stamp }),
            tx("create", "Task", taskId, taskRow(taskId, { entityType: "phase", entityId: phaseId, creatorId: adminId })),
          )
        ).body.ok,
      ).toBe(true);
      expect((await TaskModel.findOne({ workspaceId: WORKSPACE_ID, id: taskId }).lean())?.projectId).toBe(projectId);

      expect((await mutate(adminCookie, tx("delete", "ProjectPhase", phaseId))).body.ok).toBe(true);
      expect(await TaskModel.findOne({ workspaceId: WORKSPACE_ID, id: taskId }).lean()).toBeNull();
      expect((await IssueModel.findOne({ workspaceId: WORKSPACE_ID, id: issueId }).lean())?.phaseId).toBeUndefined();
    });
  });

  describe("tasks", () => {
    it("can only be created on a project the creator can see, and always sits in that project", async () => {
      const outsiderTask = randomUUID();
      expect(rejection((await mutate(users.outsider.cookie, tx("create", "Task", outsiderTask, taskRow(outsiderTask)))).body)).toMatch(/Not authorized/);

      const loose = randomUUID();
      expect(rejection((await mutate(users.member.cookie, tx("create", "Task", loose, taskRow(loose, { entityType: "project", entityId: "no-such-project" })))).body)).toMatch(/attached to a project|Not authorized/);

      const mine = randomUUID();
      // A client-supplied projectId or creatorId is ignored: the server derives and stamps them.
      const res = await mutate(users.member.cookie, tx("create", "Task", mine, taskRow(mine, { projectId: "forged", creatorId: adminId, completedAt: "2020-01-01T00:00:00.000Z" })));
      expect(res.body.ok, JSON.stringify(res.body)).toBe(true);
      const row = await TaskModel.findOne({ workspaceId: WORKSPACE_ID, id: mine }).lean();
      expect(row?.projectId).toBe(projectId);
      expect(row?.creatorId).toBe(users.member.id);
      expect(row?.completedAt).toBeUndefined();
    });

    it("lets the creator, the assignee, a project manager and an admin change it, and nobody else", async () => {
      const id = randomUUID();
      expect((await mutate(users.member.cookie, tx("create", "Task", id, taskRow(id, { assigneeId: users.other.id })))).body.ok).toBe(true);

      const asOutsider = await mutate(users.outsider.cookie, tx("update", "Task", id, { title: "hijack" }));
      expect(asOutsider.body.ok).toBe(false);
      for (const who of [users.member, users.other, users.manager]) {
        const res = await mutate(who.cookie, tx("update", "Task", id, { title: `by ${who.id.slice(0, 4)}` }));
        expect(res.body.ok, JSON.stringify(res.body)).toBe(true);
      }
      // A project member who is neither creator nor assignee cannot edit (or delete) it.
      const bystander = await makeUser("Work Bystander", "member");
      await request(app)
        .put(`/access/projects/${projectId}/people/${bystander.id}`)
        .set("Cookie", adminCookie)
        .send({ roleId: String((await RoleModel.findOne({ workspaceId: WORKSPACE_ID, name: "Project member", kind: "project" }).lean())!._id) });
      expect(rejection((await mutate(bystander.cookie, tx("update", "Task", id, { title: "nope" }))).body)).toMatch(/Only the task's creator/);
      expect(rejection((await mutate(bystander.cookie, tx("delete", "Task", id))).body)).toMatch(/Only the task's creator/);
      expect((await mutate(adminCookie, tx("delete", "Task", id))).body.ok).toBe(true);
    });

    it("stamps completedAt when done, clears it on reopen, and cannot be moved to another record", async () => {
      const id = randomUUID();
      expect((await mutate(users.member.cookie, tx("create", "Task", id, taskRow(id)))).body.ok).toBe(true);
      const read = async () => TaskModel.findOne({ workspaceId: WORKSPACE_ID, id }).lean();

      expect((await mutate(users.member.cookie, tx("update", "Task", id, { status: "done" }))).body.ok).toBe(true);
      expect(typeof (await read())?.completedAt).toBe("string");
      expect((await mutate(users.member.cookie, tx("update", "Task", id, { status: "todo" }))).body.ok).toBe(true);
      expect((await read())?.completedAt ?? null).toBeNull();

      await mutate(users.member.cookie, tx("update", "Task", id, { entityType: "project", entityId: "elsewhere", projectId: "elsewhere" }));
      const after = await read();
      expect(after?.entityId).toBe(projectId);
      expect(after?.projectId).toBe(projectId);
    });

    it("follows the project: hidden from outsiders, gone when the project is deleted, unassigned when the assignee is", async () => {
      const id = randomUUID();
      const leaving = await makeUser("Work Leaving", "member");
      expect((await mutate(adminCookie, tx("create", "Task", id, taskRow(id, { assigneeId: leaving.id, watcherIds: [leaving.id, users.member.id] })))).body.ok).toBe(true);
      expect(await visible(users.member.cookie, "Task")).toContain(id);
      expect(await visible(users.outsider.cookie, "Task")).not.toContain(id);

      expect((await mutate(adminCookie, tx("delete", "User", leaving.id))).body.ok).toBe(true);
      const afterUser = await TaskModel.findOne({ workspaceId: WORKSPACE_ID, id }).lean();
      expect(afterUser?.assigneeId).toBeUndefined();
      expect(afterUser?.watcherIds).toEqual([users.member.id]);

      expect((await mutate(adminCookie, tx("delete", "Project", projectId))).body.ok).toBe(true);
      expect(await TaskModel.countDocuments({ workspaceId: WORKSPACE_ID, projectId })).toBe(0);
      expect(await ProjectPhaseModel.countDocuments({ workspaceId: WORKSPACE_ID, projectId })).toBe(0);
    });
  });
});
