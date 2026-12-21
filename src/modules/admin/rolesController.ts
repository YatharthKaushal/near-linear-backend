import type { NextFunction, Request, Response } from "express";
import { isValidObjectId } from "mongoose";
import {
  AttributeAssignmentModel,
  AttributeModel,
  RoleAssignmentModel,
  RoleModel,
} from "../../core/authz";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from "../../core/errors";
import { ok } from "../../core/response";
import {
  createRoleSchema,
  roleAttributeParamsSchema,
  roleIdParamSchema,
  scopeBodySchema,
  scopeQuerySchema,
  updateRoleSchema,
  userAttributeParamsSchema,
  userIdParamSchema,
  userRoleParamsSchema,
} from "./validators";

interface RoleWithAttributes {
  _id: unknown;
  workspaceId: string;
  name: string;
  description?: string;
  isSystem: boolean;
  kind?: "workspace" | "project";
  attributeIds: { _id: unknown; key: string }[];
}

function serializeRole(role: RoleWithAttributes) {
  return {
    id: String(role._id),
    name: role.name,
    description: role.description,
    isSystem: role.isSystem,
    kind: role.kind ?? "workspace",
    attributes: role.attributeIds.map((a) => ({ id: String(a._id), key: a.key })),
  };
}

async function resolveAttributeIds(keys: string[]): Promise<unknown[]> {
  if (keys.length === 0) return [];
  const attributes = await AttributeModel.find({ key: { $in: keys } }).lean();
  const found = new Set(attributes.map((a) => a.key));
  const unknown = keys.filter((k) => !found.has(k));
  if (unknown.length > 0) {
    throw new BadRequestError(`Unknown attribute key(s): ${unknown.join(", ")}`);
  }
  return attributes.map((a) => a._id);
}

/** GET /admin/roles */
export async function getRoles(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const actor = req.actor!;
    const roles = await RoleModel.find({ workspaceId: actor.workspaceId })
      .populate<{ attributeIds: { _id: unknown; key: string }[] }>("attributeIds", "key")
      .lean<RoleWithAttributes[]>();
    ok(res, roles.map(serializeRole));
  } catch (err) {
    next(err);
  }
}

/** GET /admin/attributes — read-only catalogue (§4.1: not admin-creatable). */
export async function getAttributes(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const attributes = await AttributeModel.find({}).sort({ scope: 1, key: 1 }).lean();
    ok(
      res,
      attributes.map((a) => ({
        id: String(a._id),
        key: a.key,
        name: a.name,
        description: a.description,
        scope: a.scope,
      })),
    );
  } catch (err) {
    next(err);
  }
}

/** POST /admin/roles */
export async function postRole(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const actor = req.actor!;
    const input = createRoleSchema.parse(req.body);
    const attributeIds = await resolveAttributeIds(input.attributeKeys);

    const existing = await RoleModel.findOne({ workspaceId: actor.workspaceId, name: input.name }).lean();
    if (existing) throw new ConflictError(`A role named "${input.name}" already exists in this workspace.`);

    const created = await RoleModel.create({
      workspaceId: actor.workspaceId,
      name: input.name,
      description: input.description,
      isSystem: false,
      attributeIds,
    });
    const role = await RoleModel.findById(created._id)
      .populate<{ attributeIds: { _id: unknown; key: string }[] }>("attributeIds", "key")
      .lean<RoleWithAttributes>();
    ok(res, serializeRole(role!), 201);
  } catch (err) {
    next(err);
  }
}

async function loadWorkspaceRole(workspaceId: string, roleId: string) {
  if (!isValidObjectId(roleId)) throw new NotFoundError("Role not found");
  const role = await RoleModel.findOne({ _id: roleId, workspaceId });
  if (!role) throw new NotFoundError("Role not found");
  return role;
}

/** PATCH /admin/roles/:id — system roles reject a rename, but their attributes stay editable. */
export async function patchRole(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const actor = req.actor!;
    const { id } = roleIdParamSchema.parse(req.params);
    const input = updateRoleSchema.parse(req.body);
    const role = await loadWorkspaceRole(actor.workspaceId, id);

    if (input.name !== undefined && input.name !== role.name) {
      if (role.isSystem) throw new ForbiddenError("System roles cannot be renamed.");
      const clash = await RoleModel.findOne({
        workspaceId: actor.workspaceId,
        name: input.name,
        _id: { $ne: role._id },
      }).lean();
      if (clash) throw new ConflictError(`A role named "${input.name}" already exists in this workspace.`);
      role.name = input.name;
    }
    if (input.description !== undefined) role.description = input.description;
    if (input.attributeKeys !== undefined) {
      role.attributeIds = (await resolveAttributeIds(input.attributeKeys)) as typeof role.attributeIds;
    }
    await role.save();

    const updated = await RoleModel.findById(role._id)
      .populate<{ attributeIds: { _id: unknown; key: string }[] }>("attributeIds", "key")
      .lean<RoleWithAttributes>();
    ok(res, serializeRole(updated!));
  } catch (err) {
    next(err);
  }
}

/** DELETE /admin/roles/:id — system roles reject delete; cleans up any dangling assignments. */
export async function deleteRole(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const actor = req.actor!;
    const { id } = roleIdParamSchema.parse(req.params);
    const role = await loadWorkspaceRole(actor.workspaceId, id);
    if (role.isSystem) throw new ForbiddenError("System roles cannot be deleted.");

    await RoleModel.deleteOne({ _id: role._id });
    await RoleAssignmentModel.deleteMany({ roleId: role._id });
    ok(res, { deleted: true });
  } catch (err) {
    next(err);
  }
}

