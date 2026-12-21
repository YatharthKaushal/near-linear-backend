import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { access, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The uploads folder is read once when the config loads, so point it at a throwaway folder first.
const uploadsDir = vi.hoisted(() => {
  const fs = require("node:fs") as typeof import("node:fs");
  const dir = fs.mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "nl-uploads-"));
  process.env.UPLOADS_DIR = dir;
  process.env.UPLOADS_MAX_FILE_MB = "1";
  return dir;
});

import { createApp } from "../src/app";
import { connectDb, disconnectDb } from "../src/config/db";
import {
  AttributeAssignmentModel,
  RoleAssignmentModel,
  RoleModel,
  assignSystemRole,
  ensureSystemRolesForWorkspace,
} from "../src/core/authz";
import { SyncActionModel, WorkspaceCounterModel } from "../src/core/sync-engine/models";
import { REGISTRY } from "../src/core/sync-engine/registry";
import { createSession } from "../src/modules/auth/service";
import { ProjectFileModel } from "../src/modules/project-files";
import { UploadModel } from "../src/modules/uploads";
import { UserModel } from "../src/modules/users";
import { WorkspaceMembershipModel, WorkspaceModel, WorkspaceSettingsModel } from "../src/modules/workspaces";

/** Project files and pasted attachments: bytes on disk, access that follows the project, bytes removed with the row. */

const now = () => new Date().toISOString();
const exists = (rel: string) => access(path.join(uploadsDir, rel)).then(() => true, () => false);

