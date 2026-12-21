import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { connectDb, disconnectDb } from "../src/config/db";
import { assignSystemRole } from "../src/core/authz";
import { AttributeAssignmentModel, RoleAssignmentModel } from "../src/core/authz";
import { SyncActionModel } from "../src/core/sync-engine/models";
import { AuthCredentialModel, createSession, getActiveSession } from "../src/modules/auth";
import { IssueModel } from "../src/modules/issues";
import { LabelModel } from "../src/modules/labels";
import { MilestoneModel } from "../src/modules/milestones";
import { ProjectModel, ProjectUpdateModel } from "../src/modules/projects";
import { TeamModel } from "../src/modules/teams";
import { UserModel } from "../src/modules/users";
import { WorkflowStateModel } from "../src/modules/workflow-states";
import { WorkspaceMembershipModel } from "../src/modules/workspaces";

/**
 * Phase 15 acceptance (docs/IMPLEMENTATION_PLAN.md, §10 items 34/35): the server, not the caller,
 * keeps dependents consistent on delete — and does so by *emitting* the dependent change as a real
 * SyncAction, not just patching Mongo silently. See src/core/sync-engine/cascade.ts.
 */

const WORKSPACE_ID = "ws-synquic";
const ADMIN_USER_ID = "u-yk";
const TEAM_ID = `test-team-${randomUUID()}`;
const TEAM_KEY = `TCX${randomUUID().slice(0, 6).toUpperCase()}`;
const STATE_BACKLOG = `${TEAM_ID}-backlog`;

