import "dotenv/config";
import { z } from "zod";

/** An unset or empty variable counts as absent, so its default (or "off") applies. */
const emptyToUndefined = (value: unknown): unknown => (value === "" ? undefined : value);

/**
 * Single validated source of truth for every environment variable this backend reads.
 * Every other module imports `env` from here — never `process.env` directly — so a
 * missing/malformed var fails fast at boot instead of surfacing as a confusing runtime bug.
 */
const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(4000),

  MONGODB_URI: z.string().min(1, "MONGODB_URI is required"),
  // Phase 14, task 4. Mongoose's own default (100) is sized for a single instance talking to a
  // generously-provisioned cluster; this deployment has repeatedly hit a much lower real ceiling
  // on a free-tier Atlas cluster this session (see the connection-exhaustion incidents recorded in
  // docs/IMPLEMENTATION_PLAN.md's Phase 12/13 notes). A real deployment runs 2+ instances (Phase
  // 14's own load test) — each with its own pool — so the PER-INSTANCE default here is
  // deliberately conservative; raise it via this var once the target cluster's actual connection
  // ceiling and instance count are known.
  MONGO_MAX_POOL_SIZE: z.coerce.number().int().positive().default(20),

  APP_ORIGIN: z.string().min(1, "APP_ORIGIN is required"),
  COOKIE_DOMAIN: z.string().min(1, "COOKIE_DOMAIN is required"),

  // Number of reverse-proxy hops in front of this process (Express `trust proxy`). 0 = none (local
  // dev). Behind CloudFront + nginx use 2 so `req.ip` is the real client address.
  TRUST_PROXY: z.coerce.number().int().min(0).default(0),

  // Force the auth cookies' `Secure` flag on/off. Unset = on in production, off otherwise. Set to
  // "false" ONLY for a temporary plain-http deployment (e.g. bare Elastic IP before a domain/TLS
  // exists) - browsers refuse to store a Secure cookie received over http, so login would silently
  // fail.
  COOKIE_SECURE: z.enum(["true", "false"]).optional(),

  // When "true", `POST /auth/signup` only works for an email address that has a pending workspace
  // invite (the invitee is created with the invited role and the invite is marked accepted).
  // Unset/"false" keeps signup open: anyone can join the oldest workspace as a member.
  SIGNUP_REQUIRE_INVITE: z.enum(["true", "false"]).optional(),

  // Auth (Phase 3+). Access tokens are signed with this — 32+ chars so it's not brute-forceable.
  /**
   * Where project files and pasted attachments are stored, on this server's own disk. Relative paths
   * are from the backend's working directory. On the EC2 server the server-config workflow sets it
   * to a folder outside the releases, so a deploy never empties it.
   */
  UPLOADS_DIR: z.preprocess(emptyToUndefined, z.string().default("data/uploads")),
  /** The largest single file accepted, in megabytes. */
  UPLOADS_MAX_FILE_MB: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).max(10_240).default(50)),

  JWT_ACCESS_SECRET: z.string().min(32, "JWT_ACCESS_SECRET must be at least 32 characters"),
  SESSION_TTL_DAYS: z.coerce.number().int().positive().default(30),

  // MCP server (Phase 13)
  MCP_SERVICE_SHA256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  MCP_LEGACY_SERVICE_SHA256: z.string().regex(/^[a-f0-9]{64}$/).optional(),

  // Integrations webhook (Phase 12). Routing rules/connections live in Mongo now (task 3),
  // not an env var — INTEGRATIONS_RULES from earlier phases' planning is retired.
  INTEGRATIONS_SIGNING_SECRET: z.string().optional(),
  INTEGRATIONS_ACTOR: z.string().optional(),
});

export type Env = z.infer<typeof envSchema>;

function loadEnv(): Env {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    // eslint-disable-next-line no-console
    console.error("[env] Invalid environment configuration:");
    for (const issue of parsed.error.issues) {
      // eslint-disable-next-line no-console
      console.error(`  - ${issue.path.join(".")}: ${issue.message}`);
    }
    process.exit(1);
  }
  return parsed.data;
}

export const env = loadEnv();
export const isProduction = env.NODE_ENV === "production";
export const cookieSecure = env.COOKIE_SECURE !== undefined ? env.COOKIE_SECURE === "true" : isProduction;
export const isTest = env.NODE_ENV === "test";
