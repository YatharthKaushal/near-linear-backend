import { z } from "zod";

export const PROVIDER_IDS = ["anthropic", "openai", "google"] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

const csv = (fallback = "") =>
  z
    .string()
    .default(fallback)
    .transform((v) =>
      v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    );

const schema = z.object({
  PORT: z.coerce.number().int().min(0).max(65535).default(8787),
  HOST: z.string().default("0.0.0.0"),
  DATABASE_PATH: z.string().default("./data/gateway.db"),

  /** base64 of 32 random bytes. `npm run gen-key` prints one. */
  GATEWAY_MASTER_KEY: z.string({ error: "GATEWAY_MASTER_KEY is required. Run \"npm run gen-key\"." }).min(1, "GATEWAY_MASTER_KEY is required"),
  /** Old master key, kept only while re-wrapping stored secrets after a rotation. */
  GATEWAY_MASTER_KEY_PREVIOUS: z.string().optional(),

  /** Where the PMS backend lives. Used to resolve a signed-in session through GET /auth/me. */
  PMS_ORIGIN: z.string().url().optional(),
  /** Only people in these PMS workspaces (id or slug) may use the console. Required with PMS_ORIGIN; "*" allows every workspace. */
  ALLOWED_WORKSPACES: csv(),
  /**
   * PMS roles treated as gateway admins. Empty by default: the PMS `role` field is display-only, and
   * the `ai:admin` attribute (held workspace-wide) is what makes someone a gateway admin.
   */
  ADMIN_ROLES: csv(),
  AI_ADMIN_ATTRIBUTE: z.string().default("ai:admin"),
  AI_USE_ATTRIBUTE: z.string().default("ai:use"),
  AI_AUDIT_ATTRIBUTE: z.string().default("ai:audit:read"),
  /** When false, every active workspace member may create keys and chat. */
  REQUIRE_AI_USE_ATTRIBUTE: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  /** How long a PMS session answer is trusted. A revoked session stops working within this time. */
  IDENTITY_CACHE_SECONDS: z.coerce.number().int().min(1).max(600).default(15),
  /**
   * If PMS cannot be asked (busy, restarting, rate limited), the last good answer for that session
   * is reused for this long instead of signing everyone out. 0 turns the fallback off.
   */
  IDENTITY_STALE_SECONDS: z.coerce.number().int().min(0).max(3600).default(300),
  /** Break-glass admin token for first setup. Leave unset in production once roles work. */
  ADMIN_BOOTSTRAP_TOKEN: z.string().min(24).optional(),
  /** Browser origins allowed to make cookie-authenticated changes (CSRF guard). */
  ALLOWED_ORIGINS: csv(),
  /** Public URL of this gateway, shown in the client setup snippets. */
  PUBLIC_BASE_URL: z.string().url().optional(),

  /** Forward proxy that owns the static egress IP (http://host:port). Unset = connect directly. */
  EGRESS_PROXY_URL: z.string().url().optional(),
  EXPECTED_EGRESS_IP: z.string().optional(),
  EGRESS_CHECK_URL: z.string().url().default("https://api.ipify.org?format=json"),

  UPSTREAM_ANTHROPIC_URL: z.string().url().default("https://api.anthropic.com"),
  UPSTREAM_OPENAI_URL: z.string().url().default("https://api.openai.com"),
  UPSTREAM_GOOGLE_URL: z.string().url().default("https://generativelanguage.googleapis.com"),

  MAX_BODY_BYTES: z.coerce.number().int().positive().default(64 * 1024 * 1024),
  HEADERS_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  RATE_LIMIT_RPM: z.coerce.number().int().positive().default(120),
  MAX_CONCURRENT_PER_KEY: z.coerce.number().int().positive().default(8),
  USAGE_RETENTION_DAYS: z.coerce.number().int().positive().default(365),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
});

