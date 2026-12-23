# Runbook

The gateway runs as its own process **on the same server as the PMS backend** (the EC2 instance behind
nginx), so it shares that server's fixed IP. It is not part of the backend's process: the backend is built
to run several instances sharing one MongoDB, while the gateway keeps a SQLite file and in-memory limits
and must run as exactly one instance.

None of the files below were run in the environment they were written in (no server, no container
runtime). Treat them as a starting point and check each step.

## 1. Deploy

**Order matters. Deploy the backend first.**

1. **Backend first.** This repo's backend adds three attributes to its catalogue: `ai:admin`, `ai:use`,
   `ai:audit:read`. They exist (and the admin role holds them) only after the new backend build has started;
   it reconciles roles at every start. Until then nobody is a gateway admin. Check: Settings → Roles &
   permissions lists "Manage AI access". (Break-glass if you are stuck: `ADMIN_BOOTSTRAP_TOKEN`, §3.)
2. **Server.** Use the backend's server. Node 20.6 or newer (the backend needs 20 or newer already).
   ```bash
   sudo useradd --system --home /opt/ai-gateway --shell /usr/sbin/nologin aigateway
   sudo mkdir -p /opt/ai-gateway /var/lib/ai-gateway /etc/ai-gateway
   # copy services/ai-gateway from this repo into /opt/ai-gateway (rsync, git checkout, or your pipeline)
   cd /opt/ai-gateway && sudo -u aigateway npm ci --omit=dev
   sudo chown -R aigateway:aigateway /var/lib/ai-gateway
   ```
   `better-sqlite3` is a native module; `npm ci` fetches a prebuilt one, or needs a compiler (`build-essential`,
   `python3`) if there is none for your Node version.
3. **Settings.** `cp .env.example /etc/ai-gateway/env`, `chmod 600`, then fill in:
   * `GATEWAY_MASTER_KEY`: `npm run gen-key`. Keep a copy in your password manager. Losing it makes every
     stored provider key unreadable.
   * `PMS_ORIGIN=http://127.0.0.1:4000`: the backend's local address and port (its `PORT`, 4000 by default).
   * `ALLOWED_WORKSPACES`: the workspace slug. `ALLOWED_ORIGINS`: the web app's browser origin
     (`https://…`, as people see it).
   * `PUBLIC_BASE_URL=https://ai.example.com`: the gateway's own hostname (step 5).
   * `HOST=127.0.0.1`. The data goes in `/var/lib/ai-gateway` (the service file sets `DATABASE_PATH`).
     Keep the database outside any folder a deploy replaces, as the backend does for `UPLOADS_DIR`.
4. **Run it.** `deploy/ai-gateway.service` is a systemd unit for this layout. Then
   `curl -s http://127.0.0.1:8787/healthz` (process up) and `/readyz` (database reachable, and which
   providers have a key).
5. **nginx + DNS.** `deploy/nginx.conf.example` has both server blocks:
   * a hostname for the gateway itself (`ai.example.com`), which Claude Code, Codex and Gemini CLI use
     directly. Point its DNS **straight at the server's fixed IP, not through CloudFront**: answers stream
     for minutes and a CDN in the middle can buffer them or cut a quiet connection.
   * a `location /api/ai/` inside the existing web-app server block, for the settings pages. If the web
     app is not behind this nginx, skip it and set `AI_GATEWAY_ORIGIN` in the web app instead.
   Keep `proxy_buffering off` and long read timeouts on both.

The backend's own deploy pipeline is not in either repository, so how this process gets started on a deploy
(and who copies new code into `/opt/ai-gateway`) is yours to wire in. A new build of the gateway is a
restart of this one service; the backend does not need to restart.

## 2. Static egress IP

Providers see the address a connection leaves from. On an EC2 instance that is its Elastic IP **if the
instance is in a public subnet with the address attached to it**. If it sits in a private subnet behind a
NAT gateway, the NAT's address is what providers see. Do not assume: ask the gateway.

1. Set `EXPECTED_EGRESS_IP` to the address you expect and restart.
2. The gateway checks it at boot (a mismatch is logged at error level), and **Settings → AI & Agents →
   Check egress IP** shows the address a provider would see.

Other shapes, if the gateway ever has to run where it does not own the fixed address:

* **Egress through a forward proxy that owns the address.** Run Squid (`deploy/squid.conf`) on the fixed-IP
  host and set `EGRESS_PROXY_URL=http://proxy-host:3128`. The config only allows HTTPS `CONNECT` to the three
  provider hosts. `deploy/docker-compose.example.yml` runs both in containers. Neither was built or run.

