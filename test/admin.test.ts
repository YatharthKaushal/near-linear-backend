import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { connectDb, disconnectDb } from "../src/config/db";
import { env } from "../src/config/env";
import {
  AttributeAssignmentModel,
  RoleAssignmentModel,
  RoleModel,
  assignSystemRole,
  getEffectiveAttributes,
} from "../src/core/authz";
import { SyncActionModel } from "../src/core/sync-engine/models";
import { createSession } from "../src/modules/auth/service";
import { InviteModel, InviteTokenModel } from "../src/modules/invites";
import * as mailer from "../src/modules/invites/mailer";
import { IssueModel } from "../src/modules/issues";
import { TeamModel } from "../src/modules/teams";
import { UserModel } from "../src/modules/users";
import { WorkflowStateModel, WorkflowTransitionRuleModel } from "../src/modules/workflow-states";
import { WorkspaceMembershipModel, WorkspaceSettingsModel } from "../src/modules/workspaces";

/**
 * Phase 11 acceptance tests (docs/IMPLEMENTATION_PLAN.md): invite acceptance (the one genuinely
 * new public flow), the membership-approval gate + admin members API, the roles/attributes admin
 * API, and the workflow-transition-rules admin API. Invite create/list/revoke themselves need no
 * new tests here — they already work through the generic sync engine (Phase 6) and are already
 * exercised by every other test that creates rows that way; only the create-triggered token/email
 * side effect and the accept flow are new.
 *
 * Deliberately NOT tested here: `signup()`'s pending-membership branch via the real
 * `POST /auth/signup` endpoint. That endpoint always resolves to the one shared seeded workspace
 * (`getSoleWorkspaceOrThrow`, Phase 3b), and vitest runs test files concurrently against the same
 * Atlas cluster (vitest.config.ts) — flipping that shared workspace's `signupApprovalRequired` flag
 * to `true` for any real network round trip risks another file's concurrently-running signup test
 * (auth.emailPassword.test.ts) landing in that window and failing spuriously. The downstream
 * consequences of a pending membership (blocked sync access, admin list/approve/reject) are fully
 * covered below using a directly-inserted disposable membership row instead, which exercises the
 * same `requireActiveMembership` gate and admin controllers without touching shared signup state.
 */

const WORKSPACE_ID = "ws-synquic";
const ADMIN_USER_ID = "u-yk";
const TEAM_ID = `test-team-${randomUUID()}`;
const TEAM_KEY = `TAX${randomUUID().slice(0, 6).toUpperCase()}`;
const STATE_BACKLOG = `${TEAM_ID}-backlog`;
const STATE_STARTED = `${TEAM_ID}-started`;
const STATE_COMPLETED = `${TEAM_ID}-completed`;

