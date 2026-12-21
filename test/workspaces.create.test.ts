import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { connectDb, disconnectDb } from "../src/config/db";
import { RoleAssignmentModel, getEffectiveAttributes } from "../src/core/authz";
import { SessionModel } from "../src/modules/auth/model";
import { createSession } from "../src/modules/auth/service";
import { TeamModel } from "../src/modules/teams";
import { UserModel } from "../src/modules/users";
import { UserSettingsModel } from "../src/modules/view-preferences";
import { WorkflowStateModel } from "../src/modules/workflow-states";
import { WorkspaceMembershipModel } from "../src/modules/workspaces";
import { WorkspaceModel } from "../src/modules/workspaces/model";

/**
 * Phase 7 acceptance tests (docs/IMPLEMENTATION_PLAN.md): real workspace creation, the
 * membership/authorization side effects, duplicate-slug rejection, switch-authorization, and the
 * stated acceptance criterion — creating a second workspace and switching to it produces a
 * correctly scoped, empty bootstrap.
 */

const SEED_WORKSPACE_ID = "ws-synquic";
const ADMIN_USER_ID = "u-yk"; // seeded admin — has a real profile to copy into the new workspace

describe("workspaces: POST /workspaces and /workspaces/:id/switch", () => {
  const app = createApp();
  let adminCookie: string;
  const createdWorkspaceIds: string[] = [];

  beforeAll(async () => {
    await connectDb();
    const issued = await createSession(ADMIN_USER_ID, SEED_WORKSPACE_ID, { userAgent: "vitest" });
    adminCookie = `access_token=${issued.accessToken}`;
  });

  afterAll(async () => {
    await Promise.all([
      WorkspaceModel.deleteMany({ id: { $in: createdWorkspaceIds } }),
      UserModel.deleteMany({ workspaceId: { $in: createdWorkspaceIds } }),
      UserSettingsModel.deleteMany({ workspaceId: { $in: createdWorkspaceIds } }),
      TeamModel.deleteMany({ workspaceId: { $in: createdWorkspaceIds } }),
      WorkflowStateModel.deleteMany({ workspaceId: { $in: createdWorkspaceIds } }),
      RoleAssignmentModel.deleteMany({ workspaceId: { $in: createdWorkspaceIds } }),
      WorkspaceMembershipModel.deleteMany({ workspaceId: { $in: createdWorkspaceIds } }),
    ]);
    await disconnectDb();
  });

  function uniqueSlug(): string {
    return `test-ws-${randomUUID().slice(0, 8)}`;
  }

  /**
   * `getSoleWorkspaceOrThrow` (emailPasswordAuth.ts) — reused by signup, Phase 12's webhook
   * fallback, and every Phase 13 MCP tool call — requires EXACTLY one real workspace to exist.
   * None of this file's tests need their created workspace to survive past their own assertions,
   * so clean up immediately rather than waiting for this file's `afterAll`: holding an extra real
   * workspace open for most of this file's ~30-40s runtime (as leaving it to `afterAll` would)
   * turns "this backend is occasionally multi-workspace for an instant" into "this backend is
   * multi-workspace for most of the full suite's run", breaking that invariant far more than
   * necessary for every concurrently-running consumer of it. `createdWorkspaceIds` stays as a
   * safety net for `afterAll` in case a test fails before reaching its own cleanup.
   */
  async function cleanupWorkspace(workspaceId: string): Promise<void> {
    await Promise.all([
      WorkspaceModel.deleteOne({ id: workspaceId }),
      UserModel.deleteMany({ workspaceId }),
      UserSettingsModel.deleteMany({ workspaceId }),
      TeamModel.deleteMany({ workspaceId }),
      WorkflowStateModel.deleteMany({ workspaceId }),
      RoleAssignmentModel.deleteMany({ workspaceId }),
      WorkspaceMembershipModel.deleteMany({ workspaceId }),
    ]);
  }

  it("creates a workspace with its default team, six workflow states, admin membership, and real RBAC", async () => {
    const slug = uniqueSlug();
    const res = await request(app)
      .post("/workspaces")
      .set("Cookie", adminCookie)
      .send({ name: "Acme Labs", slug });
    expect(res.status).toBe(201);
    createdWorkspaceIds.push(res.body.data.workspace.id);
    const workspaceId = res.body.data.workspace.id as string;

    expect(res.body.data.workspace).toMatchObject({ slug, name: "Acme Labs" });
    expect(res.body.data.team).toMatchObject({ key: "ACM", name: "Acme Labs", issueCounter: 1 });

    const [userDoc, settingsDoc, states, membership] = await Promise.all([
      UserModel.findOne({ id: ADMIN_USER_ID, workspaceId }).lean(),
      UserSettingsModel.findOne({ id: ADMIN_USER_ID, workspaceId }).lean(),
      WorkflowStateModel.find({ workspaceId }).lean(),
      WorkspaceMembershipModel.findOne({ userId: ADMIN_USER_ID, workspaceId }).lean(),
    ]);
    expect((userDoc as any)?.role).toBe("admin");
    expect(settingsDoc).not.toBeNull();
    expect(states).toHaveLength(6);
    expect(membership).toMatchObject({ status: "active" });

    const effective = await getEffectiveAttributes(ADMIN_USER_ID, workspaceId);
    expect(effective.map((a) => a.key)).toEqual(expect.arrayContaining(["admin:users:manage", "team:manage"]));

    await cleanupWorkspace(workspaceId);
  });

  it("rejects a duplicate slug", async () => {
    const slug = uniqueSlug();
    const first = await request(app).post("/workspaces").set("Cookie", adminCookie).send({ name: "First", slug });
    expect(first.status).toBe(201);
    createdWorkspaceIds.push(first.body.data.workspace.id);

    const second = await request(app)
      .post("/workspaces")
      .set("Cookie", adminCookie)
      .send({ name: "Second", slug });
    expect(second.status).toBe(409);

    await cleanupWorkspace(first.body.data.workspace.id);
  });

  it("rejects an invalid slug shape before ever touching the database", async () => {
    const res = await request(app)
      .post("/workspaces")
      .set("Cookie", adminCookie)
      .send({ name: "Bad Slug Co", slug: "Not A Valid Slug!" });
    expect(res.status).toBe(400);
  });

  it("switches to a workspace the caller is an active member of, and the new access token is scoped there", async () => {
    const slug = uniqueSlug();
    const created = await request(app).post("/workspaces").set("Cookie", adminCookie).send({ name: "Switchable", slug });
    const workspaceId = created.body.data.workspace.id as string;
    createdWorkspaceIds.push(workspaceId);

    const switchRes = await request(app)
      .post(`/workspaces/${workspaceId}/switch`)
      .set("Cookie", adminCookie);
    expect(switchRes.status).toBe(200);
    expect(switchRes.body.data.workspace).toMatchObject({ id: workspaceId });

    const setCookie = (switchRes.headers["set-cookie"] ?? []) as unknown as string[];
    const newAccessToken = setCookie.find((c) => c.startsWith("access_token="))!.split(";")[0]!;

    const meRes = await request(app).get("/auth/me").set("Cookie", newAccessToken);
    expect(meRes.status).toBe(200);
    expect(meRes.body.data.workspace).toMatchObject({ id: workspaceId });

    await cleanupWorkspace(workspaceId);
  });

  it("refuses to switch into a workspace the caller is NOT an active member of", async () => {
    // A workspace of its own — a stale reference to an earlier test's workspace would still make
    // this pass (missing membership 403s before a missing workspace is ever checked), but a real,
    // still-existing target is what this test actually claims to exercise.
    const slug = uniqueSlug();
    const created = await request(app).post("/workspaces").set("Cookie", adminCookie).send({ name: "Not Yours", slug });
    const workspaceId = created.body.data.workspace.id as string;
    createdWorkspaceIds.push(workspaceId);

    // A fresh session for a user who was never added to this workspace.
    const outsiderId = randomUUID();
    await UserModel.create({
      id: outsiderId,
      workspaceId: SEED_WORKSPACE_ID,
      email: `${outsiderId}@example.test`,
      name: "Outsider",
      displayName: "Outsider",
      initials: "OU",
      avatarColor: "#111111",
      role: "member",
    });
    const issued = await createSession(outsiderId, SEED_WORKSPACE_ID, { userAgent: "vitest" });
    const outsiderCookie = `access_token=${issued.accessToken}`;

    const res = await request(app)
      .post(`/workspaces/${workspaceId}/switch`)
      .set("Cookie", outsiderCookie);
    expect(res.status).toBe(403);

    await Promise.all([
      UserModel.deleteOne({ id: outsiderId }),
      SessionModel.deleteOne({ _id: issued.sessionId }),
      cleanupWorkspace(workspaceId),
    ]);
  });

  it("acceptance criterion: a second workspace's bootstrap is correctly scoped and contains only what was just created", async () => {
    const slug = uniqueSlug();
    const created = await request(app).post("/workspaces").set("Cookie", adminCookie).send({ name: "Fresh Co", slug });
    const workspaceId = created.body.data.workspace.id as string;
    createdWorkspaceIds.push(workspaceId);

    const switchRes = await request(app).post(`/workspaces/${workspaceId}/switch`).set("Cookie", adminCookie);
    const setCookie = (switchRes.headers["set-cookie"] ?? []) as unknown as string[];
    const scopedAccessToken = setCookie.find((c) => c.startsWith("access_token="))!.split(";")[0]!;

    const bootstrapRes = await request(app).get("/api/sync/bootstrap").set("Cookie", scopedAccessToken);
    expect(bootstrapRes.status).toBe(200);

    const lines = bootstrapRes.text
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const rows = lines.slice(0, -1);

    // Exactly what createWorkspace makes: 1 Workspace, 1 User, 1 UserSettings, 1 Team, 6 WorkflowStates, 5 phase Stages.
    expect(rows).toHaveLength(15);
    expect(rows.filter((r) => r.model === "Issue")).toHaveLength(0);
    expect(rows.filter((r) => r.model === "Workspace")[0].data).toMatchObject({ id: workspaceId, slug });

    // No leakage from the seeded demo workspace's 80 rows.
    const identifiers = rows
      .filter((r) => r.model === "Issue")
      .map((r) => r.data.identifier);
    expect(identifiers).not.toContain("TRENDZO-37");
  });
});
