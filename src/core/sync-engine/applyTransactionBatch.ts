import { McpServiceActor } from "../authz/serviceActor";
import { ATTRIBUTE_CATALOGUE, PROJECT_MANAGER_ROLE, RoleAssignmentModel, RoleModel, getEffectiveAttributes } from "../authz";
import { fullAccess, getAccessContext, type AccessContext } from "../authz/access";
import { canSeePlacement, placementOf } from "./accessScope";
import { logger } from "../logger";
import { checkAuthorized } from "./authorization";
import { cascadeDelete } from "./cascade";
import { REGISTRY, type ActorContext } from "./registry";
import { recordAction } from "./recordAction";
import { runTransactionSafely, TransactionRejected } from "./transactionRejection";
import { formatZodError } from "./validation";
import {
  MODEL_NAMES,
  type ModelName,
  type MutationResponse,
  type SyncActionType,
  type TransactionData,
  type TransactionKind,
} from "./wireTypes";

const VALID_KINDS: TransactionKind[] = ["create", "update", "delete", "archive", "unarchive"];

/**
 * The one function every write path calls (docs/IMPLEMENTATION_PLAN.md Phase 6, task 3) — the
 * generic mutation route today; Phase 12's webhook and Phase 13's MCP tools reuse this directly
 * with a synthetic bot actor, so issue numbering, sort order, default state, and activity rows
 * (once those hooks exist) are one implementation, not three.
 */
export async function applyTransactionBatch(
  actor: ActorContext,
  transactions: TransactionData[],
  options: { stopOnFailure?: boolean } = {},
): Promise<MutationResponse> {
  const effectiveAttributes = actor instanceof McpServiceActor
    ? ATTRIBUTE_CATALOGUE.map(({ key }) => ({ key }))
    : await getEffectiveAttributes(actor.userId, actor.workspaceId);
  const ordered = [...transactions].sort((a, b) => a.batchIndex - b.batchIndex);
  // Phase 19: the read scope the actor writes under, resolved once per batch. A batch is applied in
  // order, so a project created earlier in it is not "visible" yet to a later transaction - which is
  // why the creator-becomes-manager grant below also extends this context.
  const access = actor instanceof McpServiceActor ? fullAccess() : await getAccessContext(actor.userId, actor.workspaceId);

  const rejected: Record<string, string> = {};
  let lastSyncId = 0;

  for (const tx of ordered) {
    const outcome = await runTransactionSafely(
      () => applyOneTransaction(actor, effectiveAttributes, tx, access),
      (err) => logger.error({ err, transactionId: tx.id, modelName: tx.modelName }, "Unexpected error applying transaction"),
    );

    if (outcome.ok) {
      lastSyncId = outcome.value;
    } else {
      rejected[tx.id] = outcome.message;
      if (options.stopOnFailure) break;
    }
  }

  const hasRejections = Object.keys(rejected).length > 0;
  return { ok: !hasRejections, lastSyncId, ...(hasRejections ? { rejected } : {}) };
}

/**
 * Exported for Phase 11's invite-acceptance flow (modules/invites/service.ts): that flow writes
 * its User/WorkspaceMembership rows directly via their Models rather than through
 * `applyTransactionBatch` — same reason `emailPasswordAuth.signup()` and
 * `workspaces/service.ts:createWorkspace` already do this (the actor doesn't exist/isn't
 * authorized yet, so there's nothing for `checkAuthorized` to check). The Invite row it deletes
 * IS a normal wire model though, and already-connected clients only learn about a delete via a
 * real `SyncAction` — this is that same recording, reused instead of duplicated.
 */
/**
 * Some models have a real uniqueness constraint beyond `{workspaceId, id}` — Team.key
 * (case-insensitive, Phase 1), Project.slug, Initiative.slug. A collision throws Mongo's
 * duplicate-key error (code 11000); without this, that error would fall through
 * `runTransactionSafely`'s generic catch as an opaque "Internal error processing transaction"
 * (Phase 7, task 4 — the concrete case that surfaced this: two teams with the same key).
 */
function isDuplicateKeyError(err: unknown): err is { code: number; keyPattern?: Record<string, unknown> } {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === 11000;
}

async function runUniqueWrite<T>(modelName: ModelName, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      const field =
        Object.keys(err.keyPattern ?? {})
          .filter((key) => key !== "workspaceId" && key !== "id")
          .join(", ") || "a unique field";
      throw new TransactionRejected(`${modelName} ${field} is already in use in this workspace`);
    }
    throw err;
  }
}

/** Splits `{k: v, ...}` into a Mongo `$set`/`$unset` pair — wire `null` means "clear this field" (§4.0). */
function toMongoUpdateOp(changes: Record<string, unknown>): Record<string, unknown> {
  const set: Record<string, unknown> = {};
  const unset: Record<string, ""> = {};
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) unset[key] = "";
    else set[key] = value;
  }
  const op: Record<string, unknown> = {};
  if (Object.keys(set).length > 0) op.$set = set;
  if (Object.keys(unset).length > 0) op.$unset = unset;
  return op;
}

