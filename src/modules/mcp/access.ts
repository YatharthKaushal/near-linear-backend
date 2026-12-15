import { Schema, model } from "mongoose";
import { timingSafeEqual } from "node:crypto";
import { env } from "../../config/env";
import { generateRefreshToken, hashRefreshToken as digest } from "../auth/tokens";
import { McpServiceActor } from "../../core/authz/serviceActor";
import { WorkspaceModel } from "../workspaces/model";
import { WorkspaceMembershipModel } from "../workspaces/membershipModel";
import { UserModel } from "../users";
import { ToolError } from "./resolvers";

export const secret = (kind: string) => "pms_" + kind + "_" + generateRefreshToken();
export { digest };
export const issuer = new URL(env.APP_ORIGIN).origin;
export const resource = issuer + "/api/mcp";
export const metadata = "/.well-known/oauth-protected-resource/api/mcp";

const schema = new Schema({
  userId: { type: String, required: true, index: true },
  workspaceId: { type: String, required: true },
  name: { type: String, required: true },
  kind: { type: String, enum: ["key", "oauth"], required: true },
  accessHash: { type: String, required: true, unique: true },
  createdAt: { type: Date, default: Date.now },
  lastUsedAt: Date,
  suffix: String,
  clientId: String,
  accessExpiresAt: Date,
  refreshHash: { type: String, unique: true, sparse: true },
  previousHash: String,
  expiresAt: { type: Date, expires: 0 },
}, { versionKey: false });
export const Grant = model("McpGrant", schema);

export type Principal = { userId: string; workspaceId: string } | "service";
export async function authenticate(header = ""): Promise<Principal | null> {
  const token = /^Bearer\s+(\S+)$/i.exec(header.trim())?.[1];
  if (!token) return null;
  // Only the dedicated service formats can match a global verifier.
  // Personal keys and OAuth access tokens always follow the grant path.
  const verifier = /^pms_service_[a-f0-9]{64}$/.test(token) ? env.MCP_SERVICE_SHA256
    : /^[A-Za-z0-9]{48}$/.test(token) ? env.MCP_LEGACY_SERVICE_SHA256 : undefined;
  if (verifier && timingSafeEqual(Buffer.from(digest(token)), Buffer.from(verifier))) return "service";
  if (!/^pms_(key|access)_[a-f0-9]{64}$/.test(token)) return null;
  const now = new Date();
  const grant = await Grant.findOneAndUpdate({
    accessHash: digest(token),
    $or: [{ kind: "key", expiresAt: null }, { kind: "key", expiresAt: { $gt: now } }, { kind: "oauth", accessExpiresAt: { $gt: now }, expiresAt: { $gt: now } }],
  }, { $set: { lastUsedAt: now } }).lean();
  return grant && { userId: grant.userId, workspaceId: grant.workspaceId };
}

type Workspace = { id: string; slug: string; name: string };
export async function availableWorkspaces(principal: Principal): Promise<Workspace[]> {
  if (principal === "service") {
    return WorkspaceModel.find({ $expr: { $eq: ["$id", "$workspaceId"] } }, "id name slug").lean<Workspace[]>();
  }
  const { userId } = principal;
  // Match the app's membership gate, including pre-membership profiles.
  const [profiles, blocked] = await Promise.all([
    UserModel.distinct("workspaceId", { id: userId }),
    WorkspaceMembershipModel.distinct("workspaceId", { userId, status: { $ne: "active" } }),
  ]);
  return WorkspaceModel.find({
    id: { $in: profiles, $nin: blocked }, $expr: { $eq: ["$id", "$workspaceId"] },
  }, "id name slug").lean<Workspace[]>();
}

export async function toolContext(principal: Principal, selector: unknown) {
  const workspaces = await availableWorkspaces(principal);
  if (principal === "service" && selector === undefined && workspaces.length !== 1) {
    throw new ToolError("Specify a workspace from list_workspaces.");
  }
  const hint = selector === undefined
    ? (principal === "service" ? workspaces[0]?.id : principal.workspaceId)
    : selector;
  const workspace = workspaces.find(w => w.id === hint) ?? workspaces.find(w => w.slug === hint);
  if (!workspace) throw new ToolError("Workspace unavailable. Use list_workspaces and specify an active workspace.");
  const workspaceId = workspace.id;
  if (principal === "service") return { workspaceId, actor: new McpServiceActor(workspaceId) };
  const actor = await UserModel.findOne({ workspaceId, id: principal.userId }).lean<{ id: string; displayName: string } | null>();
  if (!actor) throw new ToolError("Workspace unavailable.");
  return { workspaceId, actor };
}
