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
import { TaskModel } from "../src/modules/tasks";
import { UserModel } from "../src/modules/users";
import { WorkspaceMembershipModel, WorkspaceModel, WorkspaceSettingsModel } from "../src/modules/workspaces";

/**
 * The same task rules with project-level access NOT enforced, which is how prod runs today. There,
 * everyone "sees all", so visibility must not be mistaken for the right to change someone's task:
 * ordinary members can add tasks anywhere, but only a task's creator, assignee or a project manager
 * (or an admin) may change or delete it.
 */

const now = () => new Date().toISOString();

describe("project tasks with project access not enforced", { timeout: 120_000 }, () => {
  const app = createApp();
  const WORKSPACE_ID = `ws-workopen-${randomUUID().slice(0, 8)}`;
  const projectId = `p-workopen-${randomUUID().slice(0, 8)}`;
  let admin: { id: string; cookie: string };
  let author: { id: string; cookie: string };
  let stranger: { id: string; cookie: string };

  const mutate = (cookie: string, ...transactions: unknown[]) =>
    request(app).post("/api/sync/mutation").set("Cookie", cookie).send({ clientId: "vitest-workopen", transactions });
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
  async function makeUser(name: string, role: "admin" | "member") {
    const id = randomUUID();
    await UserModel.create({ id, workspaceId: WORKSPACE_ID, email: `${id}@example.test`, name, displayName: name, initials: name.slice(0, 2).toUpperCase(), avatarColor: "#000000" });
    await assignSystemRole(id, WORKSPACE_ID, role);
    const issued = await createSession(id, WORKSPACE_ID, { userAgent: "vitest" });
    return { id, cookie: `access_token=${issued.accessToken}` };
  }

  beforeAll(async () => {
    await connectDb();
    await WorkspaceModel.create({ id: WORKSPACE_ID, workspaceId: WORKSPACE_ID, slug: WORKSPACE_ID, name: "Open work workspace", createdAt: now() });
    await WorkspaceSettingsModel.create({ workspaceId: WORKSPACE_ID, projectAccessEnforced: false });
    await ensureSystemRolesForWorkspace(WORKSPACE_ID);
    admin = await makeUser("Open Admin", "admin");
    author = await makeUser("Open Author", "member");
    stranger = await makeUser("Open Stranger", "member");
    const stamp = now();
    const res = await mutate(admin.cookie, tx("create", "Project", projectId, { id: projectId, name: projectId, icon: "lucide:rocket", color: "#000000", statusCategory: "started", health: "noUpdate", priority: 0, memberIds: [], teamIds: [], sortOrder: 1, createdAt: stamp, updatedAt: stamp }));
    expect(res.body.ok, JSON.stringify(res.body)).toBe(true);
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

  it("lets a member add a task to any project, but not change or delete someone else's", async () => {
    const id = randomUUID();
    const row = { id, title: "Open task", status: "todo", priority: 0, watcherIds: [], creatorId: "x", entityType: "project", entityId: projectId, sortOrder: 1, createdAt: now(), updatedAt: now() };
    const created = await mutate(author.cookie, tx("create", "Task", id, row));
    expect(created.body.ok, JSON.stringify(created.body)).toBe(true);
    expect((await TaskModel.findOne({ workspaceId: WORKSPACE_ID, id }).lean())?.creatorId).toBe(author.id);

    const edit = await mutate(stranger.cookie, tx("update", "Task", id, { title: "hijacked" }));
    expect(edit.body.ok).toBe(false);
    const del = await mutate(stranger.cookie, tx("delete", "Task", id));
    expect(del.body.ok).toBe(false);
    expect((await TaskModel.findOne({ workspaceId: WORKSPACE_ID, id }).lean())?.title).toBe("Open task");

    expect((await mutate(author.cookie, tx("update", "Task", id, { title: "mine" }))).body.ok).toBe(true);
    expect((await mutate(admin.cookie, tx("update", "Task", id, { title: "admin edit" }))).body.ok).toBe(true);
    expect((await mutate(author.cookie, tx("delete", "Task", id))).body.ok).toBe(true);
  });
});
