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
        val.$gt ? row[key] > val.$gt : row[key] === val));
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
  const saved = env.MCP_TOKEN;
  beforeEach(async () => {
    env.MCP_TOKEN = "shared-test";
    grants = memory(Grant.modelName);
    memory("McpClient");
    memory("McpAuthorization");
    const sid = new mongoose.Types.ObjectId();
    cookie = "access_token=" + await signAccessToken({ sub: "alice", wsid: "one", sid: String(sid) });
    vi.spyOn(SessionModel, "findOne").mockResolvedValue({ userId: "alice", workspaceId: "one" });
    vi.spyOn(UserModel, "distinct").mockResolvedValue(["one", "two", "removed"]);
    vi.spyOn(WorkspaceMembershipModel, "distinct").mockResolvedValue(["removed"]);
    vi.spyOn(WorkspaceModel, "find").mockImplementation(((q: any) => ({
      lean: async () => q.id.$in.filter((id: string) => !q.id.$nin.includes(id)).map((id: string) => ({ id, slug: id, name: id })),
    })) as any);
    vi.spyOn(UserModel, "findOne").mockReturnValue({ lean: async () => ({ id: "alice", displayName: "Alice" }) } as any);
  });
  afterEach(() => { vi.restoreAllMocks(); env.MCP_TOKEN = saved; });

  it("discovers PMS, keeps shared access and rejects unknown credentials", async () => {
    const denied = await rpc("invalid").expect(401);
    expect(denied.headers["www-authenticate"]).toContain(metadata);
    expect((await request(app).get(metadata)).body.resource).toBe(resource);
    await rpc("shared-test").expect(200);
    await request(app).post("/auth/mcp/register").send({ redirect_uris: [callback + ".evil"] }).expect(400);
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
