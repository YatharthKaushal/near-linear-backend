import type { HookContext } from "../../core/sync-engine/registry";
import { UserModel } from "../users";
import { sendInviteEmail } from "./mailer";
import { mintInviteLink } from "./link";

/**
 * docs/IMPLEMENTATION_PLAN.md Phase 11, task 1's "sends an email with an acceptance link/token" —
 * the one genuinely new side effect an Invite create needs. Everything else about invite
 * creation/listing/revocation already works today through the generic sync engine
 * (frontend/src/components/members/InvitePeopleDialog.tsx writes the row directly; MembersView.tsx
 * reads/deletes it the same way) — no new REST route for any of that.
 */
export async function inviteAfterApply(ctx: HookContext): Promise<void> {
  if (ctx.kind !== "create") return;

  const email = ctx.data.email;
  if (typeof email !== "string") return; // schema already guarantees this; defensive only

  const acceptUrl = await mintInviteLink(ctx.actor.workspaceId, ctx.modelId);

  const inviter = await UserModel.findOne({
    workspaceId: ctx.actor.workspaceId,
    id: ctx.actor.userId,
  }).lean<{ displayName: string } | null>();

  await sendInviteEmail(email, acceptUrl, inviter?.displayName ?? "A workspace admin");
}
