import { UserModel } from "../../modules/users";
import { WorkspaceModel } from "../../modules/workspaces";
import { AttributeModel } from "./attributeModel";
import { ATTRIBUTE_CATALOGUE, SYSTEM_PROJECT_ROLES, SYSTEM_ROLE_ATTRIBUTES, type SystemRoleName } from "./catalogue";
import { RoleAssignmentModel } from "./roleAssignmentModel";
import { RoleModel } from "./roleModel";

/**
 * Idempotent: upserts each catalogue attribute by its unique `key`, and keeps an existing one's name,
 * description and scope in step with the catalogue (so wording changes reach the role editor).
 * Safe to call on every request.
 */
export async function seedAttributeCatalogue(): Promise<void> {
  await Promise.all(
    ATTRIBUTE_CATALOGUE.map(({ key, name, description, scope }) =>
      AttributeModel.updateOne(
        { key },
        { $set: { name, description, scope }, $setOnInsert: { key, system: true } },
        { upsert: true },
      ),
    ),
  );
}

/**
 * Creates the three system roles for a workspace if they don't exist yet, seeded with the default
 * attribute sets from catalogue.ts. Uses `$setOnInsert` deliberately — an existing role is never
 * touched, so an admin's later customization (Phase 11) is never silently reset by this running
 * again (it's called defensively from `assignSystemRole` on every signup/login).
 */
export async function ensureSystemRolesForWorkspace(workspaceId: string): Promise<void> {
  await seedAttributeCatalogue();

  const attributes = await AttributeModel.find({
    key: { $in: ATTRIBUTE_CATALOGUE.map((a) => a.key) },
  }).lean();
  const idByKey = new Map(attributes.map((a) => [a.key, a._id]));

  await Promise.all(
    (Object.keys(SYSTEM_ROLE_ATTRIBUTES) as SystemRoleName[]).map((roleName) => {
      const attributeIds = SYSTEM_ROLE_ATTRIBUTES[roleName]
        .map((key) => idByKey.get(key))
        .filter((id) => id !== undefined);
      return RoleModel.updateOne(
        { workspaceId, name: roleName, isSystem: true },
        { $setOnInsert: { attributeIds, description: `System ${roleName} role`, kind: "workspace" } },
        { upsert: true },
      );
    }),
  );

  // Phase 19: the built-in project roles, plus reconciliation of roles that already existed before
  // the attributes they now need were added to the catalogue. Both only ever ADD: an admin's
  // customization (removing an attribute from a role) is never undone except for the admin role,
  // which by definition holds the whole catalogue.
  await Promise.all([
    ...SYSTEM_PROJECT_ROLES.map((role) =>
      RoleModel.updateOne(
        // Matches on name alone (the unique index is {workspaceId, name}): a workspace that already
        // has a role of that name keeps it, instead of this upsert failing with a duplicate-key
        // error inside every login and signup.
        { workspaceId, name: role.name },
        {
          $setOnInsert: {
            description: role.description,
            isSystem: true,
            kind: "project",
            attributeIds: role.attributes.map((key) => idByKey.get(key)).filter((id) => id !== undefined),
          },
        },
        { upsert: true },
      ),
    ),
    RoleModel.updateOne(
      { workspaceId, name: "admin", isSystem: true },
      { $addToSet: { attributeIds: { $each: ATTRIBUTE_CATALOGUE.map((a) => idByKey.get(a.key)).filter((id) => id !== undefined) } } },
    ),
  ]);
}

/**
 * Runs `ensureSystemRolesForWorkspace` for every workspace. Called once at server start so that
 * existing admins receive attributes added to the catalogue later (e.g. `workspace:see_all`)
 * immediately, instead of at their next login - without it, turning on project-level access would
 * hide everything from an admin until something re-ran the per-workspace ensure.
 */
export async function reconcileAllWorkspaceRoles(): Promise<void> {
  const workspaces = await WorkspaceModel.find().select("id").lean<{ id: string }[]>();
  for (const { id } of workspaces) await ensureSystemRolesForWorkspace(id);
}

/**
 * docs/IMPLEMENTATION_PLAN.md Phase 5, task 6: assigns one of the three system roles to a user and
 * mirrors the choice onto the legacy `UserData.role` display field in the same call, so the two
 * never drift. A user holds at most one system role at a time (mirroring the single-value legacy
 * field) — any custom role assignments (Phase 11) are left untouched.
 */
export async function assignSystemRole(
  userId: string,
  workspaceId: string,
  roleName: SystemRoleName,
): Promise<void> {
  await ensureSystemRolesForWorkspace(workspaceId);

  const systemRoles = await RoleModel.find({ workspaceId, isSystem: true, kind: { $ne: "project" } }).lean();
  const target = systemRoles.find((r) => r.name === roleName);
  if (!target) {
    throw new Error(`System role "${roleName}" not found for workspace ${workspaceId}`);
  }

  const systemRoleIds = systemRoles.map((r) => r._id);
  await RoleAssignmentModel.deleteMany({ userId, workspaceId, roleId: { $in: systemRoleIds } });
  await RoleAssignmentModel.create({ userId, roleId: target._id, workspaceId });

  await UserModel.updateOne({ id: userId, workspaceId }, { $set: { role: roleName } });
}
