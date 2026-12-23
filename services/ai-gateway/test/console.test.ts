import assert from "./assert.ts";
import { after, before, describe, it } from "node:test";
import {
  BOOTSTRAP,
  ORIGIN,
  SECRET_ANTHROPIC_1,
  SECRET_ANTHROPIC_2,
  addCredential,
  anthropicCall,
  consoleCall,
  json,
  makeKey,
  setPrices,
  startHarness,
  waitForUsage,
  type Harness,
} from "./helpers.ts";

describe("console", () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
    setPrices(h);
  });
  after(async () => {
    await h.close();
  });

  it("requires a signed-in PMS session", async () => {
    const none = await fetch(`${h.base}/console/me`);
    assert.equal(none.status, 401);
    const bad = await consoleCall(h, "nobody", "GET", "/me");
    assert.equal(bad.status, 401);
    assert.equal(bad.json.error.code, "unauthenticated");
  });

  it("tells people who they are and what they may do", async () => {
    const admin = await consoleCall(h, "admin", "GET", "/me");
    assert.equal(admin.json.data.isAdmin, true);
    assert.equal(admin.json.data.workspace.id, "ws-1");
    const alice = await consoleCall(h, "alice", "GET", "/me");
    assert.equal(alice.json.data.isAdmin, false);
    assert.equal(alice.json.data.canUse, true);
  });

  it("refuses people whose PMS membership is not active", async () => {
    h.sessions.set("pending", { id: "u-pending", email: "p@example.test", role: "member", membershipStatus: "pending" });
    assert.equal((await consoleCall(h, "pending", "GET", "/me")).status, 401);
  });

  it("limits management to admins, and usage data to people who can audit", async () => {
    for (const [method, path] of [
      ["GET", "/credentials"],
      ["GET", "/status"],
      ["GET", "/policy"],
      ["PUT", "/policy"],
      ["GET", "/prices"],
      ["GET", "/budgets"],
      ["GET", "/killswitch"],
      ["PUT", "/killswitch"],
      ["GET", "/teams"],
      ["POST", "/egress-check"],
    ] as const) {
      const r = await consoleCall(h, "alice", method, path, method === "GET" ? undefined : {});
      assert.equal(r.status, 403, `${method} ${path}`);
    }
    assert.equal((await consoleCall(h, "alice", "GET", "/usage/summary")).status, 403);
    assert.equal((await consoleCall(h, "alice", "GET", "/audit")).status, 403);
    assert.equal((await consoleCall(h, "admin", "GET", "/usage/summary")).status, 200);
    // The audit attribute grants read access without admin.
    h.sessions.set("auditor", { id: "u-aud", email: "aud@example.test", role: "member", workspacePermissions: ["ai:audit:read"] });
    assert.equal((await consoleCall(h, "auditor", "GET", "/usage/summary")).status, 200);
    assert.equal((await consoleCall(h, "auditor", "GET", "/credentials")).status, 403);
  });

  it("treats the ai:admin attribute as admin even without an admin role", async () => {
    h.sessions.set("attr-admin", { id: "u-attr", email: "attr@example.test", role: "member", workspacePermissions: ["ai:admin"] });
    assert.equal((await consoleCall(h, "attr-admin", "GET", "/credentials")).status, 200);
  });

  it("answers 503, not 401, when PMS cannot confirm the session, so people are not told to sign in again", async () => {
    h.pmsCalls.force = { status: 429, body: "slow down" };
    try {
      const r = await consoleCall(h, "never-seen-before", "GET", "/me");
      assert.equal(r.status, 503);
      assert.equal(r.json.error.code, "identity_unavailable");
    } finally {
      h.pmsCalls.force = null;
    }
    // A genuinely signed-out caller still gets 401.
    assert.equal((await consoleCall(h, "no-such-session", "GET", "/me")).status, 401);
  });

  it("blocks cookie-authenticated writes from other origins (CSRF guard)", async () => {
    const wrongOrigin = await consoleCall(h, "admin", "PUT", "/killswitch", { global: true }, { origin: "https://evil.example" });
    assert.equal(wrongOrigin.status, 403);
    assert.equal(wrongOrigin.json.error.code, "bad_origin");
    const crossSite = await fetch(`${h.base}/console/killswitch`, {
      method: "PUT",
      headers: { cookie: "sid=admin", "content-type": "application/json", "sec-fetch-site": "cross-site" },
      body: JSON.stringify({ global: true }),
    });
    assert.equal(crossSite.status, 403);
    assert.equal(h.deps.settings.killSwitch().global, false, "nothing changed");
    // Reads are not origin-checked, and the web app's own origin is allowed.
    assert.equal((await consoleCall(h, "admin", "GET", "/status")).status, 200);
    assert.equal((await consoleCall(h, "admin", "PUT", "/killswitch", { global: false })).status, 200);
  });

  describe("provider keys", () => {
    it("accepts only API keys, never a subscription login", async () => {
      const cases: Array<[string, string, RegExp]> = [
        ["anthropic", "sk-ant-oat01-" + "A".repeat(60), /subscription login token/],
        ["anthropic", "sk-ant-ort01-" + "A".repeat(60), /subscription login token/],
        ["anthropic", "not-a-real-key-but-long-enough-xyz", /start with sk-ant-/],
        ["openai", '{"tokens":{"access_token":"abc"},"OPENAI_API_KEY":null}', /credentials file/],
        ["openai", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk", /session token/],
        ["openai", "short", /too short/],
        ["openai", "sk-has a space in it and is long enough", /no spaces/],
        ["google", "ya29.a0AfH6SMBxxxxxxxxxxxxxxxxxxxxxxxxxx", /start with AIza/],
      ];
      for (const [provider, secret, message] of cases) {
        const r = await consoleCall(h, "admin", "POST", "/credentials", { provider, label: "x", secret });
        assert.equal(r.status, 400, secret.slice(0, 20));
        assert.equal(r.json.error.code, "not_an_api_key");
        assert.match(r.json.error.message, message);
      }
      assert.equal(h.deps.store.listCredentials().length, 0, "nothing was stored");
    });

    it("stores keys encrypted and never returns them", async () => {
      const id = await addCredential(h, "anthropic", SECRET_ANTHROPIC_1, "primary");
      const row = h.deps.store.getCredential(id)!;
      assert.ok(!row.sealed.includes(SECRET_ANTHROPIC_1), "ciphertext, not the key");
      assert.equal(row.last4, SECRET_ANTHROPIC_1.slice(-4));
      const list = await consoleCall(h, "admin", "GET", "/credentials");
      assert.equal(list.status, 200);
      assert.ok(!list.text.includes(SECRET_ANTHROPIC_1));
      assert.ok(!list.text.includes("sealed"));
      assert.equal(list.json.data[0].last4, SECRET_ANTHROPIC_1.slice(-4));
      assert.equal(list.json.data[0].health, "ok");
      const audit = await consoleCall(h, "admin", "GET", "/audit");
      assert.ok(audit.json.data.some((e: any) => e.action === "credential.create" && e.target === id));
      assert.ok(!audit.text.includes(SECRET_ANTHROPIC_1), "the audit trail has no secret either");
    });

    it("rotates a key in place and the relay uses the new one", async () => {
      const [cred] = h.deps.store.listCredentials();
      const aliceKey = await makeKey(h, "alice");
      h.anthropic.handle((_req, res) => json(res, 200, { usage: { input_tokens: 1, output_tokens: 1 } }));
      h.anthropic.seen.length = 0;
      await (await anthropicCall(h, aliceKey, { model: "claude-sonnet-5-5" })).text();
      assert.equal(h.anthropic.seen[0]!.headers["x-api-key"], SECRET_ANTHROPIC_1);

      const rotated = await consoleCall(h, "admin", "PATCH", `/credentials/${cred!.id}`, { secret: SECRET_ANTHROPIC_2 });
      assert.equal(rotated.status, 200);
      assert.ok(!rotated.text.includes(SECRET_ANTHROPIC_2));
      h.deps.router.invalidate();
      await (await anthropicCall(h, aliceKey, { model: "claude-sonnet-5-5" })).text();
      assert.equal(h.anthropic.seen[1]!.headers["x-api-key"], SECRET_ANTHROPIC_2);
    });

    it("tests a key with a free model-list call and records the result", async () => {
      const [cred] = h.deps.store.listCredentials();
      h.anthropic.seen.length = 0;
      h.anthropic.handle((_req, res) => json(res, 200, { data: [] }));
      const good = await consoleCall(h, "admin", "POST", `/credentials/${cred!.id}/test`);
      assert.equal(good.json.data.ok, true);
      assert.equal(h.anthropic.seen[0]!.url, "/v1/models?limit=1");
      assert.equal(h.anthropic.seen[0]!.method, "GET");

      h.anthropic.handle((_req, res) => json(res, 401, { error: "invalid x-api-key" }));
      const bad = await consoleCall(h, "admin", "POST", `/credentials/${cred!.id}/test`);
      assert.equal(bad.json.data.ok, false);
      assert.equal(h.deps.store.getCredential(cred!.id)!.health, "auth_failed");
      const list = await consoleCall(h, "admin", "GET", "/credentials");
      assert.equal(list.json.data[0].health, "auth_failed");

      h.anthropic.handle((_req, res) => json(res, 200, { data: [] }));
      await consoleCall(h, "admin", "POST", `/credentials/${cred!.id}/test`);
      assert.equal(h.deps.store.getCredential(cred!.id)!.health, "ok", "a passing test puts the key back in rotation");
    });

    it("can disable and delete a key, and records who did it", async () => {
      const [cred] = h.deps.store.listCredentials();
      const off = await consoleCall(h, "admin", "PATCH", `/credentials/${cred!.id}`, { status: "disabled" });
      assert.equal(off.json.data.status, "disabled");
      h.deps.router.invalidate();
      assert.equal(h.deps.router.candidates("anthropic").length, 0);
      const del = await consoleCall(h, "admin", "DELETE", `/credentials/${cred!.id}`);
      assert.equal(del.status, 200);
      assert.equal(h.deps.store.listCredentials().length, 0);
      const audit = (await consoleCall(h, "admin", "GET", "/audit")).json.data as any[];
      const actions = audit.map((e) => e.action);
      for (const a of ["credential.create", "credential.rotate", "credential.test", "credential.update", "credential.delete"]) {
        assert.ok(actions.includes(a), `audit has ${a}`);
      }
      assert.ok(audit.filter((e) => e.action.startsWith("credential.")).every((e) => e.actorEmail === "admin@example.test"), "provider-key changes are attributed to the admin");
    });

    it("keeps secrets out of the logs", () => {
      const all = h.logs.join("\n");
      assert.ok(!all.includes(SECRET_ANTHROPIC_1));
      assert.ok(!all.includes(SECRET_ANTHROPIC_2));
    });
  });

  describe("personal gateway keys", () => {
    it("shows a new key exactly once and lists it without the secret", async () => {
      const created = await consoleCall(h, "alice", "POST", "/keys", { name: "work laptop", expiresInDays: 30 });
      assert.equal(created.status, 201);
      const key: string = created.json.data.key;
      assert.match(key, /^nhai_/);
      const list = await consoleCall(h, "alice", "GET", "/keys");
      assert.ok(!list.text.includes(key));
      assert.ok(!list.text.includes("hash"));
      const entry = list.json.data.find((k: any) => k.id === created.json.data.id);
      assert.equal(entry.name, "work laptop");
      assert.equal(entry.active, true);
      assert.equal(entry.prefix, key.slice(0, 9));
      assert.ok(entry.expiresAt > Date.now() + 29 * 86_400_000);
      // Only a hash is stored.
      const stored = h.deps.store.getKey(created.json.data.id)!;
      assert.notEqual(stored.hash, key);
      assert.ok(!JSON.stringify(stored).includes(key));
    });

    it("lets people see only their own keys, and admins see everyone's", async () => {
      await consoleCall(h, "bob", "POST", "/keys", { name: "bob key" });
      const mine = (await consoleCall(h, "alice", "GET", "/keys?all=1")).json.data as any[];
      assert.ok(mine.every((k) => k.userId === "u-alice"), "?all=1 is ignored for non-admins");
      const all = (await consoleCall(h, "admin", "GET", "/keys?all=1")).json.data as any[];
      assert.ok(all.some((k) => k.userId === "u-bob") && all.some((k) => k.userId === "u-alice"));
    });

    it("revokes a key so the relay refuses it at once; others cannot revoke it", async () => {
      await addCredential(h, "anthropic", SECRET_ANTHROPIC_1);
      h.anthropic.handle((_req, res) => json(res, 200, { usage: { input_tokens: 1, output_tokens: 1 } }));
      const created = await consoleCall(h, "alice", "POST", "/keys", { name: "temp" });
      const key = created.json.data.key as string;
      assert.equal((await anthropicCall(h, key, { model: "m" })).status, 200);
      assert.equal((await consoleCall(h, "bob", "DELETE", `/keys/${created.json.data.id}`)).status, 404);
      assert.equal((await anthropicCall(h, key, { model: "m" })).status, 200, "still valid after another user's failed attempt");
      assert.equal((await consoleCall(h, "alice", "DELETE", `/keys/${created.json.data.id}`)).status, 200);
      assert.equal((await anthropicCall(h, key, { model: "m" })).status, 401);
      // An admin can revoke anyone's key.
      const other = await consoleCall(h, "bob", "POST", "/keys", { name: "bob temp" });
      assert.equal((await consoleCall(h, "admin", "DELETE", `/keys/${other.json.data.id}`)).status, 200);
      assert.equal((await anthropicCall(h, other.json.data.key, { model: "m" })).status, 401);
    });

    it("refuses an expired key", async () => {
      const created = await consoleCall(h, "alice", "POST", "/keys", { name: "short lived" });
      h.deps.store.getKey(created.json.data.id);
      const stored = h.deps.store.getKey(created.json.data.id)!;
      // Expire it in the past directly in the store.
      (h.deps.store as any).db.prepare("UPDATE flow_keys SET expires_at = ? WHERE id = ?").run(Date.now() - 1000, stored.id);
      assert.equal((await anthropicCall(h, created.json.data.key, { model: "m" })).status, 401);
    });

    it("caps the number of active keys per person", async () => {
      h.sessions.set("carol", { id: "u-carol", email: "carol@example.test", role: "member" });
      for (let i = 0; i < 10; i++) assert.equal((await consoleCall(h, "carol", "POST", "/keys", { name: `k${i}` })).status, 201);
      const eleventh = await consoleCall(h, "carol", "POST", "/keys", { name: "one too many" });
      assert.equal(eleventh.status, 409);
      assert.equal(eleventh.json.error.code, "too_many_keys");
    });

    it("does not let the bootstrap token own keys", async () => {
      const r = await fetch(`${h.base}/console/keys`, {
        method: "POST",
        headers: { "x-gateway-admin-token": BOOTSTRAP, "content-type": "application/json" },
        body: JSON.stringify({ name: "x" }),
      });
      assert.equal(r.status, 400);
    });

    it("can require the ai:use attribute", async () => {
      const strict = await startHarness({ REQUIRE_AI_USE_ATTRIBUTE: "true" });
      try {
        assert.equal((await consoleCall(strict, "alice", "POST", "/keys", { name: "x" })).status, 403);
        strict.sessions.set("alice", { id: "u-alice", email: "alice@example.test", role: "member", workspacePermissions: ["ai:use"] });
        // Identity results are cached for 15s; a fresh cookie value avoids the cache.
        strict.sessions.set("alice2", { id: "u-alice", email: "alice@example.test", role: "member", workspacePermissions: ["ai:use"] });
        assert.equal((await consoleCall(strict, "alice2", "POST", "/keys", { name: "x" })).status, 201);
      } finally {
        await strict.close();
      }
    });
  });

  describe("settings", () => {
    it("validates and stores the routing policy", async () => {
      const policy = (await consoleCall(h, "admin", "GET", "/policy")).json.data;
      assert.ok(policy.agent.aliases["flow/balanced"], "seeded aliases exist");
      const noDefault = { ...policy, agent: { ...policy.agent, defaultAlias: "flow/missing" } };
      assert.equal((await consoleCall(h, "admin", "PUT", "/policy", noDefault)).status, 400);
      const emptyAlias = { ...policy, agent: { ...policy.agent, aliases: { ...policy.agent.aliases, "flow/empty": { targets: [] } } } };
      assert.equal((await consoleCall(h, "admin", "PUT", "/policy", emptyAlias)).status, 400);
      const good = { ...policy, deniedModels: ["claude-opus"] };
      assert.equal((await consoleCall(h, "admin", "PUT", "/policy", good)).status, 200);
      assert.deepEqual(h.deps.settings.policy().deniedModels, ["claude-opus"]);
      const aliases = (await consoleCall(h, "alice", "GET", "/aliases")).json.data;
      assert.ok(aliases.aliases.some((a: any) => a.name === "flow/balanced"));
    });

    it("stores prices, budgets, teams and the kill switch, with an audit trail", async () => {
      assert.equal((await consoleCall(h, "admin", "PUT", "/prices", { "claude-sonnet-5-5": { inputPerMTok: 3, outputPerMTok: 15 } })).status, 200);
      assert.equal((await consoleCall(h, "admin", "PUT", "/prices", { "bad": { inputPerMTok: -1, outputPerMTok: 1 } })).status, 400);

      const noLimit = await consoleCall(h, "admin", "PUT", "/budgets", { scope: "user", scopeId: "u-alice", period: "day" });
      assert.equal(noLimit.status, 400);
      const budget = await consoleCall(h, "admin", "PUT", "/budgets", { scope: "user", scopeId: "u-alice", period: "day", limitUsd: 5 });
      assert.equal(budget.status, 200);
      assert.equal(budget.json.data.softPct, 80);
      const again = await consoleCall(h, "admin", "PUT", "/budgets", { scope: "user", scopeId: "u-alice", period: "day", limitUsd: 7 });
      assert.equal(again.json.data.id, budget.json.data.id, "same scope and period updates in place");
      assert.equal((await consoleCall(h, "admin", "GET", "/budgets")).json.data.length, 1);
      const mine = (await consoleCall(h, "alice", "GET", "/usage/me")).json.data;
      assert.equal(mine.budgets[0].limitUsd, 7);
      assert.equal((await consoleCall(h, "admin", "DELETE", `/budgets/${budget.json.data.id}`)).status, 200);

      assert.equal((await consoleCall(h, "admin", "PUT", "/teams", { "u-alice": "design", "u-bob": "design" })).status, 200);
      assert.equal(h.deps.settings.teamOf("u-alice"), "design");
      assert.equal((await consoleCall(h, "alice", "GET", "/me")).json.data.teamId, "design");

      const ks = await consoleCall(h, "admin", "PUT", "/killswitch", { global: false, providers: { openai: true }, users: ["u-bob"], message: "Paused" });
      assert.equal(ks.status, 200);
      assert.equal((await consoleCall(h, "admin", "PUT", "/killswitch", { global: false })).status, 200);

      const actions = ((await consoleCall(h, "admin", "GET", "/audit")).json.data as any[]).map((e) => e.action);
      for (const a of ["prices.update", "budget.upsert", "budget.delete", "teams.update", "killswitch.update"]) assert.ok(actions.includes(a), a);
    });

    it("reports gateway status for the admin page", async () => {
      await addCredential(h, "openai", "sk-proj-STATUS-TEST-EEEEEEEEEEEEEEEEEEEEE");
      const status = (await consoleCall(h, "admin", "GET", "/status")).json.data;
      assert.equal(status.providers.openai.keys, 1);
      assert.equal(status.providers.openai.healthy, 1);
      assert.equal(status.providers.google.keys, 0);
      assert.equal(status.egress.proxyConfigured, false);
      assert.equal(status.publicBaseUrl, "https://ai.example.test");
      assert.ok(status.pricesConfigured >= 1);
    });

    it("summarises usage by user and lists recent requests for people who can audit", async () => {
      const key = await makeKey(h, "bob");
      h.deps.settings.setKillSwitch({ global: false, providers: {}, users: [] });
      h.deps.store.purgeUsageBefore(Date.now() + 1000);
      h.anthropic.handle((_req, res) => json(res, 200, { model: "claude-sonnet-5-5", usage: { input_tokens: 10, output_tokens: 10 } }));
      await addCredential(h, "anthropic", SECRET_ANTHROPIC_2);
      await (await anthropicCall(h, key, { model: "claude-sonnet-5-5" })).text();
      await waitForUsage(h);
      const summary = (await consoleCall(h, "admin", "GET", "/usage/summary?days=7&groupBy=user")).json.data;
      assert.equal(summary.totals.requests, 1);
      assert.equal(summary.groups[0].key, "u-bob");
      const byModel = (await consoleCall(h, "admin", "GET", "/usage/summary?groupBy=model")).json.data;
      assert.equal(byModel.groups[0].key, "claude-sonnet-5-5");
      const events = (await consoleCall(h, "admin", "GET", "/usage/events?limit=5")).json.data;
      assert.equal(events.length, 1);
      assert.ok(!JSON.stringify(events).includes(key));
      const mine = (await consoleCall(h, "bob", "GET", "/usage/me")).json.data;
      assert.equal(mine.month.requests, 1);
      assert.equal((await consoleCall(h, "alice", "GET", "/usage/me")).json.data.month.requests, 0);
    });

    it("serves the client setup values", async () => {
      assert.equal((await consoleCall(h, "alice", "GET", "/setup")).json.data.baseUrl, "https://ai.example.test");
    });
  });

  it("restricts the console to configured workspaces", async () => {
    const locked = await startHarness({ ALLOWED_WORKSPACES: "ws-1" });
    try {
      assert.equal((await consoleCall(locked, "alice", "GET", "/me")).status, 200);
      locked.sessions.set("stranger", { id: "u-x", email: "x@example.test", role: "admin", workspace: "ws-other" });
      assert.equal((await consoleCall(locked, "stranger", "GET", "/me")).status, 401);
    } finally {
      await locked.close();
    }
  });

  it("answers health checks without credentials", async () => {
    assert.equal((await fetch(`${h.base}/healthz`)).status, 200);
    const ready = await fetch(`${h.base}/readyz`);
    assert.equal(ready.status, 200);
    assert.equal(((await ready.json()) as any).ok, true);
  });

  it("lets the bootstrap token reach the admin API for first-time setup", async () => {
    const r = await fetch(`${h.base}/console/status`, { headers: { "x-gateway-admin-token": BOOTSTRAP } });
    assert.equal(r.status, 200);
    const wrong = await fetch(`${h.base}/console/status`, { headers: { "x-gateway-admin-token": "x".repeat(40) } });
    assert.equal(wrong.status, 401);
    assert.ok(ORIGIN);
  });
});