A fixed IP is an address you can allow-list and that stays the same when the gateway moves. It does not
make provider traffic "private", and providers may still rate-limit or flag an address by volume.

## 3. First setup

1. Sign in to PMS as an admin → Settings → AI & Agents. (The admin role holds `ai:admin`. To let others
   manage AI, add "Manage AI access" to their role under Settings → Roles & permissions; it must be a
   workspace-wide grant. A grant on one team or project does not count.)
2. Add the provider API keys (one per provider at minimum; two or more per provider gives failover).
   Click **Test** on each: it calls the provider's free model-list endpoint.
3. Set **prices** for the models you use (the gateway ships with none, because list prices change and a
   wrong number silently skews every budget). Until a model is priced its requests are counted but not costed.
4. Set budgets and routing aliases. Under **Teams**, use "Fill in from PMS teams" to put people in budget
   teams, then adjust.
5. Ask one person to create a key under Settings → AI access and use it from Claude Code. Watch Usage.
6. Decide whether everyone may use AI (the default) or only people holding `ai:use`: set
   `REQUIRE_AI_USE_ATTRIBUTE=true` and give `ai:use` to the roles that should have it.

If nobody is an admin yet (the backend with the new attributes is not deployed, or a role is misconfigured),
`ADMIN_BOOTSTRAP_TOKEN` plus the `x-gateway-admin-token` header gives break-glass admin access to `/console/*`.
It cannot own keys. Remove it once an admin can sign in.

## 4. Routine operations

| Task | How |
| --- | --- |
| Someone leaves | Their gateway keys keep working until they expire (90 days) or are revoked; the gateway does not watch PMS membership. Revoke their keys (Settings → AI & Agents → People & keys) or suspend them |
| Provider key leaked or revoked at the provider | Create a new key at the provider, **Rotate** it in the gateway (same entry), then revoke the old one at the provider |
| Pause everything | Kill switch → global (people see your message) |
| Pause one provider | Kill switch → provider |
| Rotate `GATEWAY_MASTER_KEY` | Put the old value in `GATEWAY_MASTER_KEY_PREVIOUS`, the new one in `GATEWAY_MASTER_KEY`, restart (secrets are re-wrapped at boot), then remove the previous value |
| Backup | Copy `gateway.db` (use `sqlite3 gateway.db ".backup out.db"` while running). Store `GATEWAY_MASTER_KEY` separately |
| Provider shows `auth_failed` | The provider rejected the key. Fix at the provider, rotate, **Test** |
| A key keeps cooling down | It is being rate limited by its own provider plan; add another key or lower usage |
| Upgrade | Replace the code in `/opt/ai-gateway`, `npm ci --omit=dev`, `systemctl restart ai-gateway`. Schema migrations run at start (`PRAGMA user_version`) |
| Roll back the backend change | Removing the three attributes from the catalogue leaves them stored; harmless, but nobody is a gateway admin until they return |

## 5. What to watch

* `egress address does not match EXPECTED_EGRESS_IP` in the logs: the proxy or NAT changed.
* `session lookup refused by PMS` / `PMS unavailable; using the last known session answer`: PMS rate limits
  `/auth/*` to 200 requests per 15 minutes per address and every gateway lookup comes from this server. The
  gateway caches (`IDENTITY_CACHE_SECONDS`) and reuses the last good answer (`IDENTITY_STALE_SECONDS`), but a
  steady stream of these means the limit is too tight for the team. People see "try again" (503), never a
  false "sign in".
* `PMS_ORIGIN did not answer /auth/me with JSON`: `PMS_ORIGIN` points at the wrong thing (nginx, the web app).
* Rising `unpriced` requests on the usage page: a new model needs a price.
* Many `upstream_429` outcomes: a plan's rate limit is the bottleneck.
* `provider key could not be opened`: wrong `GATEWAY_MASTER_KEY` for this database.

## 6. Not verified yet

This was developed against mock providers and a fake PMS that mirrors the backend's `/auth/me`. It has **not**
been run against the real Anthropic, OpenAI or Google APIs, against the deployed backend, or against real
Claude Code or Codex sessions. Before rolling out: with one real key, run a Claude Code session and a Codex
session through it and confirm streaming, tool use, prompt caching (`cache_read` shows up in Usage) and
`count_tokens` behave. The protocol assumptions that matter most: Claude Code sends `Authorization: Bearer`
or `x-api-key` plus `anthropic-version` / `anthropic-beta`; Codex uses `wire_api = "responses"`.
