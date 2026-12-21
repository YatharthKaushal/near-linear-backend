import { can, type CanContext, type EffectiveAttribute } from "../authz";
import type { TransactionKind } from "./wireTypes";

/**
 * Per-(model, kind) authorization rule (docs/IMPLEMENTATION_PLAN.md Phase 6, task 3/§4.4). Three
 * shapes, covering every case the 18 models need:
 * - `owner`: allowed only if the acting user IS the resource (e.g. your own UserSettings/Favorite).
 *   On create, always true except when the owner field is the row's own `id` (UserSettings) — then
 *   the transaction's `modelId` itself must equal the actor's id.
 * - `attribute`: allowed if the actor holds ANY of the listed attributes (RBAC/ABAC, Phase 5).
 * - `attributeOrOwner`: either suffices (e.g. an admin OR the user editing their own profile).
 */
export interface OwnerRequirement {
  kind: "owner";
  field: string;
}
export interface AttributeRequirement {
  kind: "attribute";
  keys: string[];
}
export interface AttributeOrOwnerRequirement {
  kind: "attributeOrOwner";
  keys: string[];
  field: string;
}
/** Any signed-in member of the workspace; the model's own hook decides who may do what to a given row. */
export interface MemberRequirement {
  kind: "member";
}
/**
 * Never allowed through the sync engine. For rows only a server route may create (a project file
 * exists only after its bytes are on disk), so a client cannot invent one pointing at a stored path.
 */
export interface ServerOnlyRequirement {
  kind: "serverOnly";
}
export type AuthzRequirement =
  | OwnerRequirement
  | AttributeRequirement
  | AttributeOrOwnerRequirement
  | MemberRequirement
  | ServerOnlyRequirement;

export function attribute(...keys: string[]): AttributeRequirement {
  return { kind: "attribute", keys };
}
export function serverOnly(): ServerOnlyRequirement {
  return { kind: "serverOnly" };
}
export function member(): MemberRequirement {
  return { kind: "member" };
}
export function owner(field: string): OwnerRequirement {
  return { kind: "owner", field };
}
export function attributeOrOwner(keys: string[], field: string): AttributeOrOwnerRequirement {
  return { kind: "attributeOrOwner", keys, field };
}

export interface AuthzCheckParams {
  requirement: AuthzRequirement;
  kind: TransactionKind;
  actorUserId: string;
  modelId: string;
  /** Existing row for update/delete/archive/unarchive; the row being created for create; null only when genuinely absent (never for create). */
  resource: Record<string, unknown> | null;
  effectiveAttributes: EffectiveAttribute[];
  /** The project the row sits in, when that is not simply `resource.projectId` (Project itself, Comment). */
  projectId?: string;
}

export function checkAuthorized(params: AuthzCheckParams): boolean {
  const { requirement, kind, actorUserId, modelId, resource, effectiveAttributes, projectId } = params;

  const ownerCheck = (field: string): boolean => {
    if (kind === "create") {
      // Every self-owned model except UserSettings force-attributes the owning field to the
      // actor on create (applyTransactionBatch), so create is unconditionally allowed. UserSettings
      // has no separate owner field — its `id` *is* the userId — so `modelId` itself must match.
      return field !== "id" || modelId === actorUserId;
    }
    return resource?.[field] === actorUserId;
  };

  if (requirement.kind === "serverOnly") return false;
  if (requirement.kind === "member") return true;
  if (requirement.kind === "owner") {
    return ownerCheck(requirement.field);
  }

  const context: CanContext = {
    resource: resource ?? undefined,
    teamId: typeof resource?.teamId === "string" ? (resource.teamId as string) : undefined,
    projectId: projectId ?? (typeof resource?.projectId === "string" ? (resource.projectId as string) : undefined),
  };
  const attributeOk = requirement.keys.some((key) => can(actorUserId, effectiveAttributes, key, context));

  if (requirement.kind === "attribute") return attributeOk;
  return attributeOk || ownerCheck(requirement.field);
}
