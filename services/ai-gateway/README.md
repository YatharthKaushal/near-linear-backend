# Ninehawk AI gateway

One place where the team's AI traffic goes through. Teammates get a personal gateway key instead of a
provider login. The gateway holds the company's provider **API keys**, picks one for each request,
fails over when one is rate limited, counts tokens and cost per person, enforces budgets and model
rules, and sends every request to the providers from a single static IP.

## Where it lives

This package ships in the PMS backend repository (`near-linear-backend`) but is **its own process with its own
`package.json`**, not part of the backend's build or tests (the backend's `tsconfig` and vitest only cover
`src/` and `test/`). It runs on the same server as the backend, as exactly one instance: it keeps a SQLite file
and in-memory rate limits, whereas the backend is built to run several instances. It reads the backend only
through `GET /auth/me`.

The Ninehawk web app reaches it through `/api/ai/*` (an nginx route, or the `AI_GATEWAY_ORIGIN` rewrite in the
frontend's `next.config.ts`); Claude Code, Codex and other tools talk to it directly on its own hostname.

```
Claude Code / Codex / Gemini CLI ──(personal key nhai_…)──┐
Flow agent chat (browser, PMS session) ───────────────────┤
                                                          ▼
                                                  ┌───────────────┐   egress proxy    ┌───────────┐
                                                  │  AI gateway   │ ── static IP ───► │ Anthropic │
                                                  │  vault        │                   │ OpenAI    │
                                                  │  router       │                   │ Google    │
                                                  │  budgets      │                   └───────────┘
                                                  │  metering     │
                                                  └───────────────┘
```

## What is and is not in here

Built: provider-key vault (AES-256-GCM envelope encryption), personal gateway keys (stored as SHA-256
hashes, shown once), byte-for-byte relay with streaming for Anthropic Messages, OpenAI Responses /
Chat Completions and Gemini, key rotation and failover before the first byte, per-key rate and
concurrency limits, usage and cost metering from the provider's own response, budgets (user / team /
workspace, day / month, soft degrade and hard stop), model allow/deny/rewrite rules, kill switches,
audit log, a provider-neutral chat endpoint for the Flow agent that can route across providers,
static-IP egress through a forward proxy, and an egress self-check.

**Deliberately not built:** pooling or re-using anyone's subscription login (Claude Pro/Max/Ultra,
ChatGPT, Antigravity). The vault accepts API keys only and refuses subscription tokens, cookies and
auth files. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Run it

```bash
cd services/ai-gateway
npm install
cp .env.example .env          # fill in GATEWAY_MASTER_KEY (npm run gen-key), PMS_ORIGIN, ALLOWED_WORKSPACES, ALLOWED_ORIGINS
node --env-file=.env --import tsx src/index.ts     # `npm run dev` does NOT read .env: export the variables in your shell first
npm test                      # 100+ tests against mock providers and a fake PMS; needs no real keys
npm run typecheck
```

To run it for real beside the backend (systemd, nginx, the fixed IP), follow [docs/RUNBOOK.md](docs/RUNBOOK.md).

First setup: sign in to PMS as an admin, open **Settings → AI & Agents**, add a provider API key,
click **Test**. Admins are people holding the workspace-wide `ai:admin` attribute (the PMS admin role holds it
once the backend that defines it is deployed). Until then, `ADMIN_BOOTSTRAP_TOKEN` + the
`x-gateway-admin-token` header gives break-glass admin access to `/console/*`; remove it afterwards.

## What teammates configure

After creating a key under **Settings → AI access**:

Claude Code
```bash
export ANTHROPIC_BASE_URL=https://ai.example.com/anthropic
export ANTHROPIC_AUTH_TOKEN=nhai_…
```

Codex (`~/.codex/config.toml`)
```toml
model_provider = "ninehawk"

[model_providers.ninehawk]
name = "Ninehawk AI gateway"
base_url = "https://ai.example.com/openai/v1"
env_key = "NINEHAWK_AI_KEY"
wire_api = "responses"
```
and `export NINEHAWK_AI_KEY=nhai_…`.

Gemini CLI should work with `GOOGLE_GEMINI_BASE_URL=https://ai.example.com/google` and
`GEMINI_API_KEY=nhai_…` (not tested).

## Automatic routing (the prompt router)

Off by default. When on, the gateway reads each prompt typed in Claude Code and lets an OpenAI model answer the
simple ones; Claude Code cannot tell the difference. Set it up under **Settings → AI & Agents → Automatic routing**.

* **Modes:** `off`; `shadow` (decide and record, Claude still answers: measures the saving at no risk); `on`.
* **How it decides:** `codex:` or `claude:` at the start of a prompt wins. Otherwise a small model labels the prompt,
  or keyword rules if none is set or it fails. Anything doubtful stays on Claude. One decision per prompt, kept for
  all the requests Claude Code makes while working on it.