describe("Phase 15: server-side cascade on delete", () => {
  const app = createApp();
  let adminCookie: string;
  const createdIssueIds: string[] = [];
  const createdProjectIds: string[] = [];
  const createdMilestoneIds: string[] = [];
  const createdLabelIds: string[] = [];

  beforeAll(async () => {
    await connectDb();
    await TeamModel.create({
      id: TEAM_ID,
      workspaceId: WORKSPACE_ID,
      key: TEAM_KEY,
      name: "Cascade Test Team",
      icon: "Team",
      color: "#000000",
      sortOrder: 999,
      cyclesEnabled: false,
      triageEnabled: false,
      issueCounter: 1,
    });
    await WorkflowStateModel.create({
      id: STATE_BACKLOG,
      workspaceId: WORKSPACE_ID,
      teamId: TEAM_ID,
      name: "Backlog",
      color: "#888",
      category: "backlog",
      position: 0,
    });
    const issued = await createSession(ADMIN_USER_ID, WORKSPACE_ID, { userAgent: "vitest" });
    adminCookie = `access_token=${issued.accessToken}`;
  });

  afterAll(async () => {
    await Promise.all([
      TeamModel.deleteOne({ id: TEAM_ID, workspaceId: WORKSPACE_ID }),
      WorkflowStateModel.deleteMany({ teamId: TEAM_ID, workspaceId: WORKSPACE_ID }),
      IssueModel.deleteMany({ id: { $in: createdIssueIds } }),
      ProjectModel.deleteMany({ id: { $in: createdProjectIds } }),
      MilestoneModel.deleteMany({ id: { $in: createdMilestoneIds } }),
      LabelModel.deleteMany({ id: { $in: createdLabelIds } }),
      SyncActionModel.deleteMany({
        modelId: { $in: [...createdIssueIds, ...createdProjectIds, ...createdMilestoneIds, ...createdLabelIds] },
      }),
    ]);
    await disconnectDb();
  });

  function mutate(cookie: string, transactions: unknown[]) {
    return request(app)
      .post("/api/sync/mutation")
      .set("Cookie", cookie)
      .send({ clientId: "vitest-cascade", transactions });
  }

  function tx(kind: string, modelName: string, modelId: string, payload?: Record<string, unknown>) {
    return {
      id: randomUUID(),
      kind,
      modelName,
      modelId,
      ...(payload ? { payload } : {}),
      batchIndex: 0,
      createdAt: new Date().toISOString(),
      status: "executing",
    };
  }

  async function createTestIssue(extra: Record<string, unknown> = {}) {
    const id = randomUUID();
    createdIssueIds.push(id);
    const res = await mutate(adminCookie, [
      tx("create", "Issue", id, {
        id,
        identifier: "X-1",
        number: 1,
        teamId: TEAM_ID,
        title: "Cascade test issue",
        stateId: STATE_BACKLOG,
        priority: 0,
        creatorId: ADMIN_USER_ID,
        labelIds: [],
        subscriberIds: [],
        sortOrder: 1000,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        ...extra,
      }),
    ]);
    expect(res.body.ok).toBe(true);
    return id;
  }

  async function createTestProject(extra: Record<string, unknown> = {}) {
    const id = randomUUID();
    createdProjectIds.push(id);
    const res = await mutate(adminCookie, [
      tx("create", "Project", id, {
        id,
        name: "Cascade Test Project",
        color: "#123456",
        statusCategory: "started",
        health: "noUpdate",
        priority: 0,
        memberIds: [],
        teamIds: [TEAM_ID],
        sortOrder: 5000,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        ...extra,
      }),
    ]);
    expect(res.body.ok).toBe(true);
    return id;
  }

  it("deleting a Project clears Issue.projectId, emitted as a real SyncAction", async () => {
    const projectId = await createTestProject();
    const issueId = await createTestIssue({ projectId });

    const res = await mutate(adminCookie, [tx("delete", "Project", projectId)]);
    expect(res.body.ok).toBe(true);

    const issue = await IssueModel.findOne({ workspaceId: WORKSPACE_ID, id: issueId }).lean();
    expect(issue?.projectId).toBeUndefined();

    const action = await SyncActionModel.findOne({ workspaceId: WORKSPACE_ID, modelName: "Issue", modelId: issueId })
      .sort({ syncId: -1 })
      .lean();
    expect(action).toMatchObject({ action: "U", data: { id: issueId, projectId: null } });
  });

  it("deleting a Project cascades to its Milestones (deleted) and their issues' milestoneId (cleared)", async () => {
    const projectId = await createTestProject();
    const milestoneId = randomUUID();
    createdMilestoneIds.push(milestoneId);
    await mutate(adminCookie, [
      tx("create", "Milestone", milestoneId, {
        id: milestoneId,
        projectId,
        name: "Cascade test milestone",
        sortOrder: 1,
      }),
    ]);
    const issueId = await createTestIssue({ projectId, milestoneId });

    const res = await mutate(adminCookie, [tx("delete", "Project", projectId)]);
    expect(res.body.ok).toBe(true);

    const milestone = await MilestoneModel.findOne({ workspaceId: WORKSPACE_ID, id: milestoneId }).lean();
    expect(milestone).toBeNull();

    const issue = await IssueModel.findOne({ workspaceId: WORKSPACE_ID, id: issueId }).lean();
    expect(issue?.milestoneId).toBeUndefined();

    const milestoneDeleteAction = await SyncActionModel.findOne({
      workspaceId: WORKSPACE_ID,
      modelName: "Milestone",
      modelId: milestoneId,
      action: "D",
    }).lean();
    expect(milestoneDeleteAction).not.toBeNull();
  });

  it("deleting a Project also removes its ProjectUpdates", async () => {
    const projectId = await createTestProject();
    const updateId = randomUUID();
    await mutate(adminCookie, [
      tx("create", "ProjectUpdate", updateId, {
        id: updateId,
        projectId,
        authorId: ADMIN_USER_ID,
        health: "onTrack",
        body: "Cascade test update",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    ]);

    await mutate(adminCookie, [tx("delete", "Project", projectId)]);

    const update = await ProjectUpdateModel.findOne({ workspaceId: WORKSPACE_ID, id: updateId }).lean();
    expect(update).toBeNull();
  });

  it("deleting a Label pulls it out of Issue.labelIds and Project.labelIds, echoed as the full resulting array", async () => {
    const labelId = randomUUID();
    createdLabelIds.push(labelId);
    await mutate(adminCookie, [
      tx("create", "Label", labelId, { id: labelId, name: "Cascade test label", color: "#f00", isGroup: false }),
    ]);
    const issueId = await createTestIssue({ labelIds: [labelId] });
    const projectId = await createTestProject({ labelIds: [labelId] });

    const res = await mutate(adminCookie, [tx("delete", "Label", labelId)]);
    expect(res.body.ok).toBe(true);

    const issue = await IssueModel.findOne({ workspaceId: WORKSPACE_ID, id: issueId }).lean();
    expect(issue?.labelIds).toEqual([]);
    const project = await ProjectModel.findOne({ workspaceId: WORKSPACE_ID, id: projectId }).lean();
    expect(project?.labelIds).toEqual([]);

    const action = await SyncActionModel.findOne({ workspaceId: WORKSPACE_ID, modelName: "Issue", modelId: issueId, action: "U" })
      .sort({ syncId: -1 })
      .lean();
    expect(action?.data).toMatchObject({ id: issueId, labelIds: [] });
  });

  it("deleting a User revokes their sessions and clears their assignments", async () => {
    const userId = randomUUID();
    await UserModel.create({
      id: userId,
      workspaceId: WORKSPACE_ID,
      email: `${userId}@example.test`,
      name: "Cascade Test User",
      displayName: "Cascade Test User",
      initials: "CT",
      avatarColor: "#000000",
      role: "member",
    });
    await AuthCredentialModel.create({ userId, passwordHash: "not-a-real-hash" });
    await assignSystemRole(userId, WORKSPACE_ID, "member");
    const issued = await createSession(userId, WORKSPACE_ID, { userAgent: "vitest" });
    const issueId = await createTestIssue({ assigneeId: userId, subscriberIds: [userId] });

    expect(await getActiveSession(issued.sessionId)).not.toBeNull();

    const res = await mutate(adminCookie, [tx("delete", "User", userId)]);
    expect(res.body.ok).toBe(true);

    expect(await getActiveSession(issued.sessionId)).toBeNull();
    expect(await AuthCredentialModel.findOne({ userId }).lean()).toBeNull();
    expect(await WorkspaceMembershipModel.findOne({ workspaceId: WORKSPACE_ID, userId }).lean()).toBeNull();
    expect(await RoleAssignmentModel.findOne({ workspaceId: WORKSPACE_ID, userId }).lean()).toBeNull();
    expect(await AttributeAssignmentModel.findOne({ workspaceId: WORKSPACE_ID, userId }).lean()).toBeNull();

    const issue = await IssueModel.findOne({ workspaceId: WORKSPACE_ID, id: issueId }).lean();
    expect(issue?.assigneeId).toBeUndefined();
    expect(issue?.subscriberIds).toEqual([]);
  });

  it("keeps assigneeId equal to the first of assigneeIds, whichever field a write sets", async () => {
    const a = randomUUID();
    const b = randomUUID();
    const issueId = await createTestIssue({ assigneeIds: [a, b, a] });
    const read = async () => IssueModel.findOne({ workspaceId: WORKSPACE_ID, id: issueId }).lean();

    // Created with a list: duplicates dropped, the first is the single assignee.
    expect((await read())?.assigneeIds).toEqual([a, b]);
    expect((await read())?.assigneeId).toBe(a);

    // A single-assignee write (MCP, a menu) replaces the whole list.
    expect((await mutate(adminCookie, [tx("update", "Issue", issueId, { assigneeId: b })])).body.ok).toBe(true);
    expect((await read())?.assigneeIds).toEqual([b]);
    expect((await read())?.assigneeId).toBe(b);

    // A list write moves assigneeId with it.
    expect((await mutate(adminCookie, [tx("update", "Issue", issueId, { assigneeIds: [a, b] })])).body.ok).toBe(true);
    expect((await read())?.assigneeId).toBe(a);

    // Clearing either field clears both.
    expect((await mutate(adminCookie, [tx("update", "Issue", issueId, { assigneeId: null })])).body.ok).toBe(true);
    expect((await read())?.assigneeIds).toBeUndefined();
    expect((await read())?.assigneeId).toBeUndefined();
  });

  it("deleting a User takes them out of assigneeIds and moves assigneeId to the next person", async () => {
    const leaving = randomUUID();
    const staying = randomUUID();
    await UserModel.create({
      id: leaving,
      workspaceId: WORKSPACE_ID,
      email: `${leaving}@example.test`,
      name: "Leaving",
      displayName: "Leaving",
      initials: "LV",
      avatarColor: "#000000",
      role: "member",
    });
    const shared = await createTestIssue({ assigneeIds: [leaving, staying] });
    const alone = await createTestIssue({ assigneeIds: [leaving] });

    expect((await mutate(adminCookie, [tx("delete", "User", leaving)])).body.ok).toBe(true);

    const sharedRow = await IssueModel.findOne({ workspaceId: WORKSPACE_ID, id: shared }).lean();
    expect(sharedRow?.assigneeIds).toEqual([staying]);
    expect(sharedRow?.assigneeId).toBe(staying);
    const aloneRow = await IssueModel.findOne({ workspaceId: WORKSPACE_ID, id: alone }).lean();
    expect(aloneRow?.assigneeIds).toBeUndefined();
    expect(aloneRow?.assigneeId).toBeUndefined();
  });
});
