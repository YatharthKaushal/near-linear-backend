import type { NextFunction, Request, Response } from "express";
import { ok } from "../../core/response";
import { WorkspaceSettingsModel } from "../workspaces/settingsModel";
import { adminSettingsBodySchema } from "./validators";

/** GET /admin/settings (docs/IMPLEMENTATION_PLAN.md Phase 11, task 3's Workspace-level setting). */
export async function getAdminSettings(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const actor = req.actor!;
    const settings = await WorkspaceSettingsModel.findOne({ workspaceId: actor.workspaceId }).lean<{
      signupApprovalRequired: boolean;
      projectAccessEnforced?: boolean;
    } | null>();
    ok(res, {
      signupApprovalRequired: settings?.signupApprovalRequired ?? false,
      projectAccessEnforced: settings?.projectAccessEnforced ?? false,
    });
  } catch (err) {
    next(err);
  }
}

export async function patchAdminSettings(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const actor = req.actor!;
    const input = adminSettingsBodySchema.parse(req.body);
    await WorkspaceSettingsModel.updateOne(
      { workspaceId: actor.workspaceId },
      { $set: input },
      { upsert: true },
    );
    ok(res, input);
  } catch (err) {
    next(err);
  }
}
