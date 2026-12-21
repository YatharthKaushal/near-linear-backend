export { AttributeModel } from "./attributeModel";
export { RoleModel } from "./roleModel";
export { RoleAssignmentModel } from "./roleAssignmentModel";
export { AttributeAssignmentModel } from "./attributeAssignmentModel";
export {
  ATTRIBUTE_CATALOGUE,
  PROJECT_MANAGER_ROLE,
  PROJECT_MEMBER_ROLE,
  SYSTEM_PROJECT_ROLES,
  SYSTEM_ROLE_ATTRIBUTES,
} from "./catalogue";
export type { AttributeDefinition, SystemRoleName } from "./catalogue";
export { can, getEffectiveAttributes } from "./can";
export type { CanContext, EffectiveAttribute } from "./can";
export {
  assignSystemRole,
  ensureSystemRolesForWorkspace,
  reconcileAllWorkspaceRoles,
  seedAttributeCatalogue,
} from "./service";
export { authorize } from "./middleware";