* **What always stays on Claude:** long conversations (`maxContextTokens`: they are cached on Claude, so moving one can
  cost more than it saves), small Claude models, and requests with no faithful translation (PDFs, provider-run tools,
  stop sequences, structured output). The reason is recorded on every request.
* **If OpenAI fails** before producing anything, Claude answers the same request. If it breaks off part way, the client
  gets a retryable error and the retry goes to Claude.
* **Savings** (`GET /console/usage/routing`) price the same tokens on the other model. This is an estimate: it cannot see
  extra steps or redone work.
* **Checked with** Claude Code 2.1.358 against a scripted stand-in for OpenAI. Not yet run against a real OpenAI model,
  so answer quality is unmeasured. Claude Code may add request features this does not know; those requests stay on Claude.
* Code: `src/autoroute.ts` (decide, serve), `src/translate.ts` (formats).

## Endpoints

| Path | Who | What |
| --- | --- | --- |
| `/anthropic/*`, `/openai/*`, `/google/*`, bare `/v1/messages`, `/v1/responses`, `/v1beta/*` | personal gateway key | relay to the provider (inference paths only) |
| `/console/*` | PMS session (cookie), checked against the backend's `GET /auth/me` | management API for the settings pages |
| `/console/chat` | PMS session | Flow agent chat, server-sent events |
| `/healthz`, `/readyz` | none | liveness / readiness |

Everything in `/console` answers `{ "data": … }` or `{ "error": { "code", "message" } }`.

## Configuration

See `.env.example`; every variable is documented there and validated at start-up (the process refuses
to boot on a bad value and says which).

## Limits to know about

* **One instance.** Rate limits, concurrency caps and the key-health cache live in memory, and storage
  is SQLite. That is fine for a team of a few dozen. Running several replicas needs the `Store`
  interface moved to Postgres and the limiters moved to Redis.
* **Budgets are a guard, not a ledger.** They are checked before a request and settled after, so a
  burst of parallel requests can overshoot a limit slightly. A model with no configured price counts
  as unpriced and does not move a dollar budget; the dashboard shows how many requests were unpriced.
* **A person who leaves PMS keeps a working gateway key** until it expires (90 days by default) or an
  admin revokes it, because PMS has no introspection endpoint for the gateway to ask. Revoke keys, or
  put the user on the kill switch, when someone leaves.
* **Streams that report no usage are not metered.** Anthropic and OpenAI Responses streams carry usage;
  an OpenAI Chat Completions stream only does if the client sends `stream_options.include_usage`. When no
  usage is seen the request is recorded with no cost (not as a $0 call), so it shows up in the
  dashboard's "unpriced" count and moves no budget. `count_tokens` calls are not recorded.
* **Model rules need a readable request.** With any allow/deny/rewrite rule active, a request whose
  model cannot be read (compressed body, unparseable JSON) is refused with a 400 instead of passing
  through. A rewrite to a model that lacks a feature the client asked for can come back as an upstream 400.
* **`ALLOWED_WORKSPACES` is mandatory with `PMS_ORIGIN`.** The gateway refuses to start without it, so
  a member or admin of some other PMS workspace cannot use or administer it. `*` means every workspace.
* **Team budgets follow the team assignments an admin keeps in the console** (AI & Agents → Teams), not
  PMS teams. "Fill in from PMS teams" copies them over.
* **Behind Next's rewrite, the chat stream needs `Cache-Control: no-transform`.** The gateway sets it;
  without it the proxy gzips and buffers the stream and the answer arrives all at once. Keep that header
  if you put another proxy in front.
* **Defaults are untested against real tools.** 120 requests/min and 8 concurrent per key were chosen
  without measuring Claude Code subagent bursts; tune `RATE_LIMIT_RPM` / `MAX_CONCURRENT_PER_KEY` (see
  `.env.example`) after watching real use.
* **Never run against a real provider in development.** Everything was tested against local mock
  upstreams. The first real-key run should be one test call from the console's "Test" button.
* **PMS limits `/auth/*` to 200 requests per 15 minutes per address**, and every session check the gateway makes
  comes from one address. It caches answers (`IDENTITY_CACHE_SECONDS`, 15), shares simultaneous checks, and
  reuses the last good answer for `IDENTITY_STALE_SECONDS` (300) if PMS answers 429 or 5xx. After that people get
  `503 identity_unavailable` ("try again"), never a false "sign in". The cost of the fallback: a session revoked
  in PMS can keep working here for up to that long, but only while PMS cannot be asked.
* **Admin rights come from workspace-wide attributes only.** `ai:admin`, `ai:use` and `ai:audit:read` held on
  one team or project are ignored, and the PMS `role` field (display-only there) is ignored unless `ADMIN_ROLES`
  is set. A PMS that does not report `workspacePermissions` makes nobody an admin.
* **Gateway keys are not PMS keys.** PMS has no way to verify a key from outside, so the gateway issues its own
  (`nhai_…`). Revoking someone in PMS does not revoke their gateway keys.