describe("admin module (Phase 11)", () => {
  const app = createApp();
  let adminCookie: string;
  let memberUserId: string;
  let memberCookie: string;

  const createdInviteIds: string[] = [];
  const createdUserIds: string[] = [];
  const createdRoleIds: string[] = [];
  const createdIssueIds: string[] = [];

  beforeAll(async () => {
    await connectDb();

    await TeamModel.create({
      id: TEAM_ID,
      workspaceId: WORKSPACE_ID,
      key: TEAM_KEY,
      name: "Admin Test Team",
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

    const adminIssued = await createSession(ADMIN_USER_ID, WORKSPACE_ID, { userAgent: "vitest" });
    adminCookie = `access_token=${adminIssued.accessToken}`;

    memberUserId = randomUUID();
    createdUserIds.push(memberUserId);
    await UserModel.create({
      id: memberUserId,
      workspaceId: WORKSPACE_ID,
      email: `${memberUserId}@example.test`,
      name: "Admin Test Member",
      displayName: "Admin Test Member",
      initials: "AM",
      avatarColor: "#000000",
      role: "member",
    });
    await assignSystemRole(memberUserId, WORKSPACE_ID, "member");
    const memberIssued = await createSession(memberUserId, WORKSPACE_ID, { userAgent: "vitest" });
    memberCookie = `access_token=${memberIssued.accessToken}`;
  });

  afterAll(async () => {
    await Promise.all([
      TeamModel.deleteOne({ id: TEAM_ID, workspaceId: WORKSPACE_ID }),
      WorkflowStateModel.deleteMany({ teamId: TEAM_ID, workspaceId: WORKSPACE_ID }),
      WorkflowTransitionRuleModel.deleteMany({ teamId: TEAM_ID, workspaceId: WORKSPACE_ID }),
      IssueModel.deleteMany({ id: { $in: createdIssueIds } }),
      SyncActionModel.deleteMany({ modelId: { $in: [...createdIssueIds, ...createdInviteIds] } }),
      InviteModel.deleteMany({ id: { $in: createdInviteIds } }),
      InviteTokenModel.deleteMany({ inviteId: { $in: createdInviteIds } }),
      UserModel.deleteMany({ id: { $in: createdUserIds } }),
      WorkspaceMembershipModel.deleteMany({ userId: { $in: createdUserIds } }),
      RoleAssignmentModel.deleteMany({ userId: { $in: createdUserIds } }),
      AttributeAssignmentModel.deleteMany({ userId: { $in: createdUserIds } }),
      RoleModel.deleteMany({ _id: { $in: createdRoleIds } }),
    ]);
    await disconnectDb();
  });

  function mutate(cookie: string, transactions: unknown[]) {
    return request(app).post("/api/sync/mutation").set("Cookie", cookie).send({ clientId: "vitest-admin", transactions });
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

  describe("invite creation side effect + acceptance", () => {
    it("creating an Invite mints a token and 'sends' the acceptance email", async () => {
      const spy = vi.spyOn(mailer, "sendInviteEmail").mockResolvedValue(undefined);
      const inviteId = randomUUID();
      createdInviteIds.push(inviteId);
      const email = `invitee-${randomUUID()}@example.test`;

      const res = await mutate(adminCookie, [
        tx("create", "Invite", inviteId, {
          id: inviteId,
          email,
          role: "member",
          invitedById: "someone-the-client-guessed",
          status: "pending",
          createdAt: new Date().toISOString(),
        }),
      ]);
      expect(res.body.ok).toBe(true);

      expect(spy).toHaveBeenCalledTimes(1);
      const [sentTo, acceptUrl] = spy.mock.calls[0]!;
      expect(sentTo).toBe(email);
      expect(acceptUrl).toContain("/invites/");
      expect(acceptUrl).toContain("/accept");

      const tokenDoc = await InviteTokenModel.findOne({ inviteId }).lean();
      expect(tokenDoc).not.toBeNull();
      spy.mockRestore();
    });

    it("an admin can fetch a shareable link for a pending invite; a member cannot", async () => {
      const spy = vi.spyOn(mailer, "sendInviteEmail").mockResolvedValue(undefined);
      const inviteId = randomUUID();
      createdInviteIds.push(inviteId);
      const email = `linkee-${randomUUID()}@example.test`;
      await mutate(adminCookie, [
        tx("create", "Invite", inviteId, {
          id: inviteId, email, role: "member", invitedById: "x", status: "pending", createdAt: new Date().toISOString(),
        }),
      ]);
      spy.mockRestore();

      const denied = await request(app).post(`/invites/${inviteId}/link`).set("Cookie", memberCookie);
      expect(denied.status).toBe(403);
      const anon = await request(app).post(`/invites/${inviteId}/link`);
      expect(anon.status).toBe(401);
      const missing = await request(app).post(`/invites/${randomUUID()}/link`).set("Cookie", adminCookie);
      expect(missing.status).toBe(404);

      const res = await request(app).post(`/invites/${inviteId}/link`).set("Cookie", adminCookie);
      expect(res.status).toBe(200);
      const url = res.body.data.url as string;
      expect(url).toMatch(/\/invites\/[a-f0-9]{64}\/accept$/);

      // The link it hands out actually works.
      const token = new URL(url).pathname.split("/")[2]!;
      const accept = await request(app).post(`/invites/${token}/accept`).send({ name: "Link Person", password: "correct horse battery staple" });
      expect(accept.status).toBe(200);
      const stored = await UserModel.findOne({ email }).lean<{ id: string } | null>();
      createdUserIds.push(stored!.id);
      // Accepting revokes every token minted for the invite.
      expect(await InviteTokenModel.countDocuments({ inviteId })).toBe(0);
    });

    it("signing up with an invited email grants the invited role and marks the invite accepted", async () => {
      const spy = vi.spyOn(mailer, "sendInviteEmail").mockResolvedValue(undefined);
      const inviteId = randomUUID();
      createdInviteIds.push(inviteId);
      const email = `signup-invitee-${randomUUID()}@example.test`;
      await mutate(adminCookie, [
        tx("create", "Invite", inviteId, {
          id: inviteId, email: email.toUpperCase().replace("@EXAMPLE.TEST", "@example.test"), role: "admin", invitedById: "x", status: "pending", createdAt: new Date().toISOString(),
        }),
      ]);
      spy.mockRestore();

      const res = await request(app).post("/auth/signup").send({ email, password: "correct horse battery staple", name: "Sign Up Invitee" });
      expect(res.status).toBe(201);
      const stored = await UserModel.findOne({ email }).lean<{ id: string; workspaceId: string; role: string } | null>();
      expect(stored).toMatchObject({ workspaceId: WORKSPACE_ID, role: "admin" });
      createdUserIds.push(stored!.id);

      const effective = await getEffectiveAttributes(stored!.id, WORKSPACE_ID);
      expect(effective.map((a) => a.key)).toEqual(expect.arrayContaining(["admin:users:manage"]));
      expect(await WorkspaceMembershipModel.findOne({ userId: stored!.id, workspaceId: WORKSPACE_ID }).lean()).toMatchObject({ status: "active" });
      expect(await InviteModel.findOne({ workspaceId: WORKSPACE_ID, id: inviteId }).lean()).toBeNull();
      expect(await SyncActionModel.findOne({ modelId: inviteId, action: "D" }).lean()).not.toBeNull();
      // Connected clients (an admin's Members page) are told the new member exists.
      const announced = await SyncActionModel.findOne({ modelId: stored!.id, modelName: "User", action: "I" }).lean<{ data: { email: string; role: string } } | null>();
      expect(announced?.data).toMatchObject({ email, role: "admin" });
      createdInviteIds.push(stored!.id); // SyncAction cleanup keys on modelId
    });

    it("with SIGNUP_REQUIRE_INVITE on, signup without an invite is refused", async () => {
      const previous = env.SIGNUP_REQUIRE_INVITE;
      env.SIGNUP_REQUIRE_INVITE = "true";
      try {
        const email = `uninvited-${randomUUID()}@example.test`;
        const res = await request(app).post("/auth/signup").send({ email, password: "correct horse battery staple" });
        expect(res.status).toBe(403);
        expect(await UserModel.findOne({ email }).lean()).toBeNull();
      } finally {
        env.SIGNUP_REQUIRE_INVITE = previous;
      }
    });

    it("accepting an invite for a brand-new email creates the account, membership, and role", async () => {
      const spy = vi.spyOn(mailer, "sendInviteEmail").mockResolvedValue(undefined);
      const inviteId = randomUUID();
      createdInviteIds.push(inviteId);
      const email = `newperson-${randomUUID()}@example.test`;

      await mutate(adminCookie, [
        tx("create", "Invite", inviteId, {
          id: inviteId,
          email,
          role: "admin",
          invitedById: "x",
          status: "pending",
          createdAt: new Date().toISOString(),
        }),
      ]);
      const [, acceptUrl] = spy.mock.calls[spy.mock.calls.length - 1]!;
      const token = new URL(acceptUrl as string).pathname.split("/")[2]!;
      spy.mockRestore();

      const acceptRes = await request(app)
        .post(`/invites/${token}/accept`)
        .send({ name: "New Person", password: "correct horse battery staple" });
      expect(acceptRes.status).toBe(200);
      expect(acceptRes.body.data.user).toMatchObject({ email });

      const stored = await UserModel.findOne({ email }).lean<{ id: string } | null>();
      expect(stored).not.toBeNull();
      createdUserIds.push(stored!.id);

      const membership = await WorkspaceMembershipModel.findOne({ userId: stored!.id, workspaceId: WORKSPACE_ID }).lean();
      expect(membership).toMatchObject({ status: "active" });

      const effective = await getEffectiveAttributes(stored!.id, WORKSPACE_ID);
      expect(effective.map((a) => a.key)).toEqual(expect.arrayContaining(["admin:users:manage"]));

      // The Invite row is gone, and a real SyncAction was recorded for the delete (already-
      // connected clients get this live, not just on next bootstrap).
      expect(await InviteModel.findOne({ workspaceId: WORKSPACE_ID, id: inviteId }).lean()).toBeNull();
      const deleteAction = await SyncActionModel.findOne({ modelId: inviteId, action: "D" }).lean();
      expect(deleteAction).not.toBeNull();
      expect(await SyncActionModel.findOne({ modelId: stored!.id, modelName: "User", action: "I" }).lean()).not.toBeNull();
      createdInviteIds.push(stored!.id); // SyncAction cleanup keys on modelId

      // The token is single-use.
      const secondAttempt = await request(app)
        .post(`/invites/${token}/accept`)
        .send({ name: "New Person", password: "correct horse battery staple" });
      expect(secondAttempt.status).toBe(401);
    });

    it("rejects an invalid/expired token as a 401", async () => {
      const res = await request(app).post(`/invites/${randomUUID()}/accept`).send({});
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe("invite_token_invalid");
    });
  });

  describe("membership approval gate + admin members API", () => {
    let pendingUserId: string;
    let pendingCookie: string;

    beforeAll(async () => {
      pendingUserId = randomUUID();
      createdUserIds.push(pendingUserId);
      await UserModel.create({
        id: pendingUserId,
        workspaceId: WORKSPACE_ID,
        email: `${pendingUserId}@example.test`,
        name: "Pending Person",
        displayName: "Pending Person",
        initials: "PP",
        avatarColor: "#000000",
      });
      await WorkspaceMembershipModel.create({ userId: pendingUserId, workspaceId: WORKSPACE_ID, status: "pending" });
      const issued = await createSession(pendingUserId, WORKSPACE_ID, { userAgent: "vitest" });
      pendingCookie = `access_token=${issued.accessToken}`;
    });

    it("blocks sync bootstrap for a pending membership, and GET /auth/me reports the status", async () => {
      const me = await request(app).get("/auth/me").set("Cookie", pendingCookie);
      expect(me.status).toBe(200);
      expect(me.body.data.membershipStatus).toBe("pending");

      const bootstrap = await request(app).get("/api/sync/bootstrap").set("Cookie", pendingCookie);
      expect(bootstrap.status).toBe(403);
    });

    it("does not block a user with no membership row at all (grandfathered)", async () => {
      const bootstrap = await request(app).get("/api/sync/bootstrap").set("Cookie", adminCookie);
      expect(bootstrap.status).toBe(200);
    });

    it("lists pending members, and a non-admin cannot", async () => {
      const asAdmin = await request(app).get("/admin/members?status=pending").set("Cookie", adminCookie);
      expect(asAdmin.status).toBe(200);
      expect(asAdmin.body.data.map((m: { userId: string }) => m.userId)).toContain(pendingUserId);

      const asMember = await request(app).get("/admin/members?status=pending").set("Cookie", memberCookie);
      expect(asMember.status).toBe(403);

      const anonymous = await request(app).get("/admin/members?status=pending");
      expect(anonymous.status).toBe(401);
    });

    it("approve flips the membership active, assigns a role, and unblocks sync access", async () => {
      const res = await request(app).post(`/admin/members/${pendingUserId}/approve`).set("Cookie", adminCookie).send({});
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ status: "active", role: "member" });

      const membership = await WorkspaceMembershipModel.findOne({ userId: pendingUserId, workspaceId: WORKSPACE_ID }).lean();
      expect(membership).toMatchObject({ status: "active" });

      const effective = await getEffectiveAttributes(pendingUserId, WORKSPACE_ID);
      expect(effective.map((a) => a.key)).toEqual(expect.arrayContaining(["issue:create"]));

      const bootstrap = await request(app).get("/api/sync/bootstrap").set("Cookie", pendingCookie);
      expect(bootstrap.status).toBe(200);
    });

    it("reject sets the membership rejected and keeps sync access blocked", async () => {
      const rejectedUserId = randomUUID();
      createdUserIds.push(rejectedUserId);
      await UserModel.create({
        id: rejectedUserId,
        workspaceId: WORKSPACE_ID,
        email: `${rejectedUserId}@example.test`,
        name: "Rejected Person",
        displayName: "Rejected Person",
        initials: "RP",
        avatarColor: "#000000",
      });
      await WorkspaceMembershipModel.create({ userId: rejectedUserId, workspaceId: WORKSPACE_ID, status: "pending" });
      const issued = await createSession(rejectedUserId, WORKSPACE_ID, { userAgent: "vitest" });
      const rejectedCookie = `access_token=${issued.accessToken}`;

      const res = await request(app).post(`/admin/members/${rejectedUserId}/reject`).set("Cookie", adminCookie);
      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe("rejected");

      const me = await request(app).get("/auth/me").set("Cookie", rejectedCookie);
      expect(me.body.data.membershipStatus).toBe("rejected");
      const bootstrap = await request(app).get("/api/sync/bootstrap").set("Cookie", rejectedCookie);
      expect(bootstrap.status).toBe(403);
    });
  });

  describe("roles & attributes admin API", () => {
    it("GET /admin/attributes returns the read-only catalogue with usable ids", async () => {
      const res = await request(app).get("/admin/attributes").set("Cookie", adminCookie);
      expect(res.status).toBe(200);
      const teamManage = res.body.data.find((a: { key: string }) => a.key === "team:manage");
      expect(teamManage).toBeTruthy();
      expect(typeof teamManage.id).toBe("string");
    });

    it("creates a custom role, rejects an unknown attribute key", async () => {
      const bad = await request(app)
        .post("/admin/roles")
        .set("Cookie", adminCookie)
        .send({ name: `Bogus ${randomUUID()}`, attributeKeys: ["not:a:real:attribute"] });
      expect(bad.status).toBe(400);

      const roleName = `Team Lead ${randomUUID().slice(0, 8)}`;
      const created = await request(app)
        .post("/admin/roles")
        .set("Cookie", adminCookie)
        .send({ name: roleName, attributeKeys: ["team:manage"] });
      expect(created.status).toBe(201);
      createdRoleIds.push(created.body.data.id);
      expect(created.body.data).toMatchObject({ name: roleName, isSystem: false });
      expect(created.body.data.attributes.map((a: { key: string }) => a.key)).toEqual(["team:manage"]);
    });

    it("a non-admin cannot reach the roles API", async () => {
      const res = await request(app).get("/admin/roles").set("Cookie", memberCookie);
      expect(res.status).toBe(403);
    });

    it("a real system role rejects rename and delete", async () => {
      const roles = await request(app).get("/admin/roles").set("Cookie", adminCookie);
      const memberRole = roles.body.data.find((r: { name: string; isSystem: boolean }) => r.name === "member" && r.isSystem);
      expect(memberRole).toBeTruthy();

      const rename = await request(app)
        .patch(`/admin/roles/${memberRole.id}`)
        .set("Cookie", adminCookie)
        .send({ name: "renamed-member" });
      expect(rename.status).toBe(403);

      const del = await request(app).delete(`/admin/roles/${memberRole.id}`).set("Cookie", adminCookie);
      expect(del.status).toBe(403);
    });

    it("a system role's attributes stay editable (isolated on a disposable system-flagged role, not the shared 'member' role)", async () => {
      const disposable = await RoleModel.create({
        workspaceId: WORKSPACE_ID,
        name: `disposable-system-role-${randomUUID()}`,
        isSystem: true,
        attributeIds: [],
      });
      createdRoleIds.push(String(disposable._id));

      const attrs = await request(app).get("/admin/attributes").set("Cookie", adminCookie);
      const commentCreate = attrs.body.data.find((a: { key: string }) => a.key === "comment:create");

      const addAttr = await request(app)
        .post(`/admin/roles/${disposable._id}/attributes/${commentCreate.id}`)
        .set("Cookie", adminCookie);
      expect(addAttr.status).toBe(200);

      const removeAttr = await request(app)
        .delete(`/admin/roles/${disposable._id}/attributes/${commentCreate.id}`)
        .set("Cookie", adminCookie);
      expect(removeAttr.status).toBe(200);

      // Rename/delete still rejected for this one too — it's flagged isSystem, real name aside.
      const rename = await request(app)
        .patch(`/admin/roles/${disposable._id}`)
        .set("Cookie", adminCookie)
        .send({ name: "renamed" });
      expect(rename.status).toBe(403);
    });

    it("assigns a custom role scoped to one team, verified via getEffectiveAttributes, then revokes it", async () => {
      const roleName = `Scoped Lead ${randomUUID().slice(0, 8)}`;
      const created = await request(app)
        .post("/admin/roles")
        .set("Cookie", adminCookie)
        .send({ name: roleName, attributeKeys: ["team:manage"] });
      createdRoleIds.push(created.body.data.id);
      const roleId = created.body.data.id;

      const assign = await request(app)
        .post(`/admin/users/${memberUserId}/roles/${roleId}`)
        .set("Cookie", adminCookie)
        .send({ scopeTeamId: TEAM_ID });
      expect(assign.status).toBe(201);

      const effective = await getEffectiveAttributes(memberUserId, WORKSPACE_ID);
      const grant = effective.find((a) => a.key === "team:manage" && a.scopeTeamId === TEAM_ID);
      expect(grant).toBeTruthy();
      // Scoped to this one team only — no unscoped team:manage grant should exist for this user.
      expect(effective.some((a) => a.key === "team:manage" && a.scopeTeamId === undefined)).toBe(false);

      const revoke = await request(app)
        .delete(`/admin/users/${memberUserId}/roles/${roleId}?scopeTeamId=${TEAM_ID}`)
        .set("Cookie", adminCookie);
      expect(revoke.status).toBe(200);
      const afterRevoke = await getEffectiveAttributes(memberUserId, WORKSPACE_ID);
      expect(afterRevoke.some((a) => a.key === "team:manage")).toBe(false);
    });

    it("grants and revokes a direct attribute on a user, bypassing roles", async () => {
      const attrs = await request(app).get("/admin/attributes").set("Cookie", adminCookie);
      const projectManage = attrs.body.data.find((a: { key: string }) => a.key === "project:manage");

      const grant = await request(app)
        .post(`/admin/users/${memberUserId}/attributes/${projectManage.id}`)
        .set("Cookie", adminCookie);
      expect(grant.status).toBe(201);
      expect((await getEffectiveAttributes(memberUserId, WORKSPACE_ID)).some((a) => a.key === "project:manage")).toBe(true);

      const revoke = await request(app)
        .delete(`/admin/users/${memberUserId}/attributes/${projectManage.id}`)
        .set("Cookie", adminCookie);
      expect(revoke.status).toBe(200);
      expect((await getEffectiveAttributes(memberUserId, WORKSPACE_ID)).some((a) => a.key === "project:manage")).toBe(false);
    });
  });

  describe("workflow transition rules admin API", () => {
    async function createTestIssue(stateId: string) {
      const id = randomUUID();
      createdIssueIds.push(id);
      const res = await mutate(adminCookie, [
        tx("create", "Issue", id, {
          id,
          identifier: "X-1",
          number: 1,
          teamId: TEAM_ID,
          title: "Admin transition-rule test issue",
          stateId,
          priority: 0,
          creatorId: ADMIN_USER_ID,
          labelIds: [],
          subscriberIds: [],
          sortOrder: 1000,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }),
      ]);
      expect(res.body.ok).toBe(true);
      return id;
    }

    it("creates a rule via REST, and it immediately affects the sync-engine's transition enforcement", async () => {
      const issueId = await createTestIssue(STATE_BACKLOG);

      // No rules yet -> fully permissive.
      const beforeRule = await mutate(adminCookie, [tx("update", "Issue", issueId, { stateId: STATE_COMPLETED })]);
      expect(beforeRule.body.ok).toBe(true);
      await mutate(adminCookie, [tx("update", "Issue", issueId, { stateId: STATE_BACKLOG })]);

      const created = await request(app)
        .post(`/admin/teams/${TEAM_ID}/transition-rules`)
        .set("Cookie", adminCookie)
        .send({ fromCategory: "backlog", toCategory: "started" });
      expect(created.status).toBe(201);
      const ruleId = created.body.data.id;

      const list = await request(app).get(`/admin/teams/${TEAM_ID}/transition-rules`).set("Cookie", adminCookie);
      expect(list.body.data.map((r: { id: string }) => r.id)).toContain(ruleId);

      // backlog -> started is now allowed by the rule; backlog -> completed has no rule and is rejected.
      const allowed = await mutate(adminCookie, [tx("update", "Issue", issueId, { stateId: STATE_STARTED })]);
      expect(allowed.body.ok).toBe(true);
      await mutate(adminCookie, [tx("update", "Issue", issueId, { stateId: STATE_BACKLOG })]);
      const denied = await mutate(adminCookie, [tx("update", "Issue", issueId, { stateId: STATE_COMPLETED })]);
      expect(denied.status).toBe(200);
      expect(denied.body.ok).toBe(false);

      const del = await request(app).delete(`/admin/teams/${TEAM_ID}/transition-rules/${ruleId}`).set("Cookie", adminCookie);
      expect(del.status).toBe(200);

      // Rule gone -> fully permissive again.
      const afterDelete = await mutate(adminCookie, [tx("update", "Issue", issueId, { stateId: STATE_COMPLETED })]);
      expect(afterDelete.body.ok).toBe(true);
    });
  });

  describe("admin settings (signup approval toggle)", () => {
    // Uses a fully disposable, fake workspaceId (WorkspaceSettings has no foreign-key relationship
    // to a real Workspace document) rather than the shared `ws-synquic` — flipping the REAL
    // workspace's flag to `true`, even briefly, risks a concurrently-running file's signup test
    // (auth.emailPassword.test.ts) landing in that window and getting an unexpected pending
    // membership. This exercises the exact same GET/PATCH code with zero shared-state risk.
    it("round-trips the flag on an isolated workspace", async () => {
      const fakeWorkspaceId = `disposable-ws-${randomUUID()}`;
      const disposableAdminId = randomUUID();
      createdUserIds.push(disposableAdminId);
      await assignSystemRole(disposableAdminId, fakeWorkspaceId, "admin");
      const issued = await createSession(disposableAdminId, fakeWorkspaceId, { userAgent: "vitest" });
      const disposableCookie = `access_token=${issued.accessToken}`;

      const before = await request(app).get("/admin/settings").set("Cookie", disposableCookie);
      expect(before.status).toBe(200);
      expect(before.body.data.signupApprovalRequired).toBe(false);

      const setTrue = await request(app)
        .patch("/admin/settings")
        .set("Cookie", disposableCookie)
        .send({ signupApprovalRequired: true });
      expect(setTrue.status).toBe(200);
      expect(setTrue.body.data.signupApprovalRequired).toBe(true);

      const confirmed = await request(app).get("/admin/settings").set("Cookie", disposableCookie);
      expect(confirmed.body.data.signupApprovalRequired).toBe(true);

      await WorkspaceSettingsModel.deleteOne({ workspaceId: fakeWorkspaceId });
      await RoleModel.deleteMany({ workspaceId: fakeWorkspaceId });
      await RoleAssignmentModel.deleteMany({ userId: disposableAdminId });
    });
  });

  describe("deactivate and reactivate (POST /admin/members/:id/deactivate|reactivate)", () => {
    it("turns access off without deleting anything, ends sessions, and reactivation restores it", async () => {
      const userId = randomUUID();
      createdUserIds.push(userId);
      await UserModel.create({ id: userId, workspaceId: WORKSPACE_ID, email: `${userId}@example.test`, name: "Deactivated Person", displayName: "Deactivated Person", initials: "DP", avatarColor: "#000000", role: "member" });
      await WorkspaceMembershipModel.create({ userId, workspaceId: WORKSPACE_ID, status: "active" });
      await assignSystemRole(userId, WORKSPACE_ID, "member");
      const oldCookie = `access_token=${(await createSession(userId, WORKSPACE_ID, { userAgent: "vitest" })).accessToken}`;

      const off = await request(app).post(`/admin/members/${userId}/deactivate`).set("Cookie", adminCookie);
      expect(off.status).toBe(200);
      expect((await request(app).get("/api/sync/bootstrap").set("Cookie", oldCookie)).status).toBe(401);

      const newCookie = `access_token=${(await createSession(userId, WORKSPACE_ID, { userAgent: "vitest" })).accessToken}`;
      expect((await request(app).get("/auth/me").set("Cookie", newCookie)).body.data.membershipStatus).toBe("removed");
      expect((await request(app).get("/api/sync/bootstrap").set("Cookie", newCookie)).status).toBe(403);
      expect(await UserModel.findOne({ id: userId, workspaceId: WORKSPACE_ID }).lean()).not.toBeNull();

      const on = await request(app).post(`/admin/members/${userId}/reactivate`).set("Cookie", adminCookie);
      expect(on.status).toBe(200);
      expect((await request(app).get("/api/sync/bootstrap").set("Cookie", newCookie)).status).toBe(200);
      expect((await getEffectiveAttributes(userId, WORKSPACE_ID)).map((a) => a.key)).toContain("issue:create");
    });

    it("refuses deactivating yourself, and anyone without admin:users:manage", async () => {
      expect((await request(app).post(`/admin/members/${ADMIN_USER_ID}/deactivate`).set("Cookie", adminCookie)).status).toBe(403);
      expect((await request(app).post(`/admin/members/${ADMIN_USER_ID}/deactivate`).set("Cookie", memberCookie)).status).toBe(403);
    });
  });


  /**
   * Phase 15, task 3. The members UI used to change a role by enqueueing `update User {role}`
   * through the sync engine. `UserData.role` is only a display mirror, so that moved a label and
   * left the RoleAssignment `can()` actually reads untouched — an admin "demoting" someone changed
   * nothing about what they could do. This endpoint is now the single path, and it must move the
   * real grant, not just the label.
   */
  describe("member role changes (POST /admin/members/:id/role)", () => {
    let subjectUserId: string;

    beforeAll(async () => {
      subjectUserId = randomUUID();
      createdUserIds.push(subjectUserId);
      await UserModel.create({
        id: subjectUserId,
        workspaceId: WORKSPACE_ID,
        email: `${subjectUserId}@example.test`,
        name: "Role Subject",
        displayName: "Role Subject",
        initials: "RS",
        avatarColor: "#000000",
      });
      await assignSystemRole(subjectUserId, WORKSPACE_ID, "member");
    });

    it("moves the real role assignment, not just the display field", async () => {
      const before = await getEffectiveAttributes(subjectUserId, WORKSPACE_ID);
      expect(before.map((g) => g.key)).not.toContain("admin:users:manage");

      const res = await request(app)
        .post(`/admin/members/${subjectUserId}/role`)
        .set("Cookie", adminCookie)
        .send({ role: "admin" });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ userId: subjectUserId, role: "admin" });

      // The half that used to be missing: real attributes, resolved live.
      const after = await getEffectiveAttributes(subjectUserId, WORKSPACE_ID);
      expect(after.map((g) => g.key)).toContain("admin:users:manage");

      // …and the half that used to be the only one: the display mirror stays in step.
      const row = await UserModel.findOne({ id: subjectUserId, workspaceId: WORKSPACE_ID }).lean();
      expect(row?.role).toBe("admin");
    });

    it("demotes symmetrically, dropping the attributes again", async () => {
      const res = await request(app)
        .post(`/admin/members/${subjectUserId}/role`)
        .set("Cookie", adminCookie)
        .send({ role: "guest" });
      expect(res.status).toBe(200);

      const after = await getEffectiveAttributes(subjectUserId, WORKSPACE_ID);
      expect(after.map((g) => g.key)).not.toContain("admin:users:manage");
      expect(after.map((g) => g.key)).toContain("comment:create"); // the guest role's one attribute

      const row = await UserModel.findOne({ id: subjectUserId, workspaceId: WORKSPACE_ID }).lean();
      expect(row?.role).toBe("guest");
    });

    it("refuses to let an admin change their own role", async () => {
      const res = await request(app)
        .post(`/admin/members/${ADMIN_USER_ID}/role`)
        .set("Cookie", adminCookie)
        .send({ role: "member" });
      expect(res.status).toBe(403);

      // Unchanged — the last admin can't strand the workspace.
      const after = await getEffectiveAttributes(ADMIN_USER_ID, WORKSPACE_ID);
      expect(after.map((g) => g.key)).toContain("admin:users:manage");
    });

    it("refuses a non-admin, and an unknown member", async () => {
      const asMember = await request(app)
        .post(`/admin/members/${subjectUserId}/role`)
        .set("Cookie", memberCookie)
        .send({ role: "admin" });
      expect(asMember.status).toBe(403);

      const unknown = await request(app)
        .post(`/admin/members/${randomUUID()}/role`)
        .set("Cookie", adminCookie)
        .send({ role: "member" });
      expect(unknown.status).toBe(404);
    });

    it("rejects a role name outside the three system roles", async () => {
      const res = await request(app)
        .post(`/admin/members/${subjectUserId}/role`)
        .set("Cookie", adminCookie)
        .send({ role: "superuser" });
      expect(res.status).toBe(400);
    });
  });
});
