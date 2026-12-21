import { createHash } from "node:crypto";
import mongoose from "mongoose";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { env } from "../src/config/env";
import { issuer, metadata, resource, Grant } from "../src/modules/mcp/access";
import { UserModel } from "../src/modules/users";
import { WorkspaceMembershipModel } from "../src/modules/workspaces/membershipModel";
import { WorkspaceModel } from "../src/modules/workspaces/model";
import { WorkspaceSettingsModel } from "../src/modules/workspaces/settingsModel";
import { signAccessToken } from "../src/modules/auth/tokens";
import { SessionModel } from "../src/modules/auth/model";
import { TeamModel } from "../src/modules/teams";
import { IssueModel } from "../src/modules/issues";
import { WorkflowStateModel } from "../src/modules/workflow-states";
import * as permissions from "../src/core/authz/can";
import * as sync from "../src/core/sync-engine/recordAction";
import { SYSTEM_ROLE_ATTRIBUTES } from "../src/core/authz";

const app = createApp();
const callback = "https://claude.ai/api/mcp/auth_callback";
const rpc = (token: string, method = "tools/list", params = {}) =>
  request(app).post("/api/mcp").set("Authorization", "Bearer " + token).send({ jsonrpc: "2.0", id: 1, method, params });

// Exercise real HTTP handlers, session JWTs, hashing and PKCE offline. Stub only Mongo I/O.
function memory(name: string) {
  const collection = mongoose.model(name).collection as any;
  const rows: any[] = [];
  function find(filter: any) {
    return rows.find(row => Object.entries(filter).every(([k, v]: any) => {
      if (k === "$or") return v.some((part: any) => Object.entries(part).every(([key, val]: any) =>
        val == null ? row[key] == null : val.$gt ? row[key] > val.$gt : row[key] === val));
      if (v.$gt) return row[k] > v.$gt;
      return Array.isArray(row[k]) ? row[k].includes(v) : String(row[k]) === String(v);
    }));
  }
  vi.spyOn(collection, "insertOne").mockImplementation(async (doc: any) => { rows.push(doc); return { insertedId: doc._id }; });
  vi.spyOn(collection, "findOne").mockImplementation(async (q: any) => find(q) ?? null);
  vi.spyOn(collection, "findOneAndUpdate").mockImplementation(async (q: any, update: any) => {
    const row = find(q);
    if (!row) return null;
    const before = { ...row };
    Object.assign(row, update.$set);
    for (const key of Object.keys(update.$unset ?? {})) delete row[key];
    return before;
  });
  const remove = (q: any) => {
    const row = find(q);
    return row ? rows.splice(rows.indexOf(row), 1)[0] : null;
  };
  vi.spyOn(collection, "findOneAndDelete").mockImplementation(async (q: any) => remove(q));
  vi.spyOn(collection, "deleteOne").mockImplementation(async (q: any) => ({ deletedCount: Number(!!remove(q)) }));
  return rows;
}

