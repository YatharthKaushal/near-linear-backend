import { z } from "zod";

export const memberRoleBodySchema = z.object({
  role: z.enum(["admin", "member", "guest"]),
});

export const userIdParamSchema = z.object({ id: z.string().min(1) });

export const pendingMembersQuerySchema = z.object({
  status: z.enum(["pending", "active", "rejected", "removed"]).optional(),
});

const CATEGORIES = ["triage", "backlog", "unstarted", "started", "completed", "canceled"] as const;

export const createRoleSchema = z.object({
  name: z.string().trim().min(1),
  description: z.string().trim().optional(),
  attributeKeys: z.array(z.string()).default([]),
});
export type CreateRoleInput = z.infer<typeof createRoleSchema>;

export const updateRoleSchema = z.object({
  name: z.string().trim().min(1).optional(),
  description: z.string().trim().optional(),
  attributeKeys: z.array(z.string()).optional(),
});
export type UpdateRoleInput = z.infer<typeof updateRoleSchema>;

export const roleIdParamSchema = z.object({ id: z.string().min(1) });
export const roleAttributeParamsSchema = z.object({ id: z.string().min(1), attributeId: z.string().min(1) });

export const scopeBodySchema = z.object({
  scopeTeamId: z.string().optional(),
  scopeProjectId: z.string().optional(),
});
export type ScopeInput = z.infer<typeof scopeBodySchema>;

export const userRoleParamsSchema = z.object({ id: z.string().min(1), roleId: z.string().min(1) });
export const userAttributeParamsSchema = z.object({ id: z.string().min(1), attributeId: z.string().min(1) });

export const scopeQuerySchema = z.object({
  scopeTeamId: z.string().optional(),
  scopeProjectId: z.string().optional(),
});

export const teamIdParamSchema = z.object({ id: z.string().min(1) });
export const transitionRuleParamsSchema = z.object({ id: z.string().min(1), ruleId: z.string().min(1) });

export const createTransitionRuleSchema = z.object({
  fromCategory: z.enum(CATEGORIES),
  toCategory: z.enum(CATEGORIES),
  requiredAttribute: z.string().optional(),
  requiredFields: z.array(z.string()).optional(),
});
export type CreateTransitionRuleInput = z.infer<typeof createTransitionRuleSchema>;

export const adminSettingsBodySchema = z
  .object({
    signupApprovalRequired: z.boolean().optional(),
    projectAccessEnforced: z.boolean().optional(),
  })
  .refine((v) => v.signupApprovalRequired !== undefined || v.projectAccessEnforced !== undefined, {
    message: "Provide at least one setting",
  });
