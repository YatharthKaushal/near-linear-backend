import { discovery, mcpAuth } from "./modules/mcp/oauth";
import { projectFilesRouter } from "./modules/project-files";
import { uploadsRouter } from "./modules/uploads";
import cookieParser from "cookie-parser";
import cors from "cors";
import express, { type Express } from "express";
import helmet from "helmet";
import { pinoHttp } from "pino-http";
import { env } from "./config/env";
import { errorHandler, notFoundHandler } from "./core/middleware/errorHandler";
import { requestId } from "./core/middleware/requestId";
import { logger } from "./core/logger";
import { ok } from "./core/response";
import { syncRouter } from "./core/sync-engine/routes";
import { accessRouter } from "./modules/access";
import { adminRouter } from "./modules/admin";
import { authRouter } from "./modules/auth";
import { integrationsAdminRouter, integrationsWebhookRouter } from "./modules/integrations";
import { invitesRouter } from "./modules/invites";
import { mcpRouter } from "./modules/mcp";
import { workspacesRouter } from "./modules/workspaces";

/**
 * Assembles the Express app. No `listen()` here — server.ts owns process lifecycle — so this
 * file can be imported directly by supertest in tests without binding a port.
 */
export function createApp(): Express {
  const app = express();

  app.set("trust proxy", env.TRUST_PROXY);
  app.use(requestId);
  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => (req as express.Request).id,
      autoLogging: env.NODE_ENV !== "test",
    }),
  );
  app.use(helmet());
  app.use(
    cors({
      origin: env.APP_ORIGIN,
      credentials: true,
    }),
  );
  app.use(cookieParser());

  // Mounted BEFORE express.json(): this route's response shapes are dictated verbatim by
  // frontend/BACKEND_API.md §7.2 (`{accepted, error}`, not this project's usual `{ok, data}`
  // envelope), including for a malformed-JSON body — see modules/integrations/controller.ts's doc
  // comment. It parses its own body (express.text()) so the global JSON parser never touches it.
  app.use("/api/integrations", integrationsWebhookRouter);
  // Same reasoning, same pattern — see modules/mcp/routes.ts's doc comment (Phase 13).
  app.use("/api/mcp", mcpRouter);

  // Project files and pasted attachments: the request body IS the file, so these mount before the
  // JSON parser (the routers authenticate themselves).
  app.use("/projects/:projectId/files", projectFilesRouter);
  app.use("/uploads", uploadsRouter);

  // Default express.json() limit is 100kb — nowhere near enough for the contract's
  // ATTACHMENT_INLINE_MAX_BYTES (1MB raw -> ~1.34MB base64), and a mutation batch can carry
  // several. Without this, even a single *legitimate*, under-the-cap attachment gets a raw
  // Express-level 413 before ever reaching the mutation route — bypassing the `rejected`
  // mechanism entirely and violating the same "never a bare non-2xx for something the client
  // did within the rules" principle the rest of this engine is built around (frontend/BACKEND_API.md
  // §3.2). 10mb comfortably covers a batch of several near-max attachments; Phase 8's own
  // ATTACHMENT_INLINE_MAX_BYTES check (modules/issues/hooks.ts) still rejects anything actually
  // over the contract's real per-attachment limit, cleanly, as a `rejected` entry.
  app.use(express.json({ limit: "10mb" }));

  app.get("/health", (_req, res) => {
    ok(res, { status: "ok", uptimeSeconds: Math.round(process.uptime()) });
  });

  app.use(discovery);
  app.use("/auth", authRouter);
  app.use("/auth/mcp", mcpAuth);
  app.use("/api/sync", syncRouter);
  app.use("/workspaces", workspacesRouter);
  app.use("/invites", invitesRouter);
  app.use("/access", accessRouter);
  app.use("/admin", adminRouter);
  app.use("/admin/integrations", integrationsAdminRouter);

  // Further business module routers mount here. See README.md's "Module pattern" section for the
  // shape every module follows (proven end to end in Phase 2).

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
