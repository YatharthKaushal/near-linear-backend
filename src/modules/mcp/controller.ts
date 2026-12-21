import type { Request, Response } from "express";
import { authenticate, issuer, metadata, toolContext, availableWorkspaces, type Principal } from "./access";
import { logger } from "../../core/logger";
import { ToolError } from "./resolvers";
import { MCP_PROTOCOL_VERSION, MCP_SERVER_NAME, MCP_SERVER_VERSION, toolDoc } from "./catalogue";
import { zodShapeToJsonSchema } from "./jsonSchema";
import {
  invalidRequestReason,
  isNotification,
  jsonRpcError,
  jsonRpcResult,
  messageId,
  type JsonRpcMessage,
} from "./jsonrpc";
import { runTool, TOOLS } from "./tools";

const INSTRUCTIONS =
  "Tools for a product-development workspace: teams, projects, issues and comments. " +
  "Identifiers look like TRENDZO-37. Names resolve leniently — a team can be given by key or name, " +
  "a state by name or category, a member by name or email. Call list_teams first if you are unsure where work belongs.";

/** One JSON-RPC request/notification object -> a response object, or `undefined` for a notification. */
async function handleOne(bag: Record<string, unknown>, principal: Principal): Promise<JsonRpcMessage | undefined> {
  const id = messageId(bag);
  const method = bag.method as string;

  if (isNotification(bag)) return undefined; // stateless server — nothing to acknowledge internally

  if (method === "ping") {
    return jsonRpcResult(id, {});
  }

  if (method === "initialize") {
    return jsonRpcResult(id, {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
      instructions: INSTRUCTIONS,
    });
  }

  if (method === "tools/list") {
    return jsonRpcResult(id, {
      tools: [
        {
          name: "list_workspaces", title: "List workspaces",
          description: "List accessible workspace slugs and IDs for the workspace argument.",
          inputSchema: { type: "object", properties: {} },
          annotations: { readOnlyHint: true, openWorldHint: false },
        },
        ...TOOLS.map(tool => ({
          name: tool.name,
          title: tool.title,
          description: tool.description,
          // Lets clients skip approval prompts for reads and flag that nothing here deletes data.
          annotations: { readOnlyHint: !toolDoc(tool.name).writes, destructiveHint: false, openWorldHint: false },
          inputSchema: zodShapeToJsonSchema(
            Object.fromEntries(Object.entries(tool.inputSchema).filter(([key]) => key !== "author")), true,
          ),
        })),
      ],
    });
  }

  if (method === "tools/call") {
    const params = (bag.params ?? {}) as Record<string, unknown>;
    const name = typeof params.name === "string" ? params.name : undefined;
    if (name === undefined) {
      return jsonRpcResult(id, {
        content: [{ type: "text", text: "Invalid arguments for tools/call — name is required" }],
        isError: true,
      });
    }

    try {
      if (name === "list_workspaces") {
        const rows = await availableWorkspaces(principal);
        const text = rows.map(w => w.name + " (" + w.slug + ") " + w.id).join("\n") || "No active workspaces.";
        return jsonRpcResult(id, { content: [{ type: "text", text }], isError: false });
      }
      const args = params.arguments as Record<string, unknown> | undefined;
      const ctx = await toolContext(principal, args?.workspace);
      const { text, isError } = await runTool(name, args, ctx);
      if (principal === "service") {
        logger.info({ actor: ctx.actor.id, workspaceId: ctx.workspaceId,
          tool: TOOLS.some(t => t.name === name) ? name : "unknown", isError }, "MCP service operation");
      }
      return jsonRpcResult(id, { content: [{ type: "text", text }], isError });
    } catch (error) {
      if (!(error instanceof ToolError)) throw error;
      return jsonRpcResult(id, { content: [{ type: "text", text: error.message }], isError: true });
    }
  }

  return jsonRpcError(id, -32601, "Method not found");
}

/**
 * `POST /api/mcp` (docs/IMPLEMENTATION_PLAN.md Phase 13, task 1; frontend/BACKEND_API.md §11).
 * Each request authenticates once, each tool call selects its own workspace.
 */
export async function postMcp(req: Request, res: Response): Promise<void> {
  res.set("Cache-Control", "no-store");

  const principal = await authenticate(req.get("authorization"));
  if (!principal) {
    res.set("WWW-Authenticate", `Bearer resource_metadata="${new URL(metadata, issuer)}"`)
      .status(401).json(jsonRpcError(null, -32001, "A valid MCP bearer credential is required"));
    return;
  }

  const rawBody = typeof req.body === "string" ? req.body : "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    res.status(400).json(jsonRpcError(null, -32700, "Parse error: body is not valid JSON"));
    return;
  }

  const reason = invalidRequestReason(parsed);
  if (reason !== null) {
    res.status(400).json(jsonRpcError(messageId(parsed), -32600, `Invalid Request: ${reason}`));
    return;
  }

  try {
    if (Array.isArray(parsed)) {
      const results = (await Promise.all(parsed.map((entry) => handleOne(entry as Record<string, unknown>, principal)))).filter(
        (entry): entry is JsonRpcMessage => entry !== undefined,
      );
      if (results.length === 0) {
        res.status(202).end(); // an all-notifications batch gets no response body
        return;
      }
      res.status(200).json(results);
      return;
    }

    const result = await handleOne(parsed as Record<string, unknown>, principal);
    if (result === undefined) {
      res.status(202).end(); // a bare notification gets no response body
      return;
    }
    res.status(200).json(result);
  } catch (error) {
    res.status(500).json(jsonRpcError(messageId(parsed), -32603, "Internal error processing MCP request"));
  }
}

/** Streamable HTTP allows a standalone server→client SSE stream on GET; this server offers none. */
export function getMcp(_req: Request, res: Response): void {
  res
    .set("Cache-Control", "no-store")
    .set("Allow", "POST")
    .status(405)
    .json(jsonRpcError(null, -32601, "This MCP server does not offer a GET event stream; POST JSON-RPC instead"));
}

/** Session teardown is meaningless for a stateless server. */
export function deleteMcp(_req: Request, res: Response): void {
  res
    .set("Cache-Control", "no-store")
    .set("Allow", "POST")
    .status(405)
    .json(jsonRpcError(null, -32601, "This MCP server is stateless; there is no session to delete"));
}