describe("MCP personal authentication", () => {
  let cookie: string;
  let grants: any[];
  const service = "pms_service_" + "a".repeat(64);
  const saved = env.MCP_SERVICE_SHA256;
  beforeEach(async () => {
    env.MCP_SERVICE_SHA256 = createHash("sha256").update(service).digest("hex");
    grants = memory(Grant.modelName);
    memory("McpClient");
    memory("McpAuthorization");
    const sid = new mongoose.Types.ObjectId();
    cookie = "access_token=" + await signAccessToken({ sub: "alice", wsid: "one", sid: String(sid) });
    vi.spyOn(SessionModel, "findOne").mockResolvedValue({ userId: "alice", workspaceId: "one" });
    vi.spyOn(UserModel, "distinct").mockResolvedValue(["one", "two", "removed"]);
    vi.spyOn(WorkspaceMembershipModel, "distinct").mockResolvedValue(["removed"]);
    vi.spyOn(WorkspaceModel, "find").mockImplementation(((q: any) => ({
      lean: async () => (q.id?.$in ?? ["one", "two", "removed"]).filter((id: string) => !q.id?.$nin.includes(id)).map((id: string) => ({ id, slug: id, name: id })),
    })) as any);
    vi.spyOn(UserModel, "findOne").mockReturnValue({ lean: async () => ({ id: "alice", displayName: "Alice" }) } as any);
  });
  afterEach(() => { vi.restoreAllMocks(); env.MCP_SERVICE_SHA256 = saved; });

  it("discovers PMS and rejects unknown credentials", async () => {
    const denied = await rpc("invalid").expect(401);
    expect(denied.headers["www-authenticate"]).toContain(metadata);
    expect((await request(app).get(metadata)).body.resource).toBe(resource);
    await rpc("shared-test").expect(401);
    await request(app).post("/auth/mcp/register").send({ redirect_uris: [callback + ".evil"] }).expect(400);
  });

  it("accepts only the configured legacy key, alongside the newer service key", async () => {
    const legacy = "Aa09".repeat(12);
    const original = env.MCP_LEGACY_SERVICE_SHA256;
    try {
      env.MCP_LEGACY_SERVICE_SHA256 = undefined;
      await rpc(legacy).expect(401);
      env.MCP_LEGACY_SERVICE_SHA256 = createHash("sha256").update(legacy).digest("hex");
      await rpc(legacy.slice(0, -1) + "8").expect(401);
      await rpc(service).expect(200);
      const tools = await rpc(legacy).expect(200);
      expect(tools.body.result.tools.map((t: any) => t.name)).toContain("create_team");
      const list = await rpc(legacy, "tools/call", { name: "list_workspaces" }).expect(200);
      expect(list.body.result.content[0].text).toContain("removed");
      env.MCP_LEGACY_SERVICE_SHA256 = undefined;
      await rpc(legacy).expect(401);
      await rpc(service).expect(200);
    } finally {
      env.MCP_LEGACY_SERVICE_SHA256 = original;
    }
  });

  it("requires explicit service workspace, attributes writes and includes non-member workspaces", async () => {
    const list = await rpc(service, "tools/call", { name: "list_workspaces" });
    expect(list.body.result.content[0].text).toContain("removed");
    const missing = await rpc(service, "tools/call", { name: "list_teams" });
    expect(missing.body.result.isError).toBe(true);
    vi.spyOn(TeamModel, "find").mockReturnValue({ lean: async () => [] } as any);
    const write = vi.spyOn(TeamModel, "updateOne").mockResolvedValue({} as any);
    vi.spyOn(WorkflowStateModel, "updateOne").mockResolvedValue({} as any);
    vi.spyOn(sync, "recordAction").mockResolvedValue(1);
    for (const workspace of ["one", "removed"]) {
      const result = await rpc(service, "tools/call", { name: "create_team", arguments: { workspace, name: "Tech" } });
      expect(result.body.result.isError).toBe(false);
    }
    expect(JSON.stringify(write.mock.calls)).toContain("ninehawk:mcp-service");
  });

  it("rotates a key atomically, preserves expiry and rejects expired credentials", async () => {
    const { body } = await request(app).post("/auth/mcp/keys").set("Origin", issuer).set("Cookie", cookie)
      .send({ name: "CLI", days: 30 }).expect(201);
    const path = "/auth/mcp/keys/" + grants[0]._id + "/rotate";
    expect(grants[0].suffix).toBe(body.key.slice(-4));
    const until = grants[0].expiresAt;
    const rotated = await request(app).post(path).set("Origin", issuer).set("Cookie", cookie).expect(200);
    await rpc(body.key).expect(401);
    await rpc(rotated.body.key).expect(200);
    expect(grants[0].expiresAt).toEqual(until);
    grants[0].expiresAt = new Date(0);
    await rpc(rotated.body.key).expect(401);
    await request(app).post(path).set("Origin", issuer).set("Cookie", cookie).expect(404);
  });

  it("reflects changes in live permissions and scoped grants", async () => {
    const rights = vi.spyOn(permissions, "getEffectiveAttributes");
    for (const access of ["Allowed", "Restricted", "Denied"]) {
      rights.mockResolvedValue(access === "Denied" ? [] : [{ key: "issue:update", scopeTeamId: access === "Restricted" ? "tech" : undefined }]);
      const { body } = await request(app).get("/auth/mcp/capabilities").set("Cookie", cookie).expect(200);
      expect(body.data.find((r: any) => r.name === "update_issue").access).toBe(access);
    }
  });

  it("binds a hashed key to its owner, filters workspaces and revokes immediately", async () => {
    const response = await request(app).post("/auth/mcp/keys").set("Origin", issuer).set("Cookie", cookie).send({ name: "CLI" }).expect(201);
    const key = response.body.key;
    expect(JSON.stringify(grants)).not.toContain(key);
    const list = await rpc(key, "tools/call", { name: "list_workspaces" }).expect(200);
    expect(list.body.result.content[0].text).toContain("two");
    expect(list.body.result.content[0].text).not.toContain("removed");
    const blocked = await rpc(key, "tools/call", { name: "list_teams", arguments: { workspace: "removed" } });
    expect(blocked.body.result.isError).toBe(true);
    await request(app).delete("/auth/mcp/grants/" + grants[0]._id).set("Origin", issuer).set("Cookie", cookie).expect(204);
    await rpc(key).expect(401);
  });

  it("uses the selected workspace and live owner permissions for writes", async () => {
    const { body } = await request(app).post("/auth/mcp/keys").set("Origin", issuer).set("Cookie", cookie).send({ name: "CLI" }).expect(201);
    const rights = vi.spyOn(permissions, "getEffectiveAttributes");
    vi.spyOn(TeamModel, "find").mockReturnValue({ lean: async () => [] } as any);
    // Phase 19: writes now look up the workspace's project-access setting (absent = not enforced).
    vi.spyOn(WorkspaceSettingsModel, "findOne").mockReturnValue({ lean: async () => null } as any);
    const teamWrite = vi.spyOn(TeamModel, "updateOne").mockResolvedValue({} as any);
    const stateWrite = vi.spyOn(WorkflowStateModel, "updateOne").mockResolvedValue({} as any);
    vi.spyOn(sync, "recordAction").mockResolvedValue(1);
    for (const role of ["guest", "admin", "member"] as const) {
      rights.mockResolvedValue(SYSTEM_ROLE_ATTRIBUTES[role].map(key => ({ key })));
      const result = await rpc(body.key, "tools/call", { name: "create_team", arguments: { workspace: "two", name: "Tech" } });
      expect(result.body.result.isError).toBe(role !== "admin");
      expect(rights).toHaveBeenLastCalledWith("alice", "two");
    }
    expect(teamWrite).toHaveBeenCalledTimes(1);
    expect(stateWrite).toHaveBeenCalledTimes(6);
    vi.spyOn(IssueModel, "findOne").mockReturnValue({ collation: () => ({ lean: async () => ({ id: "issue" }) }) } as any);
    const spoof = await rpc(body.key, "tools/call", { name: "add_comment", arguments: { identifier: "DEV-1", body: "Hi", author: "Bob" } });
    expect(spoof.body.result.content[0].text).toContain("Omit author");
    vi.mocked(WorkspaceMembershipModel.distinct).mockResolvedValue(["two"]);
    const denied = await rpc(body.key, "tools/call", { name: "create_team", arguments: { workspace: "two", name: "Legal" } });
    expect(denied.body.result.content[0].text).toContain("Workspace unavailable");
  });

  it("requires approval and PKCE, consumes codes once and detects refresh replay", async () => {
    const client = await request(app).post("/auth/mcp/register").send({ redirect_uris: [callback], token_endpoint_auth_method: "none" }).expect(201);
    const client_id = client.body.client_id;
    const verifier = "a".repeat(48);
    const start = await request(app).get("/auth/mcp/authorize").query({
      client_id, redirect_uri: callback, resource, state: "abc", response_type: "code",
      code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    }).expect(302);
    const id = new URL(start.headers.location).searchParams.get("request");
    const approve = await request(app).post("/auth/mcp/consent").set("Cookie", cookie).set("Origin", issuer)
      .send({ request: id, userId: "alice", allow: true }).expect(200);
    const query = new URL(approve.body.redirect).searchParams;
    expect(query.get("state")).toBe("abc");
    const exchange = (data: object) => request(app).post("/auth/mcp/token").type("form").send({ client_id, resource, ...data });
    const args = { grant_type: "authorization_code", redirect_uri: callback, code: query.get("code"), code_verifier: verifier };
    await exchange({ ...args, code_verifier: "b".repeat(48) }).expect(400);
    const tokens = (await exchange(args).expect(200)).body;
    await exchange(args).expect(400);
    await rpc(tokens.access_token).expect(200);
    const refresh = { grant_type: "refresh_token", refresh_token: tokens.refresh_token };
    const next = (await exchange(refresh).expect(200)).body;
    await rpc(next.access_token).expect(200);
    await exchange(refresh).expect(400);
    await rpc(next.access_token).expect(401);
  });
});
