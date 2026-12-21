import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectDb, disconnectDb } from "../src/config/db";
import {
  AttributeAssignmentModel,
  AttributeModel,
  RoleAssignmentModel,
  RoleModel,
  can,
  ensureSystemRolesForWorkspace,
  getEffectiveAttributes,
  seedAttributeCatalogue,
} from "../src/core/authz";

/**
 * Phase 5 acceptance tests (docs/IMPLEMENTATION_PLAN.md): role-derived grant, direct grant, scoped
 * grant (wrong scope denied), condition-function denial. Uses a disposable workspace/user id so it
 * never collides with seeded dev data, and cleans up everything it creates.
 */

const WORKSPACE_ID = `test-ws-authz-${randomUUID()}`;
const USER_ID = `test-user-${randomUUID()}`;

describe("authz: can() / getEffectiveAttributes()", () => {
  beforeAll(async () => {
    await connectDb();
    // The attribute catalogue is global (no workspaceId) and idempotently upserted — seeding it
    // here isn't test pollution, it's the same call every real signup/login already triggers.
    await seedAttributeCatalogue();
  });

  afterAll(async () => {
    await Promise.all([
      RoleModel.deleteMany({ workspaceId: WORKSPACE_ID }),
      RoleAssignmentModel.deleteMany({ workspaceId: WORKSPACE_ID }),
      AttributeAssignmentModel.deleteMany({ workspaceId: WORKSPACE_ID }),
    ]);
    await disconnectDb();
  });

  it("denies by default with no grants at all", async () => {
    const effective = await getEffectiveAttributes(USER_ID, WORKSPACE_ID);
    expect(can(USER_ID, effective, "issue:create")).toBe(false);
  });

  it("grants via a custom role, and reflects a live edit to that role with no re-assignment", async () => {
    const [issueCreate, issueUpdate] = await Promise.all([
      AttributeModel.findOne({ key: "issue:create" }).lean(),
      AttributeModel.findOne({ key: "issue:update" }).lean(),
    ]);
    expect(issueCreate).not.toBeNull();
    expect(issueUpdate).not.toBeNull();

    const role = await RoleModel.create({
      workspaceId: WORKSPACE_ID,
      name: "Custom Reporter",
      isSystem: false,
      attributeIds: [issueCreate!._id],
    });
    await RoleAssignmentModel.create({ userId: USER_ID, roleId: role._id, workspaceId: WORKSPACE_ID });

    let effective = await getEffectiveAttributes(USER_ID, WORKSPACE_ID);
    expect(can(USER_ID, effective, "issue:create")).toBe(true);
    expect(can(USER_ID, effective, "issue:update")).toBe(false);

    // Edit the role's attributes directly — no change to the role_assignment itself.
    await RoleModel.updateOne(
      { _id: role._id },
      { $set: { attributeIds: [issueCreate!._id, issueUpdate!._id] } },
    );

    effective = await getEffectiveAttributes(USER_ID, WORKSPACE_ID);
    expect(can(USER_ID, effective, "issue:update")).toBe(true);
  });

  it("grants a direct attribute assignment with no role involved at all", async () => {
    const directUserId = `test-user-direct-${randomUUID()}`;
    const commentCreate = await AttributeModel.findOne({ key: "comment:create" }).lean();
    expect(commentCreate).not.toBeNull();

    await AttributeAssignmentModel.create({
      userId: directUserId,
      attributeId: commentCreate!._id,
      workspaceId: WORKSPACE_ID,
    });

    const effective = await getEffectiveAttributes(directUserId, WORKSPACE_ID);
    expect(can(directUserId, effective, "comment:create")).toBe(true);
    expect(can(directUserId, effective, "issue:create")).toBe(false);

    await AttributeAssignmentModel.deleteMany({ userId: directUserId });
  });

  it("denies a scoped grant used in the wrong scope", async () => {
    const teamManage = await AttributeModel.findOne({ key: "team:manage" }).lean();
    const role = await RoleModel.create({
      workspaceId: WORKSPACE_ID,
      name: "Team Lead",
      isSystem: false,
      attributeIds: [teamManage!._id],
    });
    const scopedUserId = `test-user-scoped-${randomUUID()}`;
    await RoleAssignmentModel.create({
      userId: scopedUserId,
      roleId: role._id,
      workspaceId: WORKSPACE_ID,
      scopeTeamId: "team-A",
    });

    const effective = await getEffectiveAttributes(scopedUserId, WORKSPACE_ID);
    expect(can(scopedUserId, effective, "team:manage", { teamId: "team-A" })).toBe(true);
    expect(can(scopedUserId, effective, "team:manage", { teamId: "team-B" })).toBe(false);
    expect(can(scopedUserId, effective, "team:manage")).toBe(false); // no team in context at all

    await RoleAssignmentModel.deleteMany({ userId: scopedUserId });
  });

  it("denies via the issue:delete:own condition function when the resource isn't the actor's", async () => {
    const deleteOwn = await AttributeModel.findOne({ key: "issue:delete:own" }).lean();
    const conditionUserId = `test-user-condition-${randomUUID()}`;
    await AttributeAssignmentModel.create({
      userId: conditionUserId,
      attributeId: deleteOwn!._id,
      workspaceId: WORKSPACE_ID,
    });

    const effective = await getEffectiveAttributes(conditionUserId, WORKSPACE_ID);
    expect(
      can(conditionUserId, effective, "issue:delete:own", {
        resource: { creatorId: conditionUserId },
      }),
    ).toBe(true);
    expect(
      can(conditionUserId, effective, "issue:delete:own", {
        resource: { creatorId: "someone-else" },
      }),
    ).toBe(false);

    await AttributeAssignmentModel.deleteMany({ userId: conditionUserId });
  });

  it("ensureSystemRolesForWorkspace seeds admin/member/guest and never clobbers a later edit", async () => {
    await ensureSystemRolesForWorkspace(WORKSPACE_ID);
    const roles = await RoleModel.find({ workspaceId: WORKSPACE_ID, isSystem: true, kind: { $ne: "project" } }).lean();
    expect(roles.map((r) => r.name).sort()).toEqual(["admin", "guest", "member"]);

    const memberRole = roles.find((r) => r.name === "member")!;
    await RoleModel.updateOne({ _id: memberRole._id }, { $set: { attributeIds: [] } });

    await ensureSystemRolesForWorkspace(WORKSPACE_ID); // re-run — must not reset the edit above
    const memberAfter = await RoleModel.findById(memberRole._id).lean();
    expect(memberAfter?.attributeIds).toEqual([]);
  });
});
