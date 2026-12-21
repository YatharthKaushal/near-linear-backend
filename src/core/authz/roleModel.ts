import { Schema, model } from "mongoose";

/**
 * docs/IMPLEMENTATION_PLAN.md §4.1/§4.3 — an admin-composable bundle of attributes, scoped to one
 * workspace (each workspace gets its own independent role documents, including its own copies of
 * the three system roles — editing workspace A's "member" role never touches workspace B's).
 *
 * `attributeIds` is a live reference, not a snapshot: `can()` (./can.ts) resolves through this
 * list at authorization time, so editing a role's attributes changes what every holder of that
 * role can do immediately, with no re-login and no per-assignment update needed (§4.2).
 */
const roleSchema = new Schema(
  {
    workspaceId: { type: String, required: true, index: true },
    name: { type: String, required: true },
    description: { type: String, required: false },
    isSystem: { type: Boolean, required: true, default: false },
    /** "project" roles are only ever assigned with `scopeProjectId` (Phase 19); absent = "workspace". */
    kind: { type: String, enum: ["workspace", "project"], required: true, default: "workspace" },
    attributeIds: { type: [{ type: Schema.Types.ObjectId, ref: "Attribute" }], required: true },
  },
  { versionKey: false },
);

roleSchema.index({ workspaceId: 1, name: 1 }, { unique: true });

export const RoleModel = model("Role", roleSchema, "roles");
