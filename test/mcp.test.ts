import { env } from "../src/config/env";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { connectDb, disconnectDb } from "../src/config/db";
import { Grant, digest, secret } from "../src/modules/mcp/access";
import { AttributeAssignmentModel, AttributeModel, RoleAssignmentModel, assignSystemRole } from "../src/core/authz";
import { SyncActionModel } from "../src/core/sync-engine/models";
import { ActivityModel } from "../src/modules/activities";
import { CommentModel } from "../src/modules/comments";
import { IssueModel } from "../src/modules/issues";
import { ProjectModel } from "../src/modules/projects";
import { TeamModel } from "../src/modules/teams";
import { UserModel } from "../src/modules/users";
import { WorkflowStateModel } from "../src/modules/workflow-states";

// Exercise a regular user's MCP key against a disposable team in the seeded workspace.

const tokenValue = secret("key");
const WORKSPACE_ID = "ws-synquic";
const TEAM_ID = `test-team-${randomUUID()}`;
const TEAM_KEY = `TMX${randomUUID().slice(0, 6).toUpperCase()}`;
const STATE_BACKLOG = `${TEAM_ID}-backlog`;
const STATE_STARTED = `${TEAM_ID}-started`;
const STATE_COMPLETED = `${TEAM_ID}-completed`;

