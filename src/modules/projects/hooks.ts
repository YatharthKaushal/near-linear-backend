import { reconcileProjectRolesFromFields } from "../access/service";
import { deriveSlug } from "../../core/sync-engine/slug";
import type { HookContext } from "../../core/sync-engine/registry";

/** docs/IMPLEMENTATION_PLAN.md Phase 9, task 2: generate a slug on create if the client omitted one. */
export function projectBeforeApply(ctx: HookContext): void {
  if (ctx.kind !== "create") return;
  if (typeof ctx.data.slug === "string" && ctx.data.slug.trim() !== "") return;
  const name = typeof ctx.data.name === "string" ? ctx.data.name : "";
  ctx.data.slug = deriveSlug(name, ctx.modelId);
}

/**
 * Phase 19: the member picker (`memberIds`) and `leadId` are the existing way to put people on a
 * project, so editing them grants/revokes the matching project role.
 */
export async function projectAfterApply(ctx: HookContext): Promise<void> {
  if (ctx.kind !== "create" && ctx.kind !== "update") return;
  if (ctx.kind === "update" && !("memberIds" in ctx.data) && !("leadId" in ctx.data)) return;
  await reconcileProjectRolesFromFields(ctx.actor.workspaceId, ctx.modelId, {
    removeUnlisted: ctx.kind === "update",
    keepUserId: ctx.actor.userId,
    assignedBy: ctx.actor.userId,
  });
}
