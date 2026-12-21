import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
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
import { McpServiceActor } from "../src/core/authz/serviceActor";
import { runTool } from "../src/modules/mcp/tools";
import { IssueModel } from "../src/modules/issues";
import { createSession } from "../src/modules/auth/service";
import { UserModel } from "../src/modules/users";
import { WorkspaceMembershipModel, WorkspaceModel, WorkspaceSettingsModel } from "../src/modules/workspaces";

/**
 * Phase 19 acceptance tests - project-level access (modelled on the reference build's
 * test/projectAccess.test.ts, trimmed to the models this app has).
 *
 * Runs in its OWN disposable workspace with enforcement switched on. The setting is per workspace,
 * so nothing here can change what another test file - running concurrently against the same
 * cluster, in `ws-synquic` - observes.
 */

type Row = { model: string; data: Record<string, unknown> };
function parseNdjson(body: string): Row[] {
  return body
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line))
    .filter((row) => row._trailer !== true);
}
const now = () => new Date().toISOString();

describe("project-level access (Phase 19)", { timeout: 120_000 }, () => {
  const app = createApp();
  const WORKSPACE_ID = `ws-access-${randomUUID().slice(0, 8)}`;
  let adminId: string;
  let adminCookie: string;
  const users = {} as Record<"manager" | "member" | "viewer" | "outsider", { id: string; cookie: string }>;

  const teamId = `t-access-${randomUUID().slice(0, 8)}`;
  const openTeamId = `t-open-${randomUUID().slice(0, 8)}`;
  const projectId = `p-access-${randomUUID().slice(0, 8)}`;
  const otherProjectId = `p-other-${randomUUID().slice(0, 8)}`;
  const stateId = `s-access-${randomUUID().slice(0, 8)}`;

  function mutate(cookie: string, ...transactions: unknown[]) {
    return request(app).post("/api/sync/mutation").set("Cookie", cookie).send({ clientId: "vitest-access", transactions });
  }
  function tx(kind: string, modelName: string, modelId: string, payload?: Record<string, unknown>) {
    return { id: randomUUID(), kind, modelName, modelId, payload, batchIndex: 0, createdAt: now(), status: "executing" };
  }
  const firstRejection = (body: { rejected?: Record<string, string> }) => Object.values(body.rejected ?? {})[0] ?? "";

  async function bootstrap(cookie: string) {
    const res = await request(app).get("/api/sync/bootstrap").set("Cookie", cookie);
    expect(res.status).toBe(200);
    return res.text;
  }
  async function visible(cookie: string, model: string): Promise<string[]> {
    return parseNdjson(await bootstrap(cookie))
      .filter((row) => row.model === model)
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
  const makeMember = (name: string) => makeUser(name, "member");

  async function roleId(name: string): Promise<string> {
    const role = await RoleModel.findOne({ workspaceId: WORKSPACE_ID, name, kind: "project" }).lean();
    return String(role!._id);
  }

  function issue(id: string, extra: Record<string, unknown>) {
    return tx("create", "Issue", id, {
      id,
      teamId,
      stateId,
      title: `Access test ${id}`,
      identifier: "ACC-0",
      number: 0,
      priority: 0,
      sortOrder: 1,
      labelIds: [],
      subscriberIds: [],
      creatorId: adminId,
      createdAt: now(),
      updatedAt: now(),
      ...extra,
    });
  }

  beforeAll(async () => {
    await connectDb();
    await WorkspaceModel.create({
      id: WORKSPACE_ID,
      workspaceId: WORKSPACE_ID,
      slug: WORKSPACE_ID,
      name: "Access test workspace",
      createdAt: now(),
    });
    await WorkspaceSettingsModel.create({ workspaceId: WORKSPACE_ID, projectAccessEnforced: true });
    await ensureSystemRolesForWorkspace(WORKSPACE_ID);

    const admin = await makeUser("Access Admin", "admin");
    adminId = admin.id;
    adminCookie = admin.cookie;
    [users.manager, users.member, users.viewer, users.outsider] = await Promise.all([
      makeMember("Access Manager"),
      makeMember("Access Member"),
      makeMember("Access Viewer"),
      makeMember("Access Outsider"),
    ]);

    const stamp = now();
    const team = (id: string, key: string, extra: Record<string, unknown>) =>
      tx("create", "Team", id, {
        id,
        key,
        name: id,
        icon: "Team",
        color: "#000000",
        sortOrder: 99,
        cyclesEnabled: false,
        triageEnabled: false,
        issueCounter: 0,
        createdAt: stamp,
        updatedAt: stamp,
        ...extra,
      });
    const res = await mutate(
      adminCookie,
      team(teamId, `AC${randomUUID().slice(0, 3).toUpperCase()}`, {
        memberIds: [adminId, users.manager.id, users.member.id, users.viewer.id],
      }),
      team(openTeamId, `OP${randomUUID().slice(0, 3).toUpperCase()}`, {}),
      tx("create", "WorkflowState", stateId, {
        id: stateId,
        teamId,
        name: "Todo",
        color: "#e2e2e2",
        category: "unstarted",
        position: 0,
        createdAt: stamp,
        updatedAt: stamp,
      }),
      ...[projectId, otherProjectId].map((id) =>
        tx("create", "Project", id, {
          id,
          name: id,
          icon: "📦",
          color: "#000000",
          statusCategory: "started",
          health: "noUpdate",
          priority: 0,
          memberIds: [],
          teamIds: [teamId],
          sortOrder: 1,
          createdAt: stamp,
          updatedAt: stamp,
        }),
      ),
    );
    expect(res.body.ok, JSON.stringify(res.body)).toBe(true);

    for (const [who, role] of [
      ["manager", "Project manager"],
      ["member", "Project member"],
      ["viewer", "Project viewer"],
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

  describe("reads", () => {
    it("shows each person only the projects they're on; admins see all", async () => {
      expect(await visible(users.member.cookie, "Project")).toContain(projectId);
      expect(await visible(users.member.cookie, "Project")).not.toContain(otherProjectId);
      expect(await visible(users.outsider.cookie, "Project")).not.toContain(projectId);
      const adminProjects = await visible(adminCookie, "Project");
      expect(adminProjects).toContain(projectId);
      expect(adminProjects).toContain(otherProjectId);
    });

    it("shows teams to their members, and teams without a member list to everyone", async () => {
      expect(await visible(users.member.cookie, "Team")).toContain(teamId);
      expect(await visible(users.outsider.cookie, "Team")).not.toContain(teamId);
      expect(await visible(users.outsider.cookie, "Team")).toContain(openTeamId);
      expect(await visible(users.outsider.cookie, "WorkflowState")).not.toContain(stateId);
    });

    it("scopes issues to their project, or their team when they have none - and comments follow", async () => {
      const inProject = randomUUID();
      const inOther = randomUUID();
      const teamOnly = randomUUID();
      const comment = randomUUID();
      const res = await mutate(
        adminCookie,
        issue(inProject, { projectId }),
        issue(inOther, { projectId: otherProjectId }),
        issue(teamOnly, {}),
        tx("create", "Comment", comment, { id: comment, issueId: inOther, authorId: adminId, body: "secret", createdAt: now(), updatedAt: now() }),
      );
      expect(res.body.ok, JSON.stringify(res.body)).toBe(true);

      const memberIssues = await visible(users.member.cookie, "Issue");
      expect(memberIssues).toContain(inProject);
      expect(memberIssues).toContain(teamOnly);
      expect(memberIssues).not.toContain(inOther);
      expect(await visible(users.member.cookie, "Comment")).not.toContain(comment);

      const outsiderIssues = await visible(users.outsider.cookie, "Issue");
      expect(outsiderIssues).not.toContain(inProject);
      expect(outsiderIssues).not.toContain(teamOnly);
      expect(await visible(adminCookie, "Comment")).toContain(comment);
    });

    it("puts an access fingerprint in the bootstrap trailer and /api/sync/access, equal to each other", async () => {
      const lines = (await bootstrap(users.member.cookie)).trim().split("\n");
      const trailer = JSON.parse(lines[lines.length - 1]);
      const res = await request(app).get("/api/sync/access").set("Cookie", users.member.cookie);
      expect(res.status).toBe(200);
      expect(trailer.accessFingerprint).toBe(res.body.data.fingerprint);
      const outsider = await request(app).get("/api/sync/access").set("Cookie", users.outsider.cookie);
      expect(outsider.body.data.fingerprint).not.toBe(res.body.data.fingerprint);
    });

    it("reports workspace and per-project permissions on /auth/me", async () => {
      const res = await request(app).get("/auth/me").set("Cookie", users.manager.cookie);
      expect(res.status).toBe(200);
      expect(res.body.data.projectPermissions[projectId]).toContain("project:manage");
      expect(res.body.data.workspacePermissions).not.toContain("project:manage");
    });

    it("keeps admins seeing everything without any project role", async () => {
      const me = await request(app).get("/auth/me").set("Cookie", adminCookie);
      expect(me.body.data.workspacePermissions).toContain("workspace:see_all");
    });
  });

  describe("writes", () => {
    it("lets members work on issues in their project, but not viewers", async () => {
      const id = randomUUID();
      expect((await mutate(adminCookie, issue(id, { projectId }))).body.ok).toBe(true);

      const asMember = await mutate(users.member.cookie, tx("update", "Issue", id, { title: "Member edit" }));
      expect(asMember.body.ok, JSON.stringify(asMember.body)).toBe(true);

      const asViewer = await mutate(users.viewer.cookie, tx("update", "Issue", id, { title: "Viewer edit" }));
      expect(firstRejection(asViewer.body)).toMatch(/Not authorized/);
    });

    it("treats a project you're not on as if it didn't exist", async () => {
      const id = randomUUID();
      expect((await mutate(adminCookie, issue(id, { projectId: otherProjectId }))).body.ok).toBe(true);

      const update = await mutate(users.member.cookie, tx("update", "Issue", id, { title: "Sneaky" }));
      expect(firstRejection(update.body)).toMatch(/Unknown Issue/);

      const create = await mutate(users.member.cookie, issue(randomUUID(), { projectId: otherProjectId }));
      expect(firstRejection(create.body)).toMatch(/Not authorized to create Issue/);
    });

    it("refuses moving an issue into a project you're not on", async () => {
      const id = randomUUID();
      expect((await mutate(adminCookie, issue(id, { projectId }))).body.ok).toBe(true);
      const move = await mutate(users.member.cookie, tx("update", "Issue", id, { projectId: otherProjectId }));
      expect(firstRejection(move.body)).toMatch(/Not authorized to update Issue/);
    });

    it("lets the project manager edit the project - members can't - and only theirs", async () => {
      const managerEdit = await mutate(users.manager.cookie, tx("update", "Project", projectId, { summary: "Managed" }));
      expect(managerEdit.body.ok, JSON.stringify(managerEdit.body)).toBe(true);

      const memberEdit = await mutate(users.member.cookie, tx("update", "Project", projectId, { summary: "Nope" }));
      expect(firstRejection(memberEdit.body)).toMatch(/Not authorized/);

      const elsewhere = await mutate(users.manager.cookie, tx("update", "Project", otherProjectId, { summary: "Nope" }));
      expect(firstRejection(elsewhere.body)).toMatch(/Unknown Project/);
    });

    it("makes a non-admin who creates a project its manager", async () => {
      // Needs project:manage workspace-wide, which a plain member doesn't hold.
      const creator = await makeMember("Access Creator");
      const grant = await RoleModel.create({ workspaceId: WORKSPACE_ID, name: `creators-${randomUUID().slice(0, 6)}`, kind: "workspace", attributeIds: [] });
      const projectAttr = await (await import("../src/core/authz")).AttributeModel.findOne({ key: "project:manage" }).lean();
      await RoleModel.updateOne({ _id: grant._id }, { $set: { attributeIds: [projectAttr!._id] } });
      await RoleAssignmentModel.create({ userId: creator.id, roleId: grant._id, workspaceId: WORKSPACE_ID });

      const id = `p-created-${randomUUID().slice(0, 8)}`;
      const stamp = now();
      const created = await mutate(
        creator.cookie,
        tx("create", "Project", id, {
          id, name: id, icon: "📦", color: "#000000", statusCategory: "started", health: "noUpdate", priority: 0,
          memberIds: [], teamIds: [], sortOrder: 1, createdAt: stamp, updatedAt: stamp,
        }),
      );
      expect(created.body.ok, JSON.stringify(created.body)).toBe(true);
      expect(await visible(creator.cookie, "Project")).toContain(id);
    });
  });

  describe("people", () => {
    it("lets a project manager add people to their project, but not a member", async () => {
      const newcomer = await makeMember("Access Newcomer");
      const byMember = await request(app)
        .put(`/access/projects/${projectId}/people/${newcomer.id}`)
        .set("Cookie", users.member.cookie)
        .send({ roleId: await roleId("Project viewer") });
      expect(byMember.status).toBe(403);

      const byManager = await request(app)
        .put(`/access/projects/${projectId}/people/${newcomer.id}`)
        .set("Cookie", users.manager.cookie)
        .send({ roleId: await roleId("Project viewer") });
      expect(byManager.status, JSON.stringify(byManager.body)).toBe(200);
      expect(await visible(newcomer.cookie, "Project")).toContain(projectId);
      // The member picker stays in step.
      const projectRow = parseNdjson(await bootstrap(adminCookie)).find((r) => r.model === "Project" && r.data.id === projectId)!;
      expect(projectRow.data.memberIds).toContain(newcomer.id);

      const removed = await request(app).delete(`/access/projects/${projectId}/people/${newcomer.id}`).set("Cookie", users.manager.cookie);
      expect(removed.status).toBe(200);
      expect(await visible(newcomer.cookie, "Project")).not.toContain(projectId);
    });

    it("lets anyone who can see a project read its people, and hides it from everyone else", async () => {
      const asViewer = await request(app).get(`/access/projects/${projectId}/people`).set("Cookie", users.viewer.cookie);
      expect(asViewer.status).toBe(200);
      expect(asViewer.body.data.length).toBeGreaterThan(0);
      const asOutsider = await request(app).get(`/access/projects/${projectId}/people`).set("Cookie", users.outsider.cookie);
      expect(asOutsider.status).toBe(404);
    });

    it("does not fail role setup when a custom role already uses a project role's name", async () => {
      const other = `ws-collide-${randomUUID().slice(0, 8)}`;
      try {
        await RoleModel.create({ workspaceId: other, name: "Project viewer", kind: "workspace", isSystem: false, attributeIds: [] });
        await expect(ensureSystemRolesForWorkspace(other)).resolves.toBeUndefined();
      } finally {
        await RoleModel.deleteMany({ workspaceId: other });
      }
    });

    it("keeps the member picker and project roles in step", async () => {
      const addition = await makeMember("Access Picked");
      const res = await mutate(
        users.manager.cookie,
        tx("update", "Project", projectId, { memberIds: [users.manager.id, users.member.id, users.viewer.id, addition.id] }),
      );
      expect(res.body.ok, JSON.stringify(res.body)).toBe(true);
      expect(await visible(addition.cookie, "Project")).toContain(projectId);

      const byMember = await mutate(users.member.cookie, tx("update", "Project", projectId, { memberIds: [] }));
      expect(firstRejection(byMember.body)).toMatch(/Not authorized/);
    });

    it("lets an admin set a member's teams, and refuses anyone else", async () => {
      const person = await makeMember("Access Teams");
      const teams = await request(app).put(`/access/members/${person.id}/teams`).set("Cookie", adminCookie).send({ teamIds: [teamId] });
      expect(teams.status, JSON.stringify(teams.body)).toBe(200);
      expect(await visible(person.cookie, "Team")).toContain(teamId);

      const forbidden = await request(app).put(`/access/members/${person.id}/teams`).set("Cookie", users.manager.cookie).send({ teamIds: [] });
      expect(forbidden.status).toBe(403);
    });
  });

  describe("event stream", () => {
    function openStream(cookie: string, since: number, access?: string) {
      const server = http.createServer(app).listen(0);
      const events: { event: string; data: string }[] = [];
      const { port } = server.address() as AddressInfo;
      const req = http.request({
        host: "127.0.0.1",
        port,
        path: `/api/sync/events?since=${since}${access ? `&access=${access}` : ""}`,
        headers: { Cookie: cookie, Accept: "text/event-stream" },
      });
      req.on("response", (res) => {
        res.setEncoding("utf8");
        let buffer = "";
        res.on("data", (chunk: string) => {
          buffer += chunk;
          const frames = buffer.split("\n\n");
          buffer = frames.pop() ?? "";
          for (const frame of frames) {
            const event = /^event: (.*)$/m.exec(frame)?.[1];
            const data = /^data: (.*)$/m.exec(frame)?.[1] ?? "";
            if (event) events.push({ event, data });
          }
        });
      });
      req.end();
      return { events, close: () => { req.destroy(); server.close(); } };
    }
    const waitFor = async (check: () => boolean, ms: number) => {
      const until = Date.now() + ms;
      while (!check() && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
    };
    const lastSyncId = async () => (await WorkspaceCounterModel.findById(WORKSPACE_ID).lean<{ lastSyncId: number }>())?.lastSyncId ?? 0;

    it("tells an open stream its access changed when its person is taken off a project", async () => {
      const person = await makeMember("Access Streamer");
      await request(app)
        .put(`/access/projects/${projectId}/people/${person.id}`)
        .set("Cookie", adminCookie)
        .send({ roleId: await roleId("Project viewer") })
        .expect(200);
      const stream = openStream(person.cookie, await lastSyncId());
      try {
        await waitFor(() => stream.events.some((e) => e.event === "handshake"), 15_000);
        await request(app).delete(`/access/projects/${projectId}/people/${person.id}`).set("Cookie", adminCookie).expect(200);
        await waitFor(() => stream.events.some((e) => e.event === "access_changed"), 30_000);
        expect(stream.events.map((e) => e.event)).toContain("access_changed");
      } finally {
        stream.close();
      }
    });

    it("answers a stale fingerprint on connect with access_changed straight away", async () => {
      const stream = openStream(users.member.cookie, await lastSyncId(), "not-the-fingerprint");
      try {
        await waitFor(() => stream.events.some((e) => e.event === "access_changed"), 15_000);
        expect(stream.events.map((e) => e.event)).toContain("access_changed");
      } finally {
        stream.close();
      }
    });

    it("withholds changes to rows the subscriber can't see, delivers the ones they can", async () => {
      const visibleId = randomUUID();
      const hiddenId = randomUUID();
      const stream = openStream(users.member.cookie, await lastSyncId());
      try {
        await waitFor(() => stream.events.some((e) => e.event === "handshake"), 15_000);
        await mutate(adminCookie, issue(hiddenId, { projectId: otherProjectId }), issue(visibleId, { projectId }));
        await waitFor(() => stream.events.some((e) => e.data.includes(visibleId)), 15_000);
        const actions = stream.events.filter((e) => e.event === "action").map((e) => e.data);
        expect(actions.some((d) => d.includes(visibleId))).toBe(true);
        expect(actions.some((d) => d.includes(hiddenId))).toBe(false);
      } finally {
        stream.close();
      }
    });

    it("sends a delete when a row moves out of view, and the full row when it moves in", async () => {
      const id = randomUUID();
      await mutate(adminCookie, issue(id, { projectId }));
      const stream = openStream(users.member.cookie, await lastSyncId());
      try {
        await waitFor(() => stream.events.some((e) => e.event === "handshake"), 15_000);
        await mutate(adminCookie, tx("update", "Issue", id, { projectId: otherProjectId }));
        await waitFor(() => stream.events.some((e) => e.data.includes(id)), 15_000);
        const out = JSON.parse(stream.events.find((e) => e.data.includes(id))!.data);
        expect(out).toMatchObject({ modelName: "Issue", modelId: id, action: "D" });

        await mutate(adminCookie, tx("update", "Issue", id, { projectId }));
        await waitFor(() => stream.events.filter((e) => e.data.includes(id)).length >= 2, 15_000);
        const back = JSON.parse(stream.events.filter((e) => e.data.includes(id))[1].data);
        expect(back).toMatchObject({ modelName: "Issue", modelId: id, action: "I" });
        expect(back.data).toMatchObject({ id, projectId, title: expect.any(String) });
      } finally {
        stream.close();
      }
    });

    it("records where each action's row sits, so the stream can place it", async () => {
      const id = randomUUID();
      expect((await mutate(adminCookie, issue(id, { projectId }))).body.ok).toBe(true);
      expect((await mutate(adminCookie, tx("update", "Issue", id, { projectId: otherProjectId }))).body.ok).toBe(true);
      const actions = await SyncActionModel.find({ workspaceId: WORKSPACE_ID, modelId: id }).sort({ syncId: 1 }).lean<Record<string, unknown>[]>();
      expect(actions[0]).toMatchObject({ action: "I", access: { p: projectId, t: teamId } });
      expect(actions[1]).toMatchObject({ action: "U", access: { p: otherProjectId }, accessPrev: { p: projectId } });
    });
  });

  describe("MCP reads", () => {
    it("scope an agent acting for a member to what that member can read; the service identity reads all", async () => {
      const inProject = randomUUID();
      const inOther = randomUUID();
      expect((await mutate(adminCookie, issue(inProject, { projectId }), issue(inOther, { projectId: otherProjectId }))).body.ok).toBe(true);
      const idents = Object.fromEntries(
        (await IssueModel.find({ workspaceId: WORKSPACE_ID, id: { $in: [inProject, inOther] } }).lean<{ id: string; identifier: string }[]>()).map((i) => [i.id, i.identifier]),
      );
      const asMember = { actor: { id: users.member.id, displayName: "Access Member" }, workspaceId: WORKSPACE_ID };
      const service = { actor: new McpServiceActor(WORKSPACE_ID), workspaceId: WORKSPACE_ID };

      const memberList = await runTool("list_issues", { limit: 100 }, asMember);
      expect(memberList.text).toContain(idents[inProject]);
      expect(memberList.text).not.toContain(idents[inOther]);
      expect((await runTool("get_issue", { identifier: idents[inOther] }, asMember)).isError).toBe(true);
      expect((await runTool("get_issue", { identifier: idents[inProject] }, asMember)).isError).toBe(false);
      expect((await runTool("list_comments", { identifier: idents[inOther] }, asMember)).isError).toBe(true);
      expect((await runTool("list_projects", {}, asMember)).text).not.toContain(otherProjectId);
      expect((await runTool("list_teams", {}, { actor: { id: users.outsider.id, displayName: "x" }, workspaceId: WORKSPACE_ID })).text).not.toContain(teamId);

      const all = await runTool("list_issues", { limit: 100 }, service);
      expect(all.text).toContain(idents[inProject]);
      expect(all.text).toContain(idents[inOther]);
    });
  });

  describe("teams (team admin)", () => {
    const teamRow = (id: string, extra: Record<string, unknown> = {}) => ({
      id, key: `TD${randomUUID().slice(0, 3).toUpperCase()}`, name: id, icon: "Team", color: "#000000", sortOrder: 99,
      cyclesEnabled: false, triageEnabled: false, issueCounter: 0, createdAt: now(), updatedAt: now(), ...extra,
    });
    const projectRow = (id: string, teamIds: string[]) => ({
      id, name: id, icon: "📦", color: "#000000", statusCategory: "started", health: "noUpdate", priority: 0,
      memberIds: [], teamIds, sortOrder: 1, createdAt: now(), updatedAt: now(),
    });

    it("deleting a team removes its issues, its own projects and statuses, and unlinks shared projects - admin only", async () => {
      const doomed = `t-doomed-${randomUUID().slice(0, 6)}`;
      const keep = `t-keep-${randomUUID().slice(0, 6)}`;
      const doomedState = `s-doomed-${randomUUID().slice(0, 6)}`;
      const ownProject = `p-own-${randomUUID().slice(0, 6)}`;
      const sharedProject = `p-shared-${randomUUID().slice(0, 6)}`;
      const issueId = randomUUID();
      const created = await mutate(
        adminCookie,
        tx("create", "Team", doomed, teamRow(doomed)),
        tx("create", "Team", keep, teamRow(keep)),
        tx("create", "WorkflowState", doomedState, { id: doomedState, teamId: doomed, name: "Todo", color: "#e2e2e2", category: "unstarted", position: 0, createdAt: now(), updatedAt: now() }),
        tx("create", "Project", ownProject, projectRow(ownProject, [doomed])),
        tx("create", "Project", sharedProject, projectRow(sharedProject, [doomed, keep])),
      );
      expect(created.body.ok, JSON.stringify(created.body)).toBe(true);
      expect((await mutate(adminCookie, { ...issue(issueId, { teamId: doomed, stateId: doomedState }) })).body.ok).toBe(true);

      // A member (no team:delete) is refused; the team is untouched.
      const refused = await mutate(users.member.cookie, tx("delete", "Team", doomed));
      expect(firstRejection(refused.body)).toMatch(/Not authorized|Unknown Team/);

      const deleted = await mutate(adminCookie, tx("delete", "Team", doomed));
      expect(deleted.body.ok, JSON.stringify(deleted.body)).toBe(true);
      expect(await visible(adminCookie, "Team")).not.toContain(doomed);
      expect(await visible(adminCookie, "Issue")).not.toContain(issueId);
      expect(await visible(adminCookie, "WorkflowState")).not.toContain(doomedState);
      const projects = await visible(adminCookie, "Project");
      expect(projects).not.toContain(ownProject);
      expect(projects).toContain(sharedProject);
      const shared = parseNdjson(await bootstrap(adminCookie)).find((r) => r.model === "Project" && r.data.id === sharedProject)!;
      expect(shared.data.teamIds).toEqual([keep]);
    });

    it("lets someone granted team:manage create a team (and its statuses) even with project access on", async () => {
      const creator = await makeMember("Access TeamMaker");
      const role = await RoleModel.create({ workspaceId: WORKSPACE_ID, name: `teammakers-${randomUUID().slice(0, 6)}`, kind: "workspace", attributeIds: [] });
      const attr = await (await import("../src/core/authz")).AttributeModel.findOne({ key: "team:manage" }).lean();
      await RoleModel.updateOne({ _id: role._id }, { $set: { attributeIds: [attr!._id] } });
      await RoleAssignmentModel.create({ userId: creator.id, roleId: role._id, workspaceId: WORKSPACE_ID });

      const id = `t-made-${randomUUID().slice(0, 6)}`;
      const stateId2 = `s-made-${randomUUID().slice(0, 6)}`;
      const res = await mutate(
        creator.cookie,
        tx("create", "Team", id, teamRow(id, { memberIds: [creator.id] })),
        tx("create", "WorkflowState", stateId2, { id: stateId2, teamId: id, name: "Todo", color: "#e2e2e2", category: "unstarted", position: 0, createdAt: now(), updatedAt: now() }),
      );
      expect(res.body.ok, JSON.stringify(res.body)).toBe(true);
      expect(await visible(creator.cookie, "Team")).toContain(id);
      expect(await visible(creator.cookie, "WorkflowState")).toContain(stateId2);
    });
  });
});