/**
 * Phase 19 write rules. Returns the attributes that count for a row sitting in `projectId`: once
 * project access is enforced, a non-admin's workspace-wide grants do not apply inside a project -
 * they act there through their project role only.
 */
function attributesFor(
  access: AccessContext,
  effective: Awaited<ReturnType<typeof getEffectiveAttributes>>,
  projectId: string | undefined,
): Awaited<ReturnType<typeof getEffectiveAttributes>> {
  if (!access.enforced || access.seeAll || projectId === undefined) return effective;
  return effective.filter((a) => a.scopeProjectId !== undefined);
}

/** Makes the creator of a project (when not an admin) its manager, so they can see and run it. */
async function makeCreatorProjectManager(actor: ActorContext, projectId: string, access: AccessContext): Promise<void> {
  if (!access.enforced || access.seeAll) return;
  const role = await RoleModel.findOne({ workspaceId: actor.workspaceId, name: PROJECT_MANAGER_ROLE, isSystem: true })
    .select("_id")
    .lean<{ _id: unknown } | null>();
  if (!role) return;
  await RoleAssignmentModel.create({
    userId: actor.userId,
    roleId: role._id,
    workspaceId: actor.workspaceId,
    scopeProjectId: projectId,
    assignedBy: actor.userId,
  });
  access.projectIds.add(projectId);
}

