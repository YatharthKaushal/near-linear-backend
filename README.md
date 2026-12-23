# near-linear backend

Node.js + Express + MongoDB backend implementing `frontend/BACKEND_API.md`'s sync contract.
Build order and rationale: `../docs/IMPLEMENTATION_PLAN.md`. Do not add routes/logic here without
checking which Phase they belong to — each phase's "Out of scope" section exists to stop scope
creep into later phases.

## Prerequisites

- Node.js >= 20
- A MongoDB deployment running as a **replica set** (even a single node). This is not optional —
  Change Streams (Phase 6 onward) require it, and `config/db.ts` refuses to boot against a
  standalone `mongod`.

## Local database

**Option A — Docker (recommended):**

```bash
docker compose -f docker/docker-compose.yml up -d
```

This starts `mongo:7` with `--replSet rs0` and a one-shot `mongo-init` service that runs
`rs.initiate()` once the server is healthy. Connection string:
`mongodb://127.0.0.1:27017/near_linear?replicaSet=rs0` (already the default in `.env.example`).

**Option B — local `mongod` without Docker:**

```bash
mongod --replSet rs0 --dbpath <your-data-dir>
# in a second terminal, once it's up:
mongosh --eval "rs.initiate()"
```

**Option C — MongoDB Atlas:** any Atlas cluster (including the free M0 tier) is already deployed
as a replica set — just use its connection string as `MONGODB_URI`. No local setup needed.

## Running the server

```bash
cp .env.example .env      # then fill in real values before Phase 3+
npm install
npm run dev                # tsx watch, restarts on file change
```

`GET /health` should return `{ "ok": true, "data": { "status": "ok", ... } }` once the database
connects. If `MONGODB_URI` points at a non-replica-set MongoDB, startup fails fast with a clear
error instead of booting into a broken state.

## Deployment

**Replica set requirement.** Every target environment must satisfy the same constraint as local
dev — Change Streams (Phase 6+) refuse to work against a standalone `mongod`:

- **MongoDB Atlas** (any tier, including the free M0): already a replica set by default. Just point
  `MONGODB_URI` at it. No extra setup.
- **Self-hosted** (a VM, a container platform, bare metal): start `mongod` with `--replSet <name>`
  and run `rs.initiate()` once — see `docker/docker-compose.yml` in this folder for the exact
  pattern (a `mongo-init` one-shot service that runs `rs.initiate()` idempotently once the server is
  healthy). Reuse that compose file directly, or copy its `command`/`mongo-init` shape into whatever
  orchestrator you're using.

Copy `.env.example` to `.env` (or set the equivalent environment variables through your platform)
and fill in real values — `JWT_ACCESS_SECRET` in particular must be a real random secret in
production, not the placeholder. `config/db.ts` fails fast at startup with a clear error if
`MONGODB_URI` doesn't point at a replica set, rather than booting into a broken state.

**Rollback plan.** This backend replaces the frontend's `LocalTransport` (an in-browser IndexedDB
mock that was previously the default). If something goes wrong after pointing the frontend at this
backend, rollback is a single frontend env var, no backend changes needed:

1. In the frontend's `.env.local`, set `NEXT_PUBLIC_SYNC_TRANSPORT=local` (back to the mock) and
   restart/redeploy the frontend. The app immediately goes back to being a complete, self-contained,
   offline-capable client with its own local fixtures — this is why the transport was built as one
   seam (`frontend/BACKEND_API.md` §1.2) instead of being wired in ad hoc.
2. Any data written to this backend during the rollout stays in MongoDB untouched; it is not deleted
   by rolling the frontend back, so re-pointing at `http` later resumes from where it left off.
3. Keep `NEXT_PUBLIC_SYNC_TRANSPORT` easy to flip during the initial rollout window specifically
   (e.g. a feature flag or per-environment env var, not hand-edited on every deploy) so this rollback
   is always a config change, never a code change or a redeploy of this backend.

## Tests

```bash
npm test
```