/** POST /admin/roles/:id/attributes/:attributeId — idempotent add. */
export async function postRoleAttribute(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const actor = req.actor!;
    const { id, attributeId } = roleAttributeParamsSchema.parse(req.params);
    if (!isValidObjectId(attributeId)) throw new BadRequestError("Invalid attribute id");
    const role = await loadWorkspaceRole(actor.workspaceId, id);

    const attribute = await AttributeModel.findById(attributeId).lean();
    if (!attribute) throw new NotFoundError("Attribute not found");

    await RoleModel.updateOne({ _id: role._id }, { $addToSet: { attributeIds: attribute._id } });
    ok(res, { added: true });
  } catch (err) {
    next(err);
  }
}

/** DELETE /admin/roles/:id/attributes/:attributeId */
export async function deleteRoleAttribute(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const actor = req.actor!;
    const { id, attributeId } = roleAttributeParamsSchema.parse(req.params);
    if (!isValidObjectId(attributeId)) throw new BadRequestError("Invalid attribute id");
    const role = await loadWorkspaceRole(actor.workspaceId, id);

    await RoleModel.updateOne({ _id: role._id }, { $pull: { attributeIds: attributeId } });
    ok(res, { removed: true });
  } catch (err) {
    next(err);
  }
}

/** GET /admin/users/:id/roles — this user's current role assignments, for the admin UI to render before granting/revoking. */
export async function getUserRoles(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const actor = req.actor!;
    const { id: userId } = userIdParamSchema.parse(req.params);

    const assignments = await RoleAssignmentModel.find({ userId, workspaceId: actor.workspaceId })
      .populate<{ roleId: { _id: unknown; name: string; isSystem: boolean } }>("roleId", "name isSystem")
      .lean();

    ok(
      res,
      assignments
        .filter((a) => a.roleId != null)
        .map((a) => ({
          roleId: String(a.roleId._id),
          roleName: a.roleId.name,
          isSystem: a.roleId.isSystem,
          scopeTeamId: a.scopeTeamId,
          scopeProjectId: a.scopeProjectId,
        })),
    );
  } catch (err) {
    next(err);
  }
}

/** POST /admin/users/:id/roles/:roleId — assign a role, optionally scoped to one team/project. */
export async function postUserRole(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const actor = req.actor!;
    const { id: userId, roleId } = userRoleParamsSchema.parse(req.params);
    const { scopeTeamId, scopeProjectId } = scopeBodySchema.parse(req.body ?? {});
    await loadWorkspaceRole(actor.workspaceId, roleId); // 404s if the role isn't this workspace's

    await RoleAssignmentModel.updateOne(
      { userId, roleId, workspaceId: actor.workspaceId, scopeTeamId, scopeProjectId },
      { $setOnInsert: { assignedBy: actor.userId, assignedAt: new Date() } },
      { upsert: true },
    );
    ok(res, { assigned: true }, 201);
  } catch (err) {
    next(err);
  }
}

/** DELETE /admin/users/:id/roles/:roleId — omit scope query params to revoke every scope of this role. */
export async function deleteUserRole(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const actor = req.actor!;
    const { id: userId, roleId } = userRoleParamsSchema.parse(req.params);
    const { scopeTeamId, scopeProjectId } = scopeQuerySchema.parse(req.query);

    await RoleAssignmentModel.deleteMany({
      userId,
      roleId,
      workspaceId: actor.workspaceId,
      ...(scopeTeamId !== undefined ? { scopeTeamId } : {}),
      ...(scopeProjectId !== undefined ? { scopeProjectId } : {}),
    });
    ok(res, { revoked: true });
  } catch (err) {
    next(err);
  }
}

/** POST /admin/users/:id/attributes/:attributeId — direct grant, bypassing roles. */
export async function postUserAttribute(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const actor = req.actor!;
    const { id: userId, attributeId } = userAttributeParamsSchema.parse(req.params);
    if (!isValidObjectId(attributeId)) throw new BadRequestError("Invalid attribute id");
    const { scopeTeamId, scopeProjectId } = scopeBodySchema.parse(req.body ?? {});

    const attribute = await AttributeModel.findById(attributeId).lean();
    if (!attribute) throw new NotFoundError("Attribute not found");

    await AttributeAssignmentModel.updateOne(
      { userId, attributeId, workspaceId: actor.workspaceId, scopeTeamId, scopeProjectId },
      { $setOnInsert: { assignedBy: actor.userId, assignedAt: new Date() } },
      { upsert: true },
    );
    ok(res, { assigned: true }, 201);
  } catch (err) {
    next(err);
  }
}

/** DELETE /admin/users/:id/attributes/:attributeId */
export async function deleteUserAttribute(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const actor = req.actor!;
    const { id: userId, attributeId } = userAttributeParamsSchema.parse(req.params);
    const { scopeTeamId, scopeProjectId } = scopeQuerySchema.parse(req.query);

    await AttributeAssignmentModel.deleteMany({
      userId,
      attributeId,
      workspaceId: actor.workspaceId,
      ...(scopeTeamId !== undefined ? { scopeTeamId } : {}),
      ...(scopeProjectId !== undefined ? { scopeProjectId } : {}),
    });
    ok(res, { revoked: true });
  } catch (err) {
    next(err);
  }
}
