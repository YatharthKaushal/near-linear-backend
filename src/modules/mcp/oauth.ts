import { capabilities } from "./capabilities";
import express, { Router, type Request, type Response, type RequestHandler } from "express";
import { createHash } from "node:crypto";
import { model, Schema, isObjectIdOrHexString } from "mongoose";
import { z } from "zod";
import { requireAuth } from "../auth/middleware";
import { Grant, digest, issuer, metadata, resource, secret, toolContext } from "./access";
import { ToolError } from "./resolvers";

const Client = model("McpClient", new Schema({
  clientId: { type: String, required: true, unique: true },
  redirects: [String],
  secretHash: String,
  method: String,
}));
const Pending = model("McpAuthorization", new Schema({
  requestHash: { type: String, unique: true, sparse: true },
  codeHash: { type: String, unique: true, sparse: true },
  clientId: { type: String, required: true },
  redirect: { type: String, required: true },
  challenge: { type: String, required: true },
  state: String, userId: String, workspaceId: String,
  expiresAt: { type: Date, expires: 0, required: true },
}));

const route = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
  (req, res, next) => { fn(req, res).catch(next); };
const fail = (res: Response, error = "invalid_request") => res.status(400).json({ error });
const expiry = (seconds: number) => new Date(Date.now() + seconds * 1000);
const base = issuer + "/auth/mcp";
export const discovery = Router();
discovery.get([metadata, "/.well-known/oauth-protected-resource"], (_, res) => {
  res.json({ resource, authorization_servers: [issuer], bearer_methods_supported: ["header"] });
});
discovery.get("/.well-known/oauth-authorization-server", (_, res) => {
  res.json({
    issuer, authorization_endpoint: base + "/authorize", token_endpoint: base + "/token",
    registration_endpoint: base + "/register", response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    scopes_supported: ["mcp", "offline_access"],
  });
});

export const mcpAuth = Router();
mcpAuth.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });

export function allowedRedirect(value: string) {
  if (value === "https://claude.ai/api/mcp/auth_callback" || value === "https://claude.com/api/mcp/auth_callback") return true;
  return /^http:\/\/(localhost|127\.0\.0\.1|\[::1\]):\d{1,5}\/[^?#]*$/.test(value) && URL.canParse(value);
}
mcpAuth.post("/register", route(async (req, res) => {
  const parsed = z.object({
    redirect_uris: z.array(z.string().max(512).refine(allowedRedirect)).min(1).max(10),
    token_endpoint_auth_method: z.enum(["none", "client_secret_post", "client_secret_basic"]).default("none"),
  }).safeParse(req.body);
  if (!parsed.success) return fail(res, "invalid_client_metadata");
  const { redirect_uris: redirects, token_endpoint_auth_method: method } = parsed.data;
  const clientId = secret("client");
  const password = method === "none" ? undefined : secret("secret");
  await Client.create({ clientId, redirects, method, secretHash: password && digest(password) });
  res.status(201).json({ ...parsed.data, client_id: clientId, client_secret: password,
    grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] });
}));

const authorization = z.object({
  client_id: z.string(), redirect_uri: z.string(), response_type: z.literal("code"),
  code_challenge_method: z.literal("S256"), code_challenge: z.string().regex(/^[\w-]{43}$/),
  state: z.string().max(2048).optional(), resource: z.literal(resource).optional(),
  scope: z.string().optional(),
});
mcpAuth.get("/authorize", route(async (req, res) => {
  const parsed = authorization.safeParse(req.query);
  if (!parsed.success) return fail(res);
  const query = parsed.data;
  if (query.scope && query.scope.split(" ").some(s => !["mcp", "offline_access"].includes(s))) return fail(res, "invalid_scope");
  if (!await Client.exists({ clientId: query.client_id, redirects: query.redirect_uri })) return fail(res);
  const request = secret("request");
  await Pending.create({ requestHash: digest(request), clientId: query.client_id, redirect: query.redirect_uri,
    challenge: query.code_challenge, state: query.state, expiresAt: expiry(600) });
  res.redirect(issuer + "/mcp-connect?request=" + request);
}));

const tokenRequest = z.object({
  client_id: z.string().optional(), client_secret: z.string().optional(),
  grant_type: z.enum(["authorization_code", "refresh_token"]),
  code: z.string().optional(), redirect_uri: z.string().optional(),
  code_verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/).optional(),
  refresh_token: z.string().optional(), resource: z.literal(resource).optional(),
});
mcpAuth.post("/token", express.urlencoded({ extended: false }), route(async (req, res) => {
  const parsed = tokenRequest.safeParse(req.body);
  if (!parsed.success) return fail(res);
  const body = parsed.data;
  const basic = req.get("authorization")?.match(/^Basic (\S+)$/i);
  const [clientId, password] = basic ? Buffer.from(basic[1], "base64").toString().split(":") : [body.client_id, body.client_secret];
  if (!clientId || (body.client_id && body.client_id !== clientId)) return fail(res, "invalid_client");
  const client = await Client.findOne({ clientId }).lean();
  if (!client || (client.method === "client_secret_basic") !== !!basic ||
      (client.secretHash && (!password || digest(password) !== client.secretHash))) return fail(res, "invalid_client");

  const access = secret("access"), refresh = secret("refresh");
  const tokens = { accessHash: digest(access), refreshHash: digest(refresh), accessExpiresAt: expiry(900), expiresAt: expiry(30 * 86400) };
  if (body.grant_type === "authorization_code") {
    if (!body.code || !body.code_verifier || !body.redirect_uri) return fail(res);
    const challenge = createHash("sha256").update(body.code_verifier).digest("base64url");
    const approved = await Pending.findOneAndDelete({ codeHash: digest(body.code), clientId,
      redirect: body.redirect_uri, challenge, expiresAt: { $gt: new Date() } });
    if (!approved) return fail(res, "invalid_grant");
    await Grant.create({ ...tokens, kind: "oauth", clientId, name: new URL(approved.redirect).host,
      userId: approved.userId, workspaceId: approved.workspaceId });
  } else {
    if (!body.refresh_token) return fail(res);
    const hash = digest(body.refresh_token);
    const rotated = await Grant.findOneAndUpdate({ kind: "oauth", clientId, refreshHash: hash, expiresAt: { $gt: new Date() } },
      { $set: { ...tokens, previousHash: hash } });
    if (!rotated) {
      await Grant.deleteOne({ clientId, previousHash: hash });
      return fail(res, "invalid_grant");
    }
  }
  res.json({ access_token: access, token_type: "Bearer", expires_in: 900, refresh_token: refresh });
}));