DB-touching tests (most of them — Mongoose has no in-memory mode this project uses) run against
whatever `.env` points `MONGODB_URI` at. There's no separate test database convention yet; tests
that write real documents use a throwaway, uniquely-prefixed `workspaceId` and clean up in
`afterAll` so they don't collide with or leave junk in seeded dev data.

## AI gateway (`services/ai-gateway`)

A separate package in this repository, **not part of this server's build or tests**: a standalone Node process
that holds the company's AI provider API keys, hands each person a personal key for Claude Code / Codex / the
in-app agent, routes and fails over between providers, enforces budgets and kill switches, and meters spend.
It has its own `package.json` (`cd services/ai-gateway && npm ci && npm test`) and runs beside this server as
exactly one instance, because it keeps a SQLite file and in-memory limits where this server is built to run
several instances.

It touches this backend in two places only:

* it asks `GET /auth/me` who a session is, and reads the workspace-wide attributes `ai:admin`, `ai:use` and
  `ai:audit:read`. These are defined in `src/core/authz/catalogue.ts` (the admin role holds them), so **deploy
  this server before the gateway**, or nobody is a gateway admin until it is;
* it shares this server's fixed IP, which is what providers see.

`/auth/*` is rate limited per address (200 / 15 min) and every gateway lookup comes from one address; the
gateway caches and de-duplicates them. See `services/ai-gateway/README.md` and `docs/RUNBOOK.md`.

## Module pattern (from Phase 2 onward)

Every business module under `src/modules/<name>/` follows the same five-file shape, each layer
only ever calling the one below it — a controller never imports a model directly, for example.
This was proven end to end in Phase 2 with a throwaway `_example` module (routes → controller →
service → model → validators, mounted, hit with supertest against a real database, then deleted
once it passed — see `docs/IMPLEMENTATION_PLAN.md` Phase 2 if you want the history). What's left is
this skeleton to copy from:

```ts
// model.ts — Mongoose schema/model. For one of the 18 sync-wire models, use
// core/sync-engine/schemaHelpers.ts:wireSchema (see src/modules/teams/model.ts for a real example)
// instead of a bare `new Schema(...)` — it wires up workspace scoping consistently.
import { model, Schema } from "mongoose";
const thingSchema = new Schema({ /* ... */ });
export const ThingModel = model("Thing", thingSchema, "things");

// validators.ts — zod schemas for this module's request payloads
import { z } from "zod";
export const createThingSchema = z.object({ name: z.string().min(1) });
export type CreateThingInput = z.infer<typeof createThingSchema>;

// service.ts — business logic; the ONLY layer that imports model.ts
import { ThingModel } from "./model";
import type { CreateThingInput } from "./validators";
export async function createThing(input: CreateThingInput) {
  const doc = await ThingModel.create(input);
  return { id: doc._id.toString(), name: doc.name };
}

// controller.ts — parses req via validators, calls service, shapes res; never touches the model
import type { NextFunction, Request, Response } from "express";
import { ok } from "../../core/response";
import { createThingSchema } from "./validators";
import { createThing } from "./service";
export async function postThing(req: Request, res: Response, next: NextFunction) {
  try {
    ok(res, await createThing(createThingSchema.parse(req.body)), 201);
  } catch (err) {
    next(err); // ZodError and everything else lands in the central error handler
  }
}

// routes.ts — Express Router, thin, wires paths to controller functions only
import { Router } from "express";
import { postThing } from "./controller";
export const thingRouter = Router();
thingRouter.post("/", postThing);

// index.ts — re-exports what another module or app.ts needs; nothing reaches into
// another module's model.ts/service.ts directly, only through here
export { thingRouter } from "./routes";
```

Mount a module's router in `app.ts` (see the comment there marking where). Cross-module reuse goes
through a module's `index.ts` exports, never by reaching into another module's internals.

## The sync engine (Phase 6+)

`src/core/sync-engine/` is the generic, contract-compliant implementation of the bootstrap /
mutation / SSE-events protocol. Entity modules (issues, projects, teams, ...) **do not** write
their own CRUD routes — they register a Mongoose model + zod validator + optional hooks into
`core/sync-engine/registry.ts`. See `docs/IMPLEMENTATION_PLAN.md` Phase 6 for why.
