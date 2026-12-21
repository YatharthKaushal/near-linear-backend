import { recordAction } from "../../core/sync-engine/recordAction";
import { InviteModel } from "./model";
import { InviteTokenModel } from "./tokenModel";

export interface PendingInvite {
  id: string;
  workspaceId: string;
  role: "admin" | "member" | "guest";
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The oldest still-pending invite addressed to `email`, in any workspace. Signup uses this so a
 * person who simply signs up with the address an admin invited gets the invited role (and lands in
 * the inviting workspace) without needing the emailed/shared link. Case-insensitive: the invite
 * dialog lowercases what it stores, but an invite written through the API might not be.
 *
 * Deliberately has no imports from `modules/auth` - auth's signup imports this file.
 */
export async function findPendingInviteForEmail(email: string): Promise<PendingInvite | null> {
  const doc = await InviteModel.findOne({
    status: "pending",
    email: new RegExp(`^${escapeRegExp(email.trim())}$`, "i"),
  })
    .sort({ createdAt: 1 })
    .lean<{ id: string; workspaceId: string; role: PendingInvite["role"] } | null>();
  return doc ? { id: doc.id, workspaceId: doc.workspaceId, role: doc.role } : null;
}

/**
 * Marks an invite as accepted: the Invite row is removed (the invitee now shows up as a real member
 * instead) and the delete is recorded as a real SyncAction so connected clients drop the "Pending"
 * row live. Every acceptance token for the invite is revoked so no other copy of the link works.
 */
export async function consumeInvite(workspaceId: string, inviteId: string): Promise<void> {
  await InviteModel.deleteOne({ workspaceId, id: inviteId });
  await recordAction(workspaceId, "Invite", inviteId, "D", undefined);
  await InviteTokenModel.deleteMany({ inviteId });
}
