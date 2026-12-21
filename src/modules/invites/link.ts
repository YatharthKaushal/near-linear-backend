import { env } from "../../config/env";
import { generateInviteToken, hashInviteToken, INVITE_TOKEN_TTL_MS } from "./token";
import { InviteTokenModel } from "./tokenModel";

/**
 * Mints a fresh acceptance token for an existing invite and returns the shareable accept URL.
 *
 * Only the SHA-256 hash of a token is ever stored (see tokenModel.ts), so an already-issued link can
 * never be shown again - "copy invite link" therefore mints a NEW token each time. Older tokens for
 * the same invite stay valid until they expire or the invite is accepted/revoked, so a link that was
 * already shared keeps working.
 */
export async function mintInviteLink(workspaceId: string, inviteId: string): Promise<string> {
  const rawToken = generateInviteToken();
  await InviteTokenModel.create({
    inviteId,
    workspaceId,
    tokenHash: hashInviteToken(rawToken),
    expiresAt: new Date(Date.now() + INVITE_TOKEN_TTL_MS),
  });
  return `${env.APP_ORIGIN}/invites/${rawToken}/accept`;
}
