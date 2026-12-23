import assert from "./assert.ts";
import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.ts";
import { Identity, IdentityUnavailableError } from "../src/identity.ts";
import { createLogger } from "../src/log.ts";

/** What the real PMS backend answers for GET /auth/me (auth/controller.ts loadAuthPayload). */
function meBody(over: { permissions?: string[]; workspacePermissions?: string[] | undefined; role?: string; membershipStatus?: string; workspace?: string } = {}) {
  const data: Record<string, unknown> = {
    user: { id: "u-1", email: "a@example.test", name: "a", displayName: "A", role: over.role ?? "member" },
    workspace: { id: over.workspace ?? "ws-1", slug: "acme" },
    permissions: over.permissions ?? [],
    projectPermissions: {},
    membershipStatus: over.membershipStatus ?? "active",
  };
  if ("workspacePermissions" in over) data.workspacePermissions = over.workspacePermissions;
  else data.workspacePermissions = [];
  return { ok: true, data };
}

function setup(env: Record<string, string> = {}) {
  const cfg = loadConfig({
    GATEWAY_MASTER_KEY: randomBytes(32).toString("base64"),
    DATABASE_PATH: ":memory:",
    PMS_ORIGIN: "http://pms.internal",
    ALLOWED_WORKSPACES: "ws-1",
    ...env,
  });
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  let next: () => Response = () => new Response(JSON.stringify(meBody()), { status: 200 });
  let clock = 1_000_000;
  const identity = new Identity(
    cfg,
    createLogger("error", () => {}),
    async (url, init) => {
      calls.push({ url, headers: init.headers });
      return next();
    },
    () => clock,
  );
  return {
    identity,
    calls,
    answer(make: () => Response) {
      next = make;
    },
    advance(ms: number) {
      clock += ms;
    },
  };
}

const req = (headers: Record<string, string>) => ({ headers }) as unknown as IncomingMessage;
const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status });

describe("identity: what makes someone an admin", () => {
  it("trusts only workspace-wide attributes, not a grant on one team or project", async () => {
    const t = setup();
    // Held in some scope (so it is in `permissions`) but not workspace-wide.
    t.answer(json(meBody({ permissions: ["ai:admin", "ai:audit:read"], workspacePermissions: [] })));
    const p = await t.identity.fromRequest(req({ cookie: "access_token=a" }));
    assert.ok(p !== null, "signed in");
    assert.equal(p.isAdmin, false);
    assert.equal(p.canAudit, false);
    assert.deepEqual(p.permissions, []);
  });

  it("makes a workspace-wide ai:admin an admin, with use and audit rights", async () => {
    const t = setup();
    t.answer(json(meBody({ workspacePermissions: ["ai:admin"] })));
    const p = await t.identity.fromRequest(req({ cookie: "access_token=a" }));
    assert.ok(p !== null, "signed in");
    assert.equal(p.isAdmin, true);
    assert.equal(p.canAudit, true);
    assert.equal(p.canUse, true);
  });

  it("does not treat the display-only PMS role as admin unless ADMIN_ROLES says so", async () => {
    const off = setup();
    off.answer(json(meBody({ role: "admin" })));
    assert.equal((await off.identity.fromRequest(req({ cookie: "access_token=a" })))?.isAdmin, false);
    const on = setup({ ADMIN_ROLES: "admin" });
    on.answer(json(meBody({ role: "admin" })));
    assert.equal((await on.identity.fromRequest(req({ cookie: "access_token=a" })))?.isAdmin, true);
  });

  it("fails closed when PMS does not report workspacePermissions", async () => {
    const t = setup();
    const body = meBody({ permissions: ["ai:admin"] });
    delete (body.data as Record<string, unknown>).workspacePermissions;
    t.answer(json(body));
    const p = await t.identity.fromRequest(req({ cookie: "access_token=a" }));
    assert.ok(p !== null, "signed in");
    assert.equal(p.isAdmin, false);
  });

  it("requires ai:use only when REQUIRE_AI_USE_ATTRIBUTE is on", async () => {
    const strict = setup({ REQUIRE_AI_USE_ATTRIBUTE: "true" });
    strict.answer(json(meBody({ workspacePermissions: [] })));
    assert.equal((await strict.identity.fromRequest(req({ cookie: "access_token=a" })))?.canUse, false);
    strict.advance(60_000);
    strict.answer(json(meBody({ workspacePermissions: ["ai:use"] })));
    assert.equal((await strict.identity.fromRequest(req({ cookie: "access_token=a" })))?.canUse, true);
  });
});

