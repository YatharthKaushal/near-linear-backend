import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { connectDb, disconnectDb } from "../src/config/db";
import { AttributeAssignmentModel, AttributeModel, RoleAssignmentModel, assignSystemRole } from "../src/core/authz";
import { SyncActionModel } from "../src/core/sync-engine/models";
import { ActivityModel } from "../src/modules/activities";
import { CommentModel } from "../src/modules/comments";
import { InviteModel, InviteTokenModel } from "../src/modules/invites";
import { IssueModel } from "../src/modules/issues";
import { LabelModel } from "../src/modules/labels";
import { Grant, digest, secret } from "../src/modules/mcp/access";
import { ProjectModel } from "../src/modules/projects";
import { TeamModel } from "../src/modules/teams";
import { UserModel } from "../src/modules/users";
import { WorkflowStateModel } from "../src/modules/workflow-states";

// The management-side MCP tools (members, invites, labels, comments, project/team edits and the
// richer update_issue). A plain member holding the three management attributes drives them; a
// second plain member proves the permission gate.

const WORKSPACE_ID = "ws-synquic";
const TEAM_ID = `test-team-${randomUUID()}`;
const TEAM_KEY = `MG${randomUUID().slice(0, 4).toUpperCase()}`;
const STATE_BACKLOG = `${TEAM_ID}-backlog`;
const STATE_STARTED = `${TEAM_ID}-started`;
const managerToken = secret("key");
const plainToken = secret("key");