describe("MCP server (Phase 13)", () => {
  const app = createApp();
  let botUserId: string;
  const createdIssueIds: string[] = [];
  const createdProjectIds: string[] = [];
  const createdCommentIds: string[] = [];
  const createdTeamIds: string[] = [];
  const createdStateIds: string[] = [];

  beforeAll(async () => {
    await connectDb();

    await TeamModel.create({
      id: TEAM_ID,
      workspaceId: WORKSPACE_ID,
      key: TEAM_KEY,
      name: "MCP Test Team",
      icon: "Team",
      color: "#000000",
      sortOrder: 999,
      cyclesEnabled: false,
      triageEnabled: false,
      issueCounter: 1,
    });
    await WorkflowStateModel.insertMany([
      { id: STATE_BACKLOG, workspaceId: WORKSPACE_ID, teamId: TEAM_ID, name: "Backlog", color: "#888", category: "backlog", position: 0 },
      { id: STATE_STARTED, workspaceId: WORKSPACE_ID, teamId: TEAM_ID, name: "Started", color: "#888", category: "started", position: 1 },
      { id: STATE_COMPLETED, workspaceId: WORKSPACE_ID, teamId: TEAM_ID, name: "Completed", color: "#888", category: "completed", position: 2 },
    ]);

    botUserId = randomUUID();
    await UserModel.create({
      id: botUserId,
      workspaceId: WORKSPACE_ID,
      email: `${botUserId}@example.test`,
      name: "MCP Bot",
      displayName: "MCP Bot",
      initials: "MB",
      avatarColor: "#000000",
      role: "member",
    });
    await assignSystemRole(botUserId, WORKSPACE_ID, "member");
    // "member"'s default attributes (core/authz/catalogue.ts) don't include project:manage —
    // create_project needs it, the same as a personal key owner would need directly
    // (Phase 11's admin API) since "member" is deliberately the least-privileged default.
    const projectManage = await AttributeModel.findOne({ key: "project:manage" }).lean<{ _id: unknown }>();
    await AttributeAssignmentModel.create({ userId: botUserId, attributeId: projectManage._id, workspaceId: WORKSPACE_ID });
    await Grant.create({ userId: botUserId, workspaceId: WORKSPACE_ID, kind: "key", name: "test", accessHash: digest(tokenValue) });
  });

  afterAll(async () => {
    await Grant.deleteMany({ userId: botUserId });
    await Promise.all([
      TeamModel.deleteOne({ id: TEAM_ID, workspaceId: WORKSPACE_ID }),
      TeamModel.deleteMany({ id: { $in: createdTeamIds }, workspaceId: WORKSPACE_ID }),
      WorkflowStateModel.deleteMany({ teamId: { $in: [TEAM_ID, ...createdTeamIds] }, workspaceId: WORKSPACE_ID }),
      WorkflowStateModel.deleteMany({ id: { $in: createdStateIds }, workspaceId: WORKSPACE_ID }),
      IssueModel.deleteMany({ id: { $in: createdIssueIds } }),
      ActivityModel.deleteMany({ issueId: { $in: createdIssueIds } }),
      ActivityModel.deleteMany({ projectId: { $in: createdProjectIds } }),
      CommentModel.deleteMany({ id: { $in: createdCommentIds } }),
      ProjectModel.deleteMany({ id: { $in: createdProjectIds } }),
      SyncActionModel.deleteMany({
        modelId: { $in: [...createdIssueIds, ...createdProjectIds, ...createdCommentIds, ...createdTeamIds, ...createdStateIds] },
      }),
      UserModel.deleteOne({ id: botUserId }),
      RoleAssignmentModel.deleteMany({ userId: botUserId }),
      AttributeAssignmentModel.deleteMany({ userId: botUserId }),
    ]);
    await disconnectDb();
  });


  function rpc(body: unknown, token = tokenValue) {
    return request(app)
      .post("/api/mcp")
      .set("Content-Type", "application/json")
      .set("Authorization", token ? "Bearer " + token : "")
      .send(typeof body === "string" ? body : JSON.stringify(body));
  }

  function call(name: string, args: Record<string, unknown> = {}, id: number = 1) {
    return rpc({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
  }

  describe("JSON-RPC envelope (§11.7)", () => {
    it("rejects invalid JSON as -32700", async () => {
      const res = await rpc("{not valid json");
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32700 } });
    });

    it("rejects a non-JSON-RPC body as -32600", async () => {
      const res = await rpc({ foo: "bar" });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe(-32600);
    });

    it("rejects an empty batch as -32600", async () => {
      const res = await rpc([]);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe(-32600);
    });

    it("answers -32601 for an unknown method, as a 200", async () => {
      const res = await rpc({ jsonrpc: "2.0", id: 1, method: "not/a/real/method" });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ jsonrpc: "2.0", id: 1, error: { code: -32601 } });
    });

    it("gives a notification (no id) no response body", async () => {
      const res = await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
      expect(res.status).toBe(202);
      expect(res.text).toBe("");
    });
  });

  it("resolves the server service identity independently of the personal grant", async () => {
    const original = env.MCP_SERVICE_SHA256;
    const token = secret("service");
    env.MCP_SERVICE_SHA256 = digest(token);
    try {
      const args = { workspace: WORKSPACE_ID, name: "Service " + randomUUID(), key: "Z" + randomUUID().slice(0, 4).toUpperCase() };
      const body = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_team", arguments: args } };
      const denied = await rpc(body, tokenValue);
      expect(denied.body.result.isError).toBe(true);
      const created = await rpc(body, token);
      expect(created.body.result.isError).toBe(false);
      const row = await TeamModel.findOne({ workspaceId: WORKSPACE_ID, key: args.key }).lean();
      if (row) createdTeamIds.push(row.id);
      expect(row?.memberIds).toEqual(["ninehawk:mcp-service"]);
      env.MCP_SERVICE_SHA256 = undefined;
      await rpc(body, token).expect(401);
    } finally {
      env.MCP_SERVICE_SHA256 = original;
    }
  });

  describe("bearer token gate (§11.3)", () => {
    it("rejects an unconfigured shared credential", async () => {
      const res = await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, "test-mcp-token");
      expect(res.status).toBe(401);
    });

    it("rejects a missing/wrong token", async () => {
      const missing = await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, "");
      expect(missing.status).toBe(401);
      expect(missing.body.error.code).toBe(-32001);
      expect(missing.headers["www-authenticate"]).toContain("Bearer");

      const wrong = await request(app)
        .post("/api/mcp")
        .set("Content-Type", "application/json")
        .set("Authorization", "Bearer nope")
        .send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
      expect(wrong.status).toBe(401);
    });

    it("accepts the correct bearer token", async () => {
      const res = await request(app)
        .post("/api/mcp")
        .set("Content-Type", "application/json")
        .set("Authorization", "Bearer " + tokenValue)
        .send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
      expect(res.status).toBe(200);
      expect(res.body.result).toEqual({});
    });
  });

  describe("initialize / tools/list", () => {
    it("initialize matches the documented shape", async () => {
      const res = await rpc({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "vitest", version: "1.0" } },
      });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        jsonrpc: "2.0",
        id: 1,
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: "synquic", version: "1.0.0" },
        },
      });
      expect(typeof res.body.result.instructions).toBe("string");
    });

    it("tools/list reports create_team with its required name", async () => {
      const res = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      expect(res.status).toBe(200);
      const names = res.body.result.tools.map((t: { name: string }) => t.name);
      expect(names).toEqual([
        "list_workspaces",
        "list_teams",
        "create_team",
        "list_projects",
        "list_issues",
        "get_issue",
        "search_issues",
        "create_issue",
        "update_issue",
        "add_comment",
        "create_project",
        "update_project",
        "update_team",
        "add_team_member",
        "remove_team_member",
        "list_members",
        "create_invite",
        "list_labels",
        "create_label",
        "list_comments",
      ]);
      for (const tool of res.body.result.tools) {
        expect(tool.inputSchema.type).toBe("object");
      }
      const createTeam = res.body.result.tools.find((tool: { name: string }) => tool.name === "create_team");
      expect(createTeam.inputSchema.required).toEqual(["name"]);
    });
  });

  describe("create_team", () => {
    it("requires team management permission, then creates a team and six usable states", async () => {
      const key = `MC${randomUUID().slice(0, 3).toUpperCase()}`;
      const input = { name: `MCP Team ${key}`, key: key.toLowerCase(), description: "Created through MCP" };
      const denied = await call("create_team", input);
      expect(denied.body.result.isError).toBe(true);
      expect(denied.body.result.content[0].text).toContain("Not authorized to create Team");

      const teamManage = await AttributeModel.findOne({ key: "team:manage" }).lean<{ _id: unknown }>();
      await AttributeAssignmentModel.create({ userId: botUserId, attributeId: teamManage._id, workspaceId: WORKSPACE_ID });

      const created = await call("create_team", input);
      expect(created.body.result.isError).toBe(false);
      expect(created.body.result.content[0].text).toContain(`Created team "${input.name}" (${key})`);
      const team = await TeamModel.findOne({ workspaceId: WORKSPACE_ID, key }).lean<{
        id: string; name: string; description: string; memberIds: string[]; issueCounter: number;
      } | null>();
      expect(team).toMatchObject({ name: input.name, description: input.description, memberIds: [botUserId], issueCounter: 1 });
      createdTeamIds.push(team!.id);

      const states = await WorkflowStateModel.find({ workspaceId: WORKSPACE_ID, teamId: team!.id })
        .sort({ category: 1, position: 1 })
        .lean<{ id: string; name: string }[]>();
      expect(states).toHaveLength(6);
      expect(states.map((state) => state.name)).toContain("Backlog");
      createdStateIds.push(...states.map((state) => state.id));
      expect(await SyncActionModel.countDocuments({ modelId: { $in: [team!.id, ...createdStateIds] }, action: "I" }))
        .toBe(7);

      const issueResult = await call("create_issue", { team: key, title: "Issue in new team" });
      expect(issueResult.body.result.isError).toBe(false);
      expect(issueResult.body.result.content[0].text).toContain(`Created ${key}-1`);
      const issue = await IssueModel.findOne({ workspaceId: WORKSPACE_ID, identifier: `${key}-1` })
        .lean<{ id: string; teamId: string } | null>();
      expect(issue).toMatchObject({ teamId: team!.id });
      createdIssueIds.push(issue!.id);

      const duplicate = await call("create_team", { name: "Another name", key });
      expect(duplicate.body.result.isError).toBe(true);
      expect(duplicate.body.result.content[0].text).toContain("already in use");
    });
  });

  describe("read tools", () => {
    it("list_teams includes the disposable test team with its states", async () => {
      const res = await call("list_teams");
      expect(res.body.result.isError).toBe(false);
      expect(res.body.result.content[0].text).toContain(TEAM_KEY);
      expect(res.body.result.content[0].text).toContain("Backlog, Started, Completed");
    });

    it("an unresolvable team name is an isError result listing known teams, never a guess", async () => {
      const res = await call("list_issues", { team: "definitely-not-a-real-team" });
      expect(res.status).toBe(200);
      expect(res.body.result.isError).toBe(true);
      expect(res.body.result.content[0].text).toContain("No team matches");
      expect(res.body.result.content[0].text).toContain(TEAM_KEY);
    });

    it("an unknown tool name is an isError result", async () => {
      const res = await call("delete_workspace");
      expect(res.body.result.isError).toBe(true);
      expect(res.body.result.content[0].text).toContain('Unknown tool "delete_workspace"');
    });

    it("invalid tool arguments are an isError result naming the problem", async () => {
      const res = await call("create_issue", { team: TEAM_KEY }); // missing required `title`
      expect(res.body.result.isError).toBe(true);
      expect(res.body.result.content[0].text).toContain("Invalid arguments for create_issue");
    });
  });

  describe("acceptance criterion: initialize -> create_issue -> update_issue (§11.6)", () => {
    it("reproduces the worked example against the real backend, fanning out over the sync engine", async () => {
      const created = await call("create_issue", {
        team: TEAM_KEY,
        title: "MCP smoke test issue",
        priority: "high",
        state: "backlog",
      });
      expect(created.body.result.isError).toBe(false);
      const createdText = created.body.result.content[0].text as string;
      const identifierMatch = /^Created (\S+) —/.exec(createdText);
      expect(identifierMatch).not.toBeNull();
      const identifier = identifierMatch![1]!;
      expect(createdText).toContain("State Backlog · High");

      const stored = await IssueModel.findOne({ workspaceId: WORKSPACE_ID, identifier }).lean<
        Record<string, unknown>
      >();
      expect(stored).not.toBeNull();
      createdIssueIds.push(stored!.id as string);
      expect(stored).toMatchObject({ title: "MCP smoke test issue", priority: 2, creatorId: botUserId, teamId: TEAM_ID });

      // create_issue pairs its own Activity{type:"created"} — Phase 10 never auto-generates that one.
      const createdActivity = await ActivityModel.findOne({
        workspaceId: WORKSPACE_ID,
        issueId: stored!.id,
        type: "created",
      }).lean();
      expect(createdActivity).not.toBeNull();

      // The write went through the real applyTransactionBatch -> a real SyncAction was recorded,
      // which is what fans a change out over GET /api/sync/events to every connected client
      // (exercised directly by syncEngine.events.test.ts; this confirms the same path fired here).
      const insertAction = await SyncActionModel.findOne({ modelId: stored!.id, action: "I" }).lean();
      expect(insertAction).not.toBeNull();

      const updated = await call("update_issue", { identifier, state: "started", priority: "urgent" });
      expect(updated.body.result.isError).toBe(false);
      const updatedText = updated.body.result.content[0].text as string;
      expect(updatedText).toContain(`Updated ${identifier}`);
      expect(updatedText).toContain("state Backlog → Started");
      expect(updatedText).toContain("priority High → Urgent");

      // update_issue submits ONLY the changed fields — Phase 10's issueAfterApply hook generates
      // these Activity rows itself, not this tool.
      const stateActivity = await ActivityModel.findOne({
        workspaceId: WORKSPACE_ID,
        issueId: stored!.id,
        type: "stateChanged",
      }).lean();
      expect(stateActivity).toMatchObject({ from: "Backlog", to: "Started" });
      const priorityActivity = await ActivityModel.findOne({
        workspaceId: WORKSPACE_ID,
        issueId: stored!.id,
        type: "priorityChanged",
      }).lean();
      expect(priorityActivity).toMatchObject({ from: "High", to: "Urgent" });

      const noop = await call("update_issue", { identifier, state: "started" });
      expect(noop.body.result.content[0].text).toContain("already matches those values");
    });
  });

  describe("add_comment", () => {
    it("comments on an issue and bumps its updatedAt, with the Activity generated automatically", async () => {
      const created = await call("create_issue", { team: TEAM_KEY, title: "Issue to comment on" });
      const identifier = /^Created (\S+) —/.exec(created.body.result.content[0].text)![1]!;
      const issue = await IssueModel.findOne({ workspaceId: WORKSPACE_ID, identifier }).lean<{ id: string }>();
      createdIssueIds.push(issue.id);

      const res = await call("add_comment", { identifier, body: "Looks good to me." });
      expect(res.body.result.isError).toBe(false);
      expect(res.body.result.content[0].text).toContain(`Commented on ${identifier} as MCP Bot`);

      const comment = await CommentModel.findOne({ workspaceId: WORKSPACE_ID, issueId: issue.id }).lean<{
        id: string;
        body: string;
        authorId: string;
      }>();
      expect(comment).toMatchObject({ body: "Looks good to me.", authorId: botUserId });
      createdCommentIds.push(comment.id);

      const activity = await ActivityModel.findOne({ workspaceId: WORKSPACE_ID, issueId: issue.id, type: "commented" }).lean();
      expect(activity).not.toBeNull();
    });
  });

  describe("create_project", () => {
    it("mints a real project with an auto-generated slug and a created Activity", async () => {
      const res = await call("create_project", { name: "MCP Test Project", teams: [TEAM_KEY], status: "planned" });
      expect(res.body.result.isError).toBe(false);
      const text = res.body.result.content[0].text as string;
      expect(text).toContain('Created project "MCP Test Project"');
      const slugMatch = /slug: (\S+)/.exec(text);
      expect(slugMatch).not.toBeNull();

      const project = await ProjectModel.findOne({ workspaceId: WORKSPACE_ID, slug: slugMatch![1] }).lean<{
        id: string;
        name: string;
        statusCategory: string;
        teamIds: string[];
      }>();
      expect(project).toMatchObject({ name: "MCP Test Project", statusCategory: "planned", teamIds: [TEAM_ID] });
      createdProjectIds.push(project.id);

      const activity = await ActivityModel.findOne({ workspaceId: WORKSPACE_ID, projectId: project.id, type: "created" }).lean();
      expect(activity).not.toBeNull();
    });
  });

  describe("get_issue / search_issues / list_projects / list_issues", () => {
    it("get_issue reports the full detail view", async () => {
      const created = await call("create_issue", { team: TEAM_KEY, title: "Findable issue", description: "some body text" });
      const identifier = /^Created (\S+) —/.exec(created.body.result.content[0].text)![1]!;
      const issue = await IssueModel.findOne({ workspaceId: WORKSPACE_ID, identifier }).lean<{ id: string }>();
      createdIssueIds.push(issue.id);

      const res = await call("get_issue", { identifier });
      expect(res.body.result.isError).toBe(false);
      const text = res.body.result.content[0].text as string;
      expect(text).toContain(`${identifier} — Findable issue`);
      expect(text).toContain("some body text");

      const searchRes = await call("search_issues", { query: "Findable", team: TEAM_KEY });
      expect(searchRes.body.result.content[0].text).toContain(identifier);

      const listRes = await call("list_issues", { team: TEAM_KEY });
      expect(listRes.body.result.content[0].text).toContain(identifier);
    });
  });
});