async function applyOneTransaction(
  actor: ActorContext,
  effectiveAttributes: Awaited<ReturnType<typeof getEffectiveAttributes>>,
  tx: TransactionData,
  access: AccessContext,
): Promise<number> {
  if (!MODEL_NAMES.includes(tx.modelName as ModelName)) {
    throw new TransactionRejected(`Unknown model "${tx.modelName}"`);
  }
  if (!VALID_KINDS.includes(tx.kind as TransactionKind)) {
    throw new TransactionRejected(`Unknown transaction kind "${tx.kind}"`);
  }
  const modelName = tx.modelName as ModelName;
  const kind = tx.kind as TransactionKind;
  const entry = REGISTRY[modelName];

  if (kind === "create") {
    const parsed = entry.createSchema.safeParse(tx.payload);
    if (!parsed.success) {
      throw new TransactionRejected(`Invalid payload for ${modelName} create: ${formatZodError(parsed.error)}`);
    }
    const data: Record<string, unknown> = { ...(parsed.data as Record<string, unknown>) };
    for (const field of entry.identityFields) data[field] = actor.userId;
    for (const field of entry.serverOwnedFields ?? []) delete data[field]; // the server's to set

    const createPlacement = await placementOf(actor.workspaceId, modelName, { ...data, id: tx.modelId });
    const createProjectId = createPlacement?.projectId;
    // A new Project is not visible to anyone yet (its creator becomes manager only afterwards), and
    // a new Team is not among the teams the actor was resolved to see (it did not exist). Someone
    // allowed to create teams may create one they are on (the app always adds its creator), so the
    // destination check cannot apply to those two; everything else must land somewhere the actor sees.
    const memberIds = data.memberIds;
    const creatingOwnTeam =
      modelName === "Team" && (memberIds === undefined || (Array.isArray(memberIds) && memberIds.includes(actor.userId)));
    if (modelName !== "Project" && !creatingOwnTeam && !canSeePlacement(access, createPlacement)) {
      throw new TransactionRejected(`Not authorized to create ${modelName}`);
    }
    const authorized = checkAuthorized({
      requirement: entry.authorizationFor("create"),
      kind: "create",
      actorUserId: actor.userId,
      modelId: tx.modelId,
      resource: data,
      effectiveAttributes: modelName === "Project" ? effectiveAttributes : attributesFor(access, effectiveAttributes, createProjectId),
      projectId: createProjectId,
    });
    if (!authorized) throw new TransactionRejected(`Not authorized to create ${modelName}`);

    await entry.hooks?.beforeApply?.({ actor, kind: "create", modelId: tx.modelId, data, existing: null });

    // Idempotent upsert by the {workspaceId, id} compound key (§1) — re-creating an id replaces
    // it, matching the contract's "create is never rejected" rule.
    await runUniqueWrite(modelName, () =>
      entry.model.updateOne(
        { workspaceId: actor.workspaceId, id: tx.modelId },
        { $set: { ...data, workspaceId: actor.workspaceId } },
        { upsert: true },
      ),
    );

    await entry.hooks?.afterApply?.({ actor, kind: "create", modelId: tx.modelId, data, existing: null });
    if (modelName === "Project") await makeCreatorProjectManager(actor, tx.modelId, access);
    // The team's statuses are created later in the same batch: they must see the new team.
    if (modelName === "Team" && access.enforced && !access.seeAll) {
      access.memberTeamIds.add(tx.modelId);
      access.visibleTeamIds.add(tx.modelId);
    }
    return recordAction(actor.workspaceId, modelName, tx.modelId, "I", { ...data, id: tx.modelId } as Record<string, unknown> & { id: string });
  }

  if (kind === "delete") {
    const existing = await entry.model
      .findOne({ workspaceId: actor.workspaceId, id: tx.modelId })
      .lean<Record<string, unknown> | null>();
    if (!existing) throw new TransactionRejected(`Unknown ${modelName} id "${tx.modelId}" for delete`);
    const deletePlacement = await placementOf(actor.workspaceId, modelName, existing);
    if (!canSeePlacement(access, deletePlacement)) {
      throw new TransactionRejected(`Unknown ${modelName} id "${tx.modelId}" for delete`);
    }

    const authorized = checkAuthorized({
      requirement: entry.authorizationFor("delete"),
      kind: "delete",
      actorUserId: actor.userId,
      modelId: tx.modelId,
      resource: existing,
      effectiveAttributes: attributesFor(access, effectiveAttributes, deletePlacement?.projectId),
      projectId: deletePlacement?.projectId,
    });
    if (!authorized) throw new TransactionRejected(`Not authorized to delete ${modelName}`);

    await entry.hooks?.beforeApply?.({ actor, kind: "delete", modelId: tx.modelId, data: {}, existing });
    await entry.model.deleteOne({ workspaceId: actor.workspaceId, id: tx.modelId });
    // §4.0's own delete example ("if you delete a Project, emit the Issue updates that clear
    // projectId yourself") plus §10 items 34/35 — the server, not the caller, keeps dependents
    // consistent. See cascade.ts for the relations this actually covers.
    await cascadeDelete(modelName, tx.modelId, actor.workspaceId);
    await entry.hooks?.afterApply?.({ actor, kind: "delete", modelId: tx.modelId, data: {}, existing });

    return recordAction(actor.workspaceId, modelName, tx.modelId, "D", undefined, { existing });
  }

  // update / archive / unarchive
  const existing = await entry.model
    .findOne({ workspaceId: actor.workspaceId, id: tx.modelId })
    .lean<Record<string, unknown> | null>();
  if (!existing) {
    throw new TransactionRejected(`Unknown ${modelName} id "${tx.modelId}" for ${kind}`);
  }

  const existingPlacement = await placementOf(actor.workspaceId, modelName, existing);
  if (!canSeePlacement(access, existingPlacement)) {
    throw new TransactionRejected(`Unknown ${modelName} id "${tx.modelId}" for ${kind}`);
  }

  const authorized = checkAuthorized({
    requirement: entry.authorizationFor(kind),
    kind,
    actorUserId: actor.userId,
    modelId: tx.modelId,
    resource: existing,
    effectiveAttributes: attributesFor(access, effectiveAttributes, existingPlacement?.projectId),
    projectId: existingPlacement?.projectId,
  });
  if (!authorized) throw new TransactionRejected(`Not authorized to ${kind} ${modelName}`);

  let changes: Record<string, unknown>;
  let actionType: SyncActionType;
  if (kind === "archive") {
    changes = { archivedAt: new Date().toISOString() };
    actionType = "A";
  } else if (kind === "unarchive") {
    changes = { archivedAt: null };
    actionType = "V";
  } else {
    const parsed = entry.updateSchema.safeParse(tx.payload ?? {});
    if (!parsed.success) {
      throw new TransactionRejected(`Invalid payload for ${modelName} update: ${formatZodError(parsed.error)}`);
    }
    changes = { ...(parsed.data as Record<string, unknown>) };
    for (const field of entry.identityFields) delete changes[field]; // immutable post-creation
    for (const field of entry.serverOwnedFields ?? []) delete changes[field]; // server is the source of truth
    for (const field of entry.immutableFields ?? []) delete changes[field]; // fixed at creation
    actionType = "U";
  }

  // A move (an issue to another project or team) must land somewhere the actor can see, and be
  // something they may do there.
  if (kind === "update") {
    const destination = await placementOf(actor.workspaceId, modelName, { ...existing, ...changes });
    if (!canSeePlacement(access, destination)) {
      throw new TransactionRejected(`Not authorized to ${kind} ${modelName}`);
    }
    if (destination?.projectId !== existingPlacement?.projectId && destination?.projectId !== undefined) {
      const destinationOk = checkAuthorized({
        requirement: entry.authorizationFor(kind),
        kind,
        actorUserId: actor.userId,
        modelId: tx.modelId,
        resource: { ...existing, ...changes },
        effectiveAttributes: attributesFor(access, effectiveAttributes, destination.projectId),
        projectId: destination.projectId,
      });
      if (!destinationOk) throw new TransactionRejected(`Not authorized to ${kind} ${modelName}`);
    }
  }

  await entry.hooks?.beforeApply?.({ actor, kind, modelId: tx.modelId, data: changes, existing });

  const updateOp = toMongoUpdateOp(changes);
  if (Object.keys(updateOp).length > 0) {
    await runUniqueWrite(modelName, () =>
      entry.model.updateOne({ workspaceId: actor.workspaceId, id: tx.modelId }, updateOp),
    );
  }

  await entry.hooks?.afterApply?.({ actor, kind, modelId: tx.modelId, data: changes, existing });

  return recordAction(
    actor.workspaceId,
    modelName,
    tx.modelId,
    actionType,
    { ...changes, id: tx.modelId } as Record<string, unknown> & { id: string },
    { existing },
  );
}