describe("MCP management tools", () => {
  const app = createApp();
  let managerId: string;
  let plainId: string;
  const createdIssueIds: string[] = [];
  const createdProjectIds: string[] = [];
  const createdLabelIds: string[] = [];
  const createdInviteEmails: string[] = [];
  let projectName: string;
  let projectId: string;

  function call(name: string, args: Record<string, unknown> = {}, token = managerToken) {
    return request(app)
      .post("/api/mcp")
      .set("Content-Type", "application/json")
      .set("Authorization", `Bearer ${token}`)
      .send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }));
  }
  const text = (res: request.Response): string => res.body.result.content[0].text as string;

  async function makeUser(label: string, token: string, attributes: string[]): Promise<string> {
    const id = randomUUID();
    await UserModel.create({
      id,
      workspaceId: WORKSPACE_ID,
      email: `${id}@example.test`,
      name: label,
      displayName: label,
      initials: "MT",
      avatarColor: "#000000",
      role: "member",
    });
    await assignSystemRole(id, WORKSPACE_ID, "member");
    for (const key of attributes) {
      const attribute = await AttributeModel.findOne({ key }).lean<{ _id: unknown }>();
      await AttributeAssignmentModel.create({ userId: id, attributeId: attribute._id, workspaceId: WORKSPACE_ID });
    }
    await Grant.create({ userId: id, workspaceId: WORKSPACE_ID, kind: "key", name: "test", accessHash: digest(token) });
    return id;
  }

  beforeAll(async () => {
    await connectDb();
    await TeamModel.create({
      id: TEAM_ID, workspaceId: WORKSPACE_ID, key: TEAM_KEY, name: `Manage Team ${TEAM_KEY}`, icon: "Team",
      color: "#000000", sortOrder: 999, cyclesEnabled: false, triageEnabled: false, issueCounter: 1,
    });
    await WorkflowStateModel.insertMany([
      { id: STATE_BACKLOG, workspaceId: WORKSPACE_ID, teamId: TEAM_ID, name: "Backlog", color: "#888", category: "backlog", position: 0 },
      { id: STATE_STARTED, workspaceId: WORKSPACE_ID, teamId: TEAM_ID, name: "Started", color: "#888", category: "started", position: 1 },
    ]);
    managerId = await makeUser("Manager Mcp", managerToken, ["team:manage", "project:manage", "admin:invites:manage"]);
    plainId = await makeUser("Plain Mcp", plainToken, []);
  });

  afterAll(async () => {
    const userIds = [managerId, plainId];
    await Grant.deleteMany({ userId: { $in: userIds } });
    const invites = await InviteModel.find({ workspaceId: WORKSPACE_ID, email: { $in: createdInviteEmails } }).lean<{ id: string }[]>();
    await Promise.all([
      TeamModel.deleteOne({ id: TEAM_ID, workspaceId: WORKSPACE_ID }),
      WorkflowStateModel.deleteMany({ teamId: TEAM_ID, workspaceId: WORKSPACE_ID }),
      IssueModel.deleteMany({ id: { $in: createdIssueIds } }),
      ActivityModel.deleteMany({ $or: [{ issueId: { $in: createdIssueIds } }, { projectId: { $in: createdProjectIds } }] }),
      CommentModel.deleteMany({ issueId: { $in: createdIssueIds } }),
      ProjectModel.deleteMany({ id: { $in: createdProjectIds } }),
      LabelModel.deleteMany({ id: { $in: createdLabelIds } }),
      InviteModel.deleteMany({ id: { $in: invites.map((i) => i.id) } }),
      InviteTokenModel.deleteMany({ inviteId: { $in: invites.map((i) => i.id) } }),
      SyncActionModel.deleteMany({
        modelId: { $in: [...createdIssueIds, ...createdProjectIds, ...createdLabelIds, ...invites.map((i) => i.id), TEAM_ID] },
      }),
      UserModel.deleteMany({ id: { $in: userIds } }),
      RoleAssignmentModel.deleteMany({ userId: { $in: userIds } }),
      AttributeAssignmentModel.deleteMany({ userId: { $in: userIds } }),
    ]);
    await disconnectDb();
  });

  it("advertises the new tools, with read-only annotations on reads and none destructive", async () => {
    const res = await request(app)
      .post("/api/mcp")
      .set("Content-Type", "application/json")
      .set("Authorization", `Bearer ${managerToken}`)
      .send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
    const tools = res.body.result.tools as { name: string; annotations: { readOnlyHint: boolean; destructiveHint?: boolean } }[];
    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const name of ["list_members", "create_invite", "list_labels", "create_label", "list_comments", "update_project", "update_team"]) {
      expect(byName.has(name), name).toBe(true);
    }
    expect(byName.get("list_members")!.annotations.readOnlyHint).toBe(true);
    expect(byName.get("create_issue")!.annotations.readOnlyHint).toBe(false);
    expect(tools.every((t) => t.annotations.destructiveHint !== true)).toBe(true);
  });

  it("list_members shows members and pending invites", async () => {
    const res = await call("list_members", { query: "Manager Mcp" });
    expect(res.body.result.isError).toBe(false);
    expect(text(res)).toContain("Manager Mcp");
    const all = await call("list_members");
    expect(text(all)).toContain("Plain Mcp");
  });

  it("create_label, list_labels and update_issue labels/dueDate/estimate", async () => {
    const name = `lbl-${randomUUID().slice(0, 6)}`;
    const denied = await call("create_label", { name }, plainToken);
    expect(denied.body.result.isError).toBe(true);
    expect(text(denied)).toContain("Not authorized to create Label");

    const created = await call("create_label", { name, color: "#112233", team: TEAM_KEY });
    expect(created.body.result.isError).toBe(false);
    const label = await LabelModel.findOne({ workspaceId: WORKSPACE_ID, name }).lean<{ id: string; teamId: string; color: string }>();
    createdLabelIds.push(label.id);
    expect(label).toMatchObject({ teamId: TEAM_ID, color: "#112233" });

    expect(text(await call("create_label", { name: name.toUpperCase(), team: TEAM_KEY }))).toContain("already exists");
    expect(text(await call("list_labels", { team: TEAM_KEY }))).toContain(name);

    const made = await call("create_issue", { team: TEAM_KEY, title: "Labelled" });
    const identifier = /^Created (\S+) —/.exec(text(made))![1]!;
    const issue = await IssueModel.findOne({ workspaceId: WORKSPACE_ID, identifier }).lean<{ id: string }>();
    createdIssueIds.push(issue.id);

    const unknown = await call("update_issue", { identifier, labels: ["does-not-exist"] });
    expect(unknown.body.result.isError).toBe(true);
    expect(text(unknown)).toContain("Unknown label(s): does-not-exist");

    const updated = await call("update_issue", { identifier, labels: [name], dueDate: "2026-09-30", estimate: 3 });
    expect(updated.body.result.isError).toBe(false);
    expect(await IssueModel.findOne({ id: issue.id }).lean()).toMatchObject({ labelIds: [label.id], dueDate: "2026-09-30", estimate: 3 });

    const badDate = await call("update_issue", { identifier, dueDate: "next friday" });
    expect(badDate.body.result.isError).toBe(true);

    const cleared = await call("update_issue", { identifier, labels: [], dueDate: "none", estimate: "none" });
    expect(cleared.body.result.isError).toBe(false);
    const after = await IssueModel.findOne({ id: issue.id }).lean<{ labelIds: string[]; dueDate?: string; estimate?: number }>();
    expect(after.labelIds).toEqual([]);
    expect(after.dueDate).toBeUndefined();
    expect(after.estimate).toBeUndefined();

    // list_comments
    expect(text(await call("list_comments", { identifier }))).toContain("has no comments");
    await call("add_comment", { identifier, body: "first comment" });
    const comments = await call("list_comments", { identifier });
    expect(text(comments)).toContain("Manager Mcp");
    expect(text(comments)).toContain("first comment");
  });

  it("update_project edits fields, clears with 'none', and is permission-gated", async () => {
    projectName = `Managed ${randomUUID().slice(0, 6)}`;
    const made = await call("create_project", { name: projectName, teams: [TEAM_KEY] });
    expect(made.body.result.isError).toBe(false);
    const project = await ProjectModel.findOne({ workspaceId: WORKSPACE_ID, name: projectName }).lean<{ id: string }>();
    projectId = project.id;
    createdProjectIds.push(projectId);

    const denied = await call("update_project", { project: projectName, status: "started" }, plainToken);
    expect(denied.body.result.isError).toBe(true);

    const res = await call("update_project", {
      project: projectName, status: "started", health: "atRisk", priority: "high",
      summary: "sum", targetDate: "2026-12-31", lead: "Manager Mcp",
    });
    expect(res.body.result.isError).toBe(false);
    expect(await ProjectModel.findOne({ id: projectId }).lean()).toMatchObject({
      statusCategory: "started", health: "atRisk", priority: 2, summary: "sum", targetDate: "2026-12-31", leadId: managerId,
    });

    expect(text(await call("update_project", { project: projectName, targetDate: "soon" }))).toContain("ISO date");
    const cleared = await call("update_project", { project: projectName, lead: "none", targetDate: "none" });
    expect(cleared.body.result.isError).toBe(false);
    const after = await ProjectModel.findOne({ id: projectId }).lean<{ leadId?: string; targetDate?: string }>();
    expect(after.leadId).toBeUndefined();
    expect(after.targetDate).toBeUndefined();
    expect(text(await call("update_project", { project: projectName, status: "started" }))).toContain("nothing changed");
  });

  it("update_team renames a team and refuses a duplicate name", async () => {
    const renamed = `Renamed ${TEAM_KEY}`;
    const res = await call("update_team", { team: TEAM_KEY, name: renamed, description: "desc" });
    expect(res.body.result.isError).toBe(false);
    expect(await TeamModel.findOne({ id: TEAM_ID }).lean()).toMatchObject({ name: renamed, description: "desc" });
    const denied = await call("update_team", { team: TEAM_KEY, name: "x2" }, plainToken);
    expect(denied.body.result.isError).toBe(true);
  });

  it("add_team_member / remove_team_member edit a closed team's list, refuse an open one, admin-gated", async () => {
    const user = await UserModel.findOne({ id: managerId }).lean<{ displayName: string; email: string }>();
    const hint = user!.email;
    // Open team (no member list): refused with an explanation, nothing changed.
    await TeamModel.updateOne({ id: TEAM_ID }, { $unset: { memberIds: "" } });
    const open = await call("add_team_member", { team: TEAM_KEY, member: hint });
    expect(open.body.result.isError).toBe(true);
    expect(text(open)).toContain("open to everyone");

    await TeamModel.updateOne({ id: TEAM_ID }, { $set: { memberIds: [] } });
    const added = await call("add_team_member", { team: TEAM_KEY, member: hint });
    expect(added.body.result.isError, text(added)).toBe(false);
    expect((await TeamModel.findOne({ id: TEAM_ID }).lean<{ memberIds: string[] }>())!.memberIds).toContain(managerId);
    expect(text(await call("add_team_member", { team: TEAM_KEY, member: hint }))).toContain("nothing changed");

    const denied = await call("remove_team_member", { team: TEAM_KEY, member: hint }, plainToken);
    expect(denied.body.result.isError).toBe(true);
    const removed = await call("remove_team_member", { team: TEAM_KEY, member: hint });
    expect(removed.body.result.isError, text(removed)).toBe(false);
    expect((await TeamModel.findOne({ id: TEAM_ID }).lean<{ memberIds: string[] }>())!.memberIds).not.toContain(managerId);
  });

  it("create_invite returns a working accept link, once per address, admin-gated", async () => {
    const email = `mcp-invitee-${randomUUID().slice(0, 8)}@example.test`;
    createdInviteEmails.push(email);

    const denied = await call("create_invite", { email }, plainToken);
    expect(denied.body.result.isError).toBe(true);

    expect((await call("create_invite", { email: "not-an-email" })).body.result.isError).toBe(true);

    const res = await call("create_invite", { email, role: "guest" });
    expect(res.body.result.isError).toBe(false);
    const link = /(https?:\/\/\S+\/invites\/([a-f0-9]{64})\/accept)/.exec(text(res));
    expect(link).not.toBeNull();
    expect(await InviteModel.findOne({ workspaceId: WORKSPACE_ID, email }).lean()).toMatchObject({
      role: "guest", status: "pending", invitedById: managerId,
    });
    expect(text(await call("create_invite", { email }))).toContain("already pending");
    expect(text(await call("list_members", { query: email }))).toContain(`(invited) ${email}`);

    // The link it returned actually lets the invitee join with the invited role.
    const accept = await request(app).post(`/invites/${link![2]}/accept`).send({ name: "Mcp Invitee", password: "correct horse battery" });
    expect(accept.status).toBe(200);
    const joined = await UserModel.findOne({ email }).lean<{ id: string; role: string }>();
    expect(joined.role).toBe("guest");
    await UserModel.deleteMany({ id: joined.id });
    await RoleAssignmentModel.deleteMany({ userId: joined.id });
    expect(text(await call("create_invite", { email: `${managerId}@example.test` }))).toContain("already a member");
  });

  it("ambiguous assignee or project hints are refused instead of guessing", async () => {
    const made = await call("create_issue", { team: TEAM_KEY, title: "Ambiguity" });
    const identifier = /^Created (\S+) —/.exec(text(made))![1]!;
    const issue = await IssueModel.findOne({ workspaceId: WORKSPACE_ID, identifier }).lean<{ id: string }>();
    createdIssueIds.push(issue.id);
    // "mcp" is a substring of both test members' names.
    const res = await call("update_issue", { identifier, assignee: "mcp" });
    expect(res.body.result.isError).toBe(true);
    expect(text(res)).toContain("matches several members");
  });
});
