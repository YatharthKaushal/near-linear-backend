import { z } from "zod";

/** Full-row (create) shape — frontend/BACKEND_API.md §4.16. */
export const inviteRowSchema = z.object({
  id: z.string(),
  email: z.string(),
  role: z.enum(["admin", "member", "guest"]),
  invitedById: z.string(),
  status: z.enum(["pending", "revoked"]),
  createdAt: z.string(),
});

export const acceptInviteParamsSchema = z.object({
  token: z.string().min(1),
});

/** `name`/`password` are only required when the invitee has no existing account anywhere. */
export const acceptInviteBodySchema = z.object({
  name: z.string().trim().min(1).optional(),
  password: z.string().min(8, "password must be at least 8 characters").optional(),
});
export type AcceptInviteInput = z.infer<typeof acceptInviteBodySchema>;

export const inviteLinkParamsSchema = z.object({
  id: z.string().min(1),
});