mcpAuth.use(requireAuth);
mcpAuth.use((req, res, next) => {
  if (req.method !== "GET" && req.get("origin") !== issuer) { res.sendStatus(403); return; }
  next();
});
mcpAuth.get("/grants", route(async (req, res) => {
  const data = await Grant.find({ userId: req.actor!.userId,
    $or: [{ kind: "key" }, { expiresAt: { $gt: new Date() } }] })
    .select("name kind createdAt lastUsedAt suffix expiresAt").sort({ createdAt: -1 }).lean();
  res.json({ data });
}));
mcpAuth.delete("/grants/:id", route(async (req, res) => {
  if (!isObjectIdOrHexString(req.params.id)) return res.sendStatus(404);
  const result = await Grant.deleteOne({ _id: req.params.id, userId: req.actor!.userId });
  res.sendStatus(result.deletedCount ? 204 : 404);
}));
mcpAuth.get("/consent", route(async (req, res) => {
  if (typeof req.query.request !== "string") return fail(res);
  const pending = await Pending.findOne({ requestHash: digest(req.query.request), expiresAt: { $gt: new Date() } });
  if (!pending) return fail(res);
  res.json({ host: new URL(pending.redirect).host, userId: req.actor!.userId });
}));
mcpAuth.use(routeMembership);
function routeMembership(req: Request, res: Response, next: express.NextFunction) {
  toolContext(req.actor!, undefined).then(() => next()).catch(error => {
    if (error instanceof ToolError) res.sendStatus(403);
    else next(error);
  });
}
mcpAuth.get("/capabilities", route(async (req, res) => {
  res.json({ data: await capabilities(req.actor!) });
}));

const keyName = z.string().trim().min(1).max(80);
const keyOptions = z.object({
  name: keyName,
  days: z.union([z.literal(30), z.literal(90), z.literal(365)]).optional(),
});
function newKey() {
  const key = secret("key");
  return { key, fields: { accessHash: digest(key), suffix: key.slice(-4) } };
}
mcpAuth.post("/keys", route(async (req, res) => {
  const input = keyOptions.safeParse(req.body);
  if (!input.success) return fail(res);
  const { userId, workspaceId } = req.actor!;
  const { name, days } = input.data;
  const { key, fields } = newKey();
  await Grant.create({ userId, workspaceId, kind: "key", name, ...fields,
    expiresAt: days ? expiry(days * 86400) : undefined });
  res.status(201).json({ key });
}));

mcpAuth.patch("/keys/:id", route(async (req, res) => {
  const name = keyName.safeParse(req.body?.name);
  if (!isObjectIdOrHexString(req.params.id) || !name.success) return fail(res);
  const result = await Grant.updateOne({ _id: req.params.id, userId: req.actor!.userId, kind: "key" },
    { $set: { name: name.data } });
  res.sendStatus(result.matchedCount ? 204 : 404);
}));

mcpAuth.post("/keys/:id/rotate", route(async (req, res) => {
  if (!isObjectIdOrHexString(req.params.id)) return fail(res);
  const { key, fields } = newKey();
  const result = await Grant.findOneAndUpdate({
    _id: req.params.id, userId: req.actor!.userId, kind: "key",
    $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
  }, { $set: { ...fields, createdAt: new Date() }, $unset: { lastUsedAt: 1 } });
  if (!result) { res.sendStatus(404); return; }
  res.json({ key });
}));

mcpAuth.post("/consent", route(async (req, res) => {
  const body = req.body;
  const { userId, workspaceId } = req.actor!;
  if (typeof body?.request !== "string" || body.userId !== userId || typeof body.allow !== "boolean") return fail(res);
  const filter = { requestHash: digest(body.request), expiresAt: { $gt: new Date() } };
  const code = secret("code");
  const pending = body.allow
    ? await Pending.findOneAndUpdate(filter, { $unset: { requestHash: 1 }, $set: { codeHash: digest(code), userId, workspaceId, expiresAt: expiry(90) } })
    : await Pending.findOneAndDelete(filter);
  if (!pending) return fail(res);
  const redirect = new URL(pending.redirect);
  if (pending.state !== undefined) redirect.searchParams.set("state", pending.state!);
  redirect.searchParams.set(body.allow ? "code" : "error", body.allow ? code : "access_denied");
  redirect.searchParams.set("iss", issuer);
  res.json({ redirect: redirect.href });
}));
