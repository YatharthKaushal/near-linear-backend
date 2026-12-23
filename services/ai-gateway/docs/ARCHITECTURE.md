# Architecture and decisions

## Request paths

**Coding clients** (Claude Code, Codex, Gemini CLI) → `relay.ts`. The relay is deliberately a thin
byte pipe: it forwards the path, query, unknown headers and body untouched, swaps only the credential
header, and streams the response back as it arrives. Usage is read from a *copy* of the stream, so a
metering bug cannot corrupt a response. Model rules (`allowedModels`, `deniedModels`, `rewrites`,
`degradeRewrites`) rewrite a request only when policy says so; otherwise the original bytes go out.
These clients speak one provider's protocol, so they are never moved to another provider.

**Flow agent** → `agent.ts`. A small provider-neutral chat shape. An alias such as `flow/balanced`
lists targets (provider + model); the first healthy one serves the request, and a failure before the
first text delta moves to the next key or provider. Cross-provider routing exists only here.

**Failover rule.** Only before the first response byte reaches the client. After that a failure ends
the connection (relay) or sends an `error` event (agent). Silently continuing on another key would
splice two different answers together.

## Credentials

* Provider API keys are sealed with a random per-secret data key (AES-256-GCM), and the data key is
  wrapped by `GATEWAY_MASTER_KEY`. The credential id and provider are bound in as associated data, so
  a sealed value copied to another row will not open. Rotating the master key re-wraps data keys
  without re-encrypting secrets.
* The API never returns a stored key. The list shows the last four characters only. Logs, errors and
  the audit trail are redacted (`log.ts`) and covered by tests.
* Personal gateway keys (`nhai_…`) are random 256-bit values; only the SHA-256 hash is stored, and
  the key is shown once at creation. They expire (default 90 days) and can be revoked at once.

## Who is allowed to do what

The PMS backend authenticates with an httpOnly session cookie and has no token-introspection endpoint, so the
console forwards the caller's cookie (only the cookie; PMS ignores `Authorization`) to PMS `GET /auth/me`, the
same call the web app makes, and trusts the answer for `IDENTITY_CACHE_SECONDS` (15).

* **Admin / use / audit** come from three attributes in the backend's catalogue (`ai:admin`, `ai:use`,
  `ai:audit:read`), read from `workspacePermissions`, the attributes held **workspace-wide**. `permissions`
  (any scope) is deliberately not used: a grant on one team or project must not make someone a gateway admin.
  A PMS that does not send `workspacePermissions` makes nobody an admin (fail closed). The PMS `role` is
  display-only and ignored unless `ADMIN_ROLES` is set.
* **Signed out vs unavailable.** 401/403/404 and an inactive member or other workspace are "not signed in".
  429, 5xx, a network error, or an answer that is not a PMS answer is "unavailable": the last good answer is
  reused for up to `IDENTITY_STALE_SECONDS`, otherwise the console answers 503. Lookups are de-duplicated and
  backed off for 5 s after a failure, because PMS rate limits `/auth/*` per address and all lookups share one.
* Writes made with a session cookie must come from an origin in `ALLOWED_ORIGINS` (CSRF guard).

**Where it runs, and why a separate process.** The backend is built for several instances sharing one MongoDB.
The gateway keeps a SQLite file, rate limits, key-health state and a settings cache in one process, so it must
be exactly one instance; it also holds long streaming connections that should not share a process with the sync
engine. It lives in the backend repository, with its own `package.json`, and talks to the backend only through
`/auth/me`. Moving its store to MongoDB and running several instances is possible, but needs shared rate limits
and key health first.

**Departure from the requirements doc:** FR-1 reused PMS personal keys for authentication. The gateway issues
its own keys instead, because PMS offers no way to verify a key from outside. What would let the two converge: an
introspection endpoint on the backend.

## What is deliberately not built

* **Subscription pooling.** Anthropic's, OpenAI's and Google's terms bar routing other people's
  requests through a seat's login, and sharing or pooling seats. The vault refuses
  `sk-ant-oat…` / `sk-ant-ort…` tokens, JSON credential files and session tokens
  (`rejectNonApiKey` in `console.ts`). That check catches honest mistakes; it is not a security boundary.
* **Pass-through mode** (FR-23): forwarding each person's *own* seat token unchanged, never storing it.
  Written down but not built, pending written confirmation from each provider that it is allowed.
* **Phase 0 measurements** (usage per person on the current subscriptions) and the build-vs-adopt
  decision: the build assumes "build". Adopting an existing gateway (LiteLLM, Portkey, etc.) is still
  an open alternative for the relay half.

## Storage

SQLite (WAL) behind the `Store` interface. Tables: `credentials`, `flow_keys`, `settings`
(policy, prices, kill switch, team assignments), `budgets`, `usage_events`, `audit_events`. Usage
older than `USAGE_RETENTION_DAYS` is purged daily. Back up the database file *and* keep
`GATEWAY_MASTER_KEY` separately: the database is useless without it.
