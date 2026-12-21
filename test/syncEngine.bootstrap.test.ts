import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { connectDb, disconnectDb } from "../src/config/db";
import { createSession } from "../src/modules/auth/service";

const WORKSPACE_ID = "ws-synquic";
const ADMIN_USER_ID = "u-yk";

function parseNdjson(body: string) {
  return body
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line));
}

describe("sync engine: GET /api/sync/bootstrap", () => {
  const app = createApp();
  let cookie: string;

  beforeAll(async () => {
    await connectDb();
    const issued = await createSession(ADMIN_USER_ID, WORKSPACE_ID, { userAgent: "vitest" });
    cookie = `access_token=${issued.accessToken}`;
  });

  afterAll(async () => {
    await disconnectDb();
  });

  it("streams NDJSON rows scoped to the workspace, ending with a valid trailer", async () => {
    const res = await request(app).get("/api/sync/bootstrap").set("Cookie", cookie);

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("application/x-ndjson");

    const lines = parseNdjson(res.text);
    expect(lines.length).toBeGreaterThan(1);

    const trailer = lines[lines.length - 1];
    expect(trailer).toMatchObject({ _trailer: true, schemaVersion: 9 });
    expect(typeof trailer.lastSyncId).toBe("number");

    const rows = lines.slice(0, -1);
    expect(rows.length).toBeGreaterThan(70); // the 80-row demo fixture set

    const workspaceRow = rows.find((r) => r.model === "Workspace");
    expect(workspaceRow.data).toMatchObject({ id: WORKSPACE_ID, slug: "synquic-labs" });
    // Server-internal fields must never leak onto the wire.
    expect(workspaceRow.data._id).toBeUndefined();
    expect(workspaceRow.data.workspaceId).toBeUndefined();

    const issueRow = rows.find((r) => r.model === "Issue" && r.data.identifier === "TRENDZO-37");
    expect(issueRow).toBeTruthy();
  });

  it("401s an unauthenticated bootstrap request", async () => {
    const res = await request(app).get("/api/sync/bootstrap");
    expect(res.status).toBe(401);
  });
});