describe("identity: what is sent to PMS", () => {
  it("forwards only the session cookie, to /auth/me", async () => {
    const t = setup();
    await t.identity.fromRequest(req({ cookie: "access_token=a; sid=1", authorization: "Bearer should-not-travel" }));
    assert.equal(t.calls.length, 1);
    assert.equal(t.calls[0]?.url, "http://pms.internal/auth/me");
    assert.equal(t.calls[0]?.headers.cookie, "access_token=a; sid=1");
    assert.equal(t.calls[0]?.headers.authorization, undefined);
  });

  it("does not call PMS at all for a request with no cookie", async () => {
    const t = setup();
    assert.equal(await t.identity.fromRequest(req({ authorization: "Bearer x" })), null);
    assert.equal(t.calls.length, 0);
  });

  it("shares one PMS call between simultaneous requests for the same session", async () => {
    const t = setup();
    const results = await Promise.all(Array.from({ length: 8 }, () => t.identity.fromRequest(req({ cookie: "access_token=a" }))));
    assert.equal(t.calls.length, 1);
    assert.ok(results.every((r) => r?.userId === "u-1"), "everyone got the same answer");
  });

  it("caches a good answer for the configured time, then asks again", async () => {
    const t = setup({ IDENTITY_CACHE_SECONDS: "15" });
    await t.identity.fromRequest(req({ cookie: "access_token=a" }));
    t.advance(14_000);
    await t.identity.fromRequest(req({ cookie: "access_token=a" }));
    assert.equal(t.calls.length, 1);
    t.advance(2_000);
    await t.identity.fromRequest(req({ cookie: "access_token=a" }));
    assert.equal(t.calls.length, 2);
  });
});

describe("identity: signed out versus PMS unavailable", () => {
  it("answers null (signed out) for 401, 403 and a deleted account, never an error", async () => {
    for (const status of [401, 403, 404]) {
      const t = setup();
      t.answer(json({ ok: false, error: { code: "x", message: "x" } }, status));
      assert.equal(await t.identity.fromRequest(req({ cookie: "access_token=a" })), null, `status ${status}`);
    }
  });

  it("answers null for a member who is not active, and for another workspace", async () => {
    const pending = setup();
    pending.answer(json(meBody({ membershipStatus: "pending" })));
    assert.equal(await pending.identity.fromRequest(req({ cookie: "access_token=a" })), null);
    const other = setup();
    other.answer(json(meBody({ workspace: "ws-other" })));
    assert.equal(await other.identity.fromRequest(req({ cookie: "access_token=a" })), null);
  });

  it("raises 'unavailable', not 'signed out', when PMS rate limits, errors or cannot be reached", async () => {
    for (const make of [
      () => new Response("slow down", { status: 429 }),
      () => new Response("oops", { status: 502 }),
      () => new Response("<html>nginx</html>", { status: 200 }),
      () => new Response(JSON.stringify({ unexpected: true }), { status: 200 }),
    ]) {
      const t = setup();
      t.answer(make);
      await assert.rejects(() => t.identity.fromRequest(req({ cookie: "access_token=a" })), IdentityUnavailableError);
    }
    const broken = new Identity(
      loadConfig({ GATEWAY_MASTER_KEY: randomBytes(32).toString("base64"), DATABASE_PATH: ":memory:", PMS_ORIGIN: "http://pms.internal", ALLOWED_WORKSPACES: "ws-1" }),
      createLogger("error", () => {}),
      async () => {
        throw new Error("connect ECONNREFUSED");
      },
    );
    await assert.rejects(() => broken.fromRequest(req({ cookie: "access_token=a" })), IdentityUnavailableError);
  });

  it("leaves PMS alone for a few seconds after it failed, so a 429 is not made worse", async () => {
    const t = setup();
    t.answer(() => new Response("slow down", { status: 429 }));
    await assert.rejects(() => t.identity.fromRequest(req({ cookie: "access_token=a" })), IdentityUnavailableError);
    await assert.rejects(() => t.identity.fromRequest(req({ cookie: "access_token=a" })), IdentityUnavailableError);
    assert.equal(t.calls.length, 1, "no second call inside the back-off");
    t.advance(6_000);
    t.answer(json(meBody()));
    assert.ok((await t.identity.fromRequest(req({ cookie: "access_token=a" }))) !== null, "recovers once PMS answers again");
    assert.equal(t.calls.length, 2);
  });

  it("keeps a known session working for the stale window while PMS is failing, then stops", async () => {
    const t = setup({ IDENTITY_CACHE_SECONDS: "15", IDENTITY_STALE_SECONDS: "300" });
    const first = await t.identity.fromRequest(req({ cookie: "access_token=a" }));
    assert.equal(first?.userId, "u-1");
    t.answer(() => new Response("slow down", { status: 429 }));
    t.advance(20_000);
    const during = await t.identity.fromRequest(req({ cookie: "access_token=a" }));
    assert.equal(during?.userId, "u-1", "still recognised while PMS is rate limiting");
    t.advance(400_000);
    await assert.rejects(() => t.identity.fromRequest(req({ cookie: "access_token=a" })), IdentityUnavailableError);
  });

  it("does not let a failing PMS resurrect a session PMS has already refused", async () => {
    const t = setup({ IDENTITY_CACHE_SECONDS: "15" });
    await t.identity.fromRequest(req({ cookie: "access_token=a" }));
    t.advance(20_000);
    t.answer(json({ ok: false, error: { code: "session_revoked", message: "gone" } }, 401));
    assert.equal(await t.identity.fromRequest(req({ cookie: "access_token=a" })), null);
    t.advance(6_000);
    t.answer(() => new Response("slow down", { status: 429 }));
    await assert.rejects(() => t.identity.fromRequest(req({ cookie: "access_token=a" })), IdentityUnavailableError);
  });
});
