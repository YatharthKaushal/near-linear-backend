import { createApp } from "./app";
import { connectDb, disconnectDb } from "./config/db";
import { env } from "./config/env";
import { reconcileAllWorkspaceRoles } from "./core/authz";
import { logger } from "./core/logger";
import { backfillProjectRoles } from "./modules/access";
import { ensureDefaultStages } from "./modules/stages";
import { WorkspaceModel } from "./modules/workspaces";

async function main(): Promise<void> {
  await connectDb();

  // Phase 19 migration, idempotent, run at every start (there is no shell on the server): give
  // existing admins the attributes added to the catalogue, create the built-in project roles, and
  // turn existing project leads/members into project-role holders.
  try {
    await reconcileAllWorkspaceRoles();
    const workspaceIds = (await WorkspaceModel.find().select("id").lean<{ id: string }[]>()).map((w) => w.id);
    for (const id of workspaceIds) {
      const created = await backfillProjectRoles(id);
      if (created > 0) logger.info({ workspaceId: id, created }, "Backfilled project roles");
      // Every workspace needs the default project-phase stages; there is no shell on the server to run a backfill.
      const stages = await ensureDefaultStages(id);
      if (stages > 0) logger.info({ workspaceId: id, stages }, "Created default stages");
    }
  } catch (err) {
    logger.error({ err }, "Project-access migration failed; continuing to start");
  }

  const app = createApp();
  const server = app.listen(env.PORT, () => {
    logger.info({ port: env.PORT, env: env.NODE_ENV }, "Backend listening");
  });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info({ signal }, "Shutting down");
    server.close(async () => {
      await disconnectDb();
      process.exit(0);
    });
    // Force-exit if graceful shutdown hangs.
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  logger.error({ err }, "Fatal error during startup");
  process.exit(1);
});
