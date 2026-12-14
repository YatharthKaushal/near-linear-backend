import { randomUUID } from "node:crypto";
import { connectDb, disconnectDb } from "../config/db";
import { assignSystemRole, type SystemRoleName } from "../core/authz";
import { logger } from "../core/logger";
import { AuthCredentialModel } from "../modules/auth/credentialModel";
import { avatarColorFrom, initialsFrom } from "../modules/auth/emailPasswordAuth";
import { hashPassword } from "../modules/auth/password";
import { TeamModel } from "../modules/teams";
import { UserModel } from "../modules/users";
import { UserSettingsModel } from "../modules/view-preferences";
import { WorkflowStateModel } from "../modules/workflow-states";
import {
  DEFAULT_TEAM_COLOR,
  DEFAULT_TEAM_ICON,
  DEFAULT_TEAM_STATES,
  deriveWorkspaceTeamKey,
} from "../modules/workspaces/defaultTeam";
import { WorkspaceMembershipModel } from "../modules/workspaces/membershipModel";
import { WorkspaceModel } from "../modules/workspaces/model";

/**
 * Creates ONE empty workspace (no demo data) with its users and first team, so a fresh database can
 * serve signups (`signup` needs an existing workspace - see getSoleWorkspaceOrThrow). The
 * alternative, `npm run seed`, loads the 80-row demo dataset instead.
 *
 * Idempotent: an existing workspace slug / user email / team key is reused or skipped, never
 * duplicated or overwritten (an existing user's password is NOT reset).
 *
 * All input comes from the environment so no credentials ever live in the repo:
 *   BOOTSTRAP_WORKSPACE_NAME   required, e.g. "NineHawk"
 *   BOOTSTRAP_WORKSPACE_SLUG   optional, default = slugified name
 *   BOOTSTRAP_TEAM_NAME        required, e.g. "Dev Team"
 *   BOOTSTRAP_USERS            required JSON: [{"email","password","role":"admin|member|guest","name"?}]
 *
 * On a deployed box (compiled output, with the backend's .env loaded):
 *   node dist/seed/bootstrapWorkspace.js
 */

interface BootstrapUser {
  email: string;
  password: string;
  role: SystemRoleName;
  name?: string;
}

const ROLES: SystemRoleName[] = ["admin", "member", "guest"];

function required(name: string): string {
  const v = process.env[name];
  if (!v || v.trim() === "") {
    // eslint-disable-next-line no-console
    console.error(`[bootstrap] ${name} is required`);
    process.exit(1);
  }
  return v.trim();
}

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function parseUsers(raw: string): BootstrapUser[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("BOOTSTRAP_USERS is not valid JSON");
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("BOOTSTRAP_USERS must be a non-empty JSON array");
  }
  return parsed.map((u, i) => {
    const o = u as Partial<BootstrapUser>;
    if (!o.email || !o.password || !o.role || !ROLES.includes(o.role)) {
      throw new Error(`BOOTSTRAP_USERS[${i}] needs email, password and role (${ROLES.join("|")})`);
    }
    return { email: o.email.trim().toLowerCase(), password: o.password, role: o.role, name: o.name };
  });
}

async function main(): Promise<void> {
  const workspaceName = required("BOOTSTRAP_WORKSPACE_NAME");
  const slug = process.env.BOOTSTRAP_WORKSPACE_SLUG?.trim() || slugify(workspaceName);
  const teamName = required("BOOTSTRAP_TEAM_NAME");
  const users = parseUsers(required("BOOTSTRAP_USERS"));

  await connectDb();
  const now = new Date().toISOString();

  // ---- workspace ----
  let workspace = await WorkspaceModel.findOne({ slug }).lean<{ id: string } | null>();
  if (!workspace) {
    const id = randomUUID();
    await WorkspaceModel.create({ id, workspaceId: id, slug, name: workspaceName, createdAt: now });
    workspace = { id };
    logger.info({ slug, workspaceId: id }, "Created workspace");
  } else {
    logger.info({ slug, workspaceId: workspace.id }, "Workspace already exists - reusing");
  }
  const workspaceId = workspace.id;

  // ---- users ----
  const userIds: string[] = [];
  for (const u of users) {
    const existing = await UserModel.findOne({ email: u.email }).lean<{ id: string } | null>();
    if (existing) {
      logger.info({ email: u.email }, "User already exists - skipping (password not changed)");
      userIds.push(existing.id);
      continue;
    }
    const userId = randomUUID();
    const displayName = (u.name ?? u.email).split("@")[0]!;
    await UserModel.create({
      id: userId,
      workspaceId,
      email: u.email,
      name: u.name ?? u.email,
      displayName,
      initials: initialsFrom(displayName),
      avatarColor: avatarColorFrom(u.email),
      role: u.role,
      joinedAt: now,
    });
    await AuthCredentialModel.create({ userId, passwordHash: await hashPassword(u.password) });
    await UserSettingsModel.create({
      id: userId,
      workspaceId,
      homeView: "agent",
      theme: "system",
      firstDayOfWeek: "Monday",
      displayFullNames: true,
      convertEmoticons: true,
      commentSubmitKey: "Enter",
      fontSize: "default",
      pointerCursor: false,
      underlineLinks: false,
      disableAnimations: false,
      openInDesktop: false,
      autoAssignSelf: false,
      assignOnStart: false,
    });
    await WorkspaceMembershipModel.create({ userId, workspaceId, status: "active" });
    await assignSystemRole(userId, workspaceId, u.role);
    userIds.push(userId);
    logger.info({ email: u.email, role: u.role }, "Created user");
  }

  // ---- first team (+ the default workflow states the issue UI needs) ----
  const key = deriveWorkspaceTeamKey(teamName);
  const team = await TeamModel.findOne({ workspaceId, key }).lean<{ id: string } | null>();
  if (team) {
    logger.info({ key }, "Team already exists - skipping");
  } else {
    const teamId = randomUUID();
    await TeamModel.create({
      id: teamId,
      workspaceId,
      key,
      name: teamName,
      icon: DEFAULT_TEAM_ICON,
      color: DEFAULT_TEAM_COLOR,
      sortOrder: 0,
      cyclesEnabled: false,
      triageEnabled: false,
      issueCounter: 1,
      memberIds: userIds,
    });
    for (const seed of DEFAULT_TEAM_STATES) {
      await WorkflowStateModel.create({
        id: randomUUID(),
        workspaceId,
        teamId,
        name: seed.name,
        color: seed.color,
        category: seed.category,
        position: seed.position,
      });
    }
    logger.info({ key, teamName, members: userIds.length }, "Created team");
  }

  logger.info({ slug, workspaceId }, "Bootstrap complete");
  await disconnectDb();
}

main().catch((err) => {
  logger.error({ err }, "Bootstrap failed");
  process.exit(1);
});