describe("project files and uploads", { timeout: 120_000 }, () => {
  const app = createApp();
  const WORKSPACE_ID = `ws-files-${randomUUID().slice(0, 8)}`;
  const projectId = `p-files-${randomUUID().slice(0, 8)}`;
  const otherProjectId = `p-files2-${randomUUID().slice(0, 8)}`;
  const users = {} as Record<"admin" | "member" | "viewer" | "outsider", { id: string; cookie: string }>;

  const mutate = (cookie: string, ...transactions: unknown[]) =>
    request(app).post("/api/sync/mutation").set("Cookie", cookie).send({ clientId: "vitest-files", transactions });
  const tx = (kind: string, modelName: string, modelId: string, payload?: Record<string, unknown>) => ({
    id: randomUUID(), kind, modelName, modelId, payload, batchIndex: 0, createdAt: now(), status: "executing",
  });
  const upload = (cookie: string, project: string, name: string, body: Buffer, query = "") =>
    request(app)
      .post(`/projects/${project}/files${query}`)
      .set("Cookie", cookie)
      .set("X-File-Name", encodeURIComponent(name))
      .set("X-File-Type", "text/plain")
      .set("Content-Type", "application/octet-stream")
      .send(body);

  async function makeUser(name: string, role: "admin" | "member" | "guest") {
    const id = randomUUID();
    await UserModel.create({ id, workspaceId: WORKSPACE_ID, email: `${id}@example.test`, name, displayName: name, initials: name.slice(0, 2).toUpperCase(), avatarColor: "#000000" });
    await assignSystemRole(id, WORKSPACE_ID, role);
    const issued = await createSession(id, WORKSPACE_ID, { userAgent: "vitest" });
    return { id, cookie: `access_token=${issued.accessToken}` };
  }
  const roleId = async (name: string) => String((await RoleModel.findOne({ workspaceId: WORKSPACE_ID, name, kind: "project" }).lean())!._id);

  beforeAll(async () => {
    await connectDb();
    await WorkspaceModel.create({ id: WORKSPACE_ID, workspaceId: WORKSPACE_ID, slug: WORKSPACE_ID, name: "Files test workspace", createdAt: now() });
    await WorkspaceSettingsModel.create({ workspaceId: WORKSPACE_ID, projectAccessEnforced: true });
    await ensureSystemRolesForWorkspace(WORKSPACE_ID);
    [users.admin, users.member, users.viewer, users.outsider] = await Promise.all([
      makeUser("Files Admin", "admin"), makeUser("Files Member", "member"), makeUser("Files Viewer", "guest"), makeUser("Files Outsider", "member"),
    ]);
    const stamp = now();
    const project = (id: string) => tx("create", "Project", id, { id, name: id, icon: "lucide:rocket", color: "#000000", statusCategory: "started", health: "noUpdate", priority: 0, memberIds: [], teamIds: [], sortOrder: 1, createdAt: stamp, updatedAt: stamp });
    const res = await mutate(users.admin.cookie, project(projectId), project(otherProjectId));
    expect(res.body.ok, JSON.stringify(res.body)).toBe(true);
    for (const [who, role] of [["member", "Project member"], ["viewer", "Project viewer"]] as const) {
      const put = await request(app).put(`/access/projects/${projectId}/people/${users[who].id}`).set("Cookie", users.admin.cookie).send({ roleId: await roleId(role) });
      expect(put.status, JSON.stringify(put.body)).toBe(200);
    }
  }, 120_000);

  afterAll(async () => {
    for (const entry of Object.values(REGISTRY)) await entry.model.deleteMany({ workspaceId: WORKSPACE_ID });
    await Promise.all([
      UploadModel.deleteMany({ workspaceId: WORKSPACE_ID }),
      SyncActionModel.deleteMany({ workspaceId: WORKSPACE_ID }),
      WorkspaceCounterModel.deleteOne({ _id: WORKSPACE_ID }),
      RoleAssignmentModel.deleteMany({ workspaceId: WORKSPACE_ID }),
      AttributeAssignmentModel.deleteMany({ workspaceId: WORKSPACE_ID }),
      RoleModel.deleteMany({ workspaceId: WORKSPACE_ID }),
      WorkspaceSettingsModel.deleteMany({ workspaceId: WORKSPACE_ID }),
      WorkspaceMembershipModel.deleteMany({ workspaceId: WORKSPACE_ID }),
      UserModel.deleteMany({ workspaceId: WORKSPACE_ID }),
      WorkspaceModel.deleteMany({ id: WORKSPACE_ID }),
    ]);
    await disconnectDb();
    rmSync(uploadsDir, { recursive: true, force: true });
  }, 120_000);

  it("stores an upload on disk, records it, and serves it back to the project's people", async () => {
    const res = await upload(users.member.cookie, projectId, "ERD v2.sql", Buffer.from("create table a();"), "?category=erd");
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const file = res.body.data;
    expect(file).toMatchObject({ name: "ERD v2.sql", category: "erd", sizeBytes: 17, creatorId: users.member.id, projectId });
    expect(await exists(file.storagePath)).toBe(true);
    expect(await readFile(path.join(uploadsDir, file.storagePath), "utf8")).toBe("create table a();");

    const viewer = await request(app).get(`/projects/${projectId}/files/${file.id}/content`).set("Cookie", users.viewer.cookie);
    expect(viewer.status).toBe(200);
    expect(viewer.text).toBe("create table a();");
    const asDownload = await request(app).get(`/projects/${projectId}/files/${file.id}/content?download=1`).set("Cookie", users.member.cookie);
    expect(asDownload.headers["content-disposition"]).toMatch(/^attachment/);
  });

  it("keeps files from people outside the project, and from guests who cannot write", async () => {
    expect((await upload(users.outsider.cookie, projectId, "x.txt", Buffer.from("x"))).status).toBe(404);
    expect((await upload(users.viewer.cookie, projectId, "x.txt", Buffer.from("x"))).status).toBe(403);
    const ok = await upload(users.member.cookie, projectId, "secret.txt", Buffer.from("secret"));
    const read = await request(app).get(`/projects/${projectId}/files/${ok.body.data.id}/content`).set("Cookie", users.outsider.cookie);
    expect(read.status).toBe(404);
  });

  it("refuses a file over the size limit and leaves nothing behind", async () => {
    const before = await ProjectFileModel.countDocuments({ workspaceId: WORKSPACE_ID });
    const res = await upload(users.member.cookie, projectId, "big.bin", Buffer.alloc(1024 * 1024 + 512));
    expect(res.status).toBe(413);
    expect(await ProjectFileModel.countDocuments({ workspaceId: WORKSPACE_ID })).toBe(before);
  });

  it("cannot be created or re-pointed through the sync engine, but can be renamed and deleted (bytes too)", async () => {
    const up = (await upload(users.member.cookie, projectId, "notes.txt", Buffer.from("notes"))).body.data;
    const stamp = now();

    const forged = randomUUID();
    const created = await mutate(users.member.cookie, tx("create", "ProjectFile", forged, { ...up, id: forged, slug: `forged-${forged.slice(0, 6)}`, createdAt: stamp, updatedAt: stamp }));
    expect(created.body.ok).toBe(false);

    const patched = await mutate(users.member.cookie, tx("update", "ProjectFile", up.id, { name: "renamed.txt", storagePath: "other/place.txt", projectId: otherProjectId }));
    expect(patched.body.ok, JSON.stringify(patched.body)).toBe(true);
    const row = await ProjectFileModel.findOne({ workspaceId: WORKSPACE_ID, id: up.id }).lean();
    expect(row?.name).toBe("renamed.txt");
    expect(row?.storagePath).toBe(up.storagePath);
    expect(row?.projectId).toBe(projectId);

    const deleted = await mutate(users.member.cookie, tx("delete", "ProjectFile", up.id));
    expect(deleted.body.ok, JSON.stringify(deleted.body)).toBe(true);
    expect(await exists(up.storagePath)).toBe(false);
  });

  it("removes a project's files from disk when the project is deleted", async () => {
    const up = (await upload(users.admin.cookie, otherProjectId, "gone.txt", Buffer.from("gone"))).body.data;
    expect(await exists(up.storagePath)).toBe(true);
    expect((await mutate(users.admin.cookie, tx("delete", "Project", otherProjectId))).body.ok).toBe(true);
    expect(await exists(up.storagePath)).toBe(false);
    expect(await ProjectFileModel.countDocuments({ workspaceId: WORKSPACE_ID, projectId: otherProjectId })).toBe(0);
  });

  it("stores a pasted attachment that any member of the workspace can fetch by id", async () => {
    const res = await request(app)
      .post("/uploads")
      .set("Cookie", users.member.cookie)
      .set("X-File-Name", encodeURIComponent("shot.png"))
      .set("X-File-Type", "image/png")
      .set("Content-Type", "application/octet-stream")
      .send(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const attachment = res.body.data;
    expect(attachment).toMatchObject({ name: "shot.png", size: 4, type: "image/png" });
    expect(attachment.url).toBe(`/api/uploads/${attachment.id}`);

    const read = await request(app).get(`/uploads/${attachment.id}`).set("Cookie", users.outsider.cookie);
    expect(read.status).toBe(200);
    expect(read.headers["content-type"]).toBe("image/png");
    expect((await request(app).get(`/uploads/${attachment.id}/meta`).set("Cookie", users.viewer.cookie)).body.data.name).toBe("shot.png");
    expect((await request(app).get(`/uploads/${attachment.id}`)).status).toBe(401);
  });
});