export interface Config {
  port: number;
  host: string;
  databasePath: string;
  masterKey: Buffer;
  previousMasterKey: Buffer | undefined;
  pmsOrigin: string | undefined;
  allowedWorkspaces: string[];
  adminRoles: string[];
  identityCacheMs: number;
  identityStaleMs: number;
  adminAttribute: string;
  useAttribute: string;
  auditAttribute: string;
  requireUseAttribute: boolean;
  adminBootstrapToken: string | undefined;
  allowedOrigins: string[];
  publicBaseUrl: string | undefined;
  egressProxyUrl: string | undefined;
  expectedEgressIp: string | undefined;
  egressCheckUrl: string;
  upstreams: Record<ProviderId, URL>;
  maxBodyBytes: number;
  headersTimeoutMs: number;
  rateLimitRpm: number;
  maxConcurrentPerKey: number;
  usageRetentionDays: number;
  logLevel: "debug" | "info" | "warn" | "error";
}

function decodeKey(value: string, name: string): Buffer {
  const key = Buffer.from(value, "base64");
  if (key.length !== 32) {
    throw new Error(`${name} must be base64 of exactly 32 bytes (got ${key.length}). Run "npm run gen-key".`);
  }
  return key;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  // A blank `KEY=` line (as in .env.example, or a systemd EnvironmentFile) means "not set". Without
  // this, `node --env-file=.env` hands the schema empty strings and the gateway refuses to start on
  // ADMIN_BOOTSTRAP_TOKEN= or EGRESS_PROXY_URL=. A value that is present but wrong is still rejected.
  const present = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined && value.trim() !== ""));
  const parsed = schema.safeParse(present);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new Error(`Invalid gateway configuration:\n${lines.join("\n")}`);
  }
  const v = parsed.data;
  if (v.PMS_ORIGIN && v.ALLOWED_WORKSPACES.length === 0) {
    throw new Error(
      "Invalid gateway configuration:\n  ALLOWED_WORKSPACES: required when PMS_ORIGIN is set. List the PMS workspace id or slug that owns this gateway, " +
        "so members and admins of other workspaces cannot use or administer it. Use ALLOWED_WORKSPACES=* only if this PMS hosts a single company.",
    );
  }
  return {
    port: v.PORT,
    host: v.HOST,
    databasePath: v.DATABASE_PATH,
    masterKey: decodeKey(v.GATEWAY_MASTER_KEY, "GATEWAY_MASTER_KEY"),
    previousMasterKey: v.GATEWAY_MASTER_KEY_PREVIOUS
      ? decodeKey(v.GATEWAY_MASTER_KEY_PREVIOUS, "GATEWAY_MASTER_KEY_PREVIOUS")
      : undefined,
    pmsOrigin: v.PMS_ORIGIN?.replace(/\/+$/, ""),
    allowedWorkspaces: v.ALLOWED_WORKSPACES,
    adminRoles: v.ADMIN_ROLES,
    identityCacheMs: v.IDENTITY_CACHE_SECONDS * 1000,
    identityStaleMs: v.IDENTITY_STALE_SECONDS * 1000,
    adminAttribute: v.AI_ADMIN_ATTRIBUTE,
    useAttribute: v.AI_USE_ATTRIBUTE,
    auditAttribute: v.AI_AUDIT_ATTRIBUTE,
    requireUseAttribute: v.REQUIRE_AI_USE_ATTRIBUTE,
    adminBootstrapToken: v.ADMIN_BOOTSTRAP_TOKEN,
    allowedOrigins: v.ALLOWED_ORIGINS,
    publicBaseUrl: v.PUBLIC_BASE_URL?.replace(/\/+$/, ""),
    egressProxyUrl: v.EGRESS_PROXY_URL,
    expectedEgressIp: v.EXPECTED_EGRESS_IP,
    egressCheckUrl: v.EGRESS_CHECK_URL,
    upstreams: {
      anthropic: new URL(v.UPSTREAM_ANTHROPIC_URL),
      openai: new URL(v.UPSTREAM_OPENAI_URL),
      google: new URL(v.UPSTREAM_GOOGLE_URL),
    },
    maxBodyBytes: v.MAX_BODY_BYTES,
    headersTimeoutMs: v.HEADERS_TIMEOUT_MS,
    rateLimitRpm: v.RATE_LIMIT_RPM,
    maxConcurrentPerKey: v.MAX_CONCURRENT_PER_KEY,
    usageRetentionDays: v.USAGE_RETENTION_DAYS,
    logLevel: v.LOG_LEVEL,
  };
}
