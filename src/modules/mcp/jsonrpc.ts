/**
 * JSON-RPC 2.0 envelope handling (docs/IMPLEMENTATION_PLAN.md Phase 13, task 1; frontend/BACKEND_API.md
 * §11.7's error table), ported from frontend/src/app/api/mcp/route.ts. Hand-rolled rather than the
 * official `@modelcontextprotocol/sdk` — that SDK's Streamable HTTP transport is built around the
 * Fetch API's `Request`/`Response` (a Next.js route handler's native signature), not Express's
 * req/res; the actual protocol surface this backend needs (initialize, ping, tools/list, tools/call)
 * is small and precisely specified here, so reproducing the wire behavior directly avoids an
 * adaptation layer for a dependency whose transport abstraction doesn't fit this framework anyway.
 */


export interface JsonRpcErrorBody {
  jsonrpc: "2.0";
  id: string | number | null;
  error: { code: number; message: string };
}

export function jsonRpcError(id: string | number | null, code: number, message: string): JsonRpcErrorBody {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

export interface JsonRpcResultBody {
  jsonrpc: "2.0";
  id: string | number | null;
  result: unknown;
}

export function jsonRpcResult(id: string | number | null, result: unknown): JsonRpcResultBody {
  return { jsonrpc: "2.0", id, result };
}

export type JsonRpcMessage = JsonRpcErrorBody | JsonRpcResultBody;

/** The id of an incoming message, when it has a usable one. */
export function messageId(value: unknown): string | number | null {
  if (typeof value !== "object" || value === null) return null;
  const id = (value as { id?: unknown }).id;
  return typeof id === "string" || typeof id === "number" ? id : null;
}

/**
 * Shape check ahead of dispatch so a malformed envelope answers -32600 (Invalid Request) rather
 * than a generic parse failure. Accepts a single request/notification or a batch of them.
 */
export function invalidRequestReason(message: unknown): string | null {
  if (Array.isArray(message)) {
    if (message.length === 0) return "Batch must not be empty";
    for (const entry of message) {
      const reason = invalidRequestReason(entry);
      if (reason !== null) return reason;
    }
    return null;
  }
  if (typeof message !== "object" || message === null) {
    return "A JSON-RPC message must be an object";
  }
  const bag = message as Record<string, unknown>;
  if (bag.jsonrpc !== "2.0") return 'Missing or invalid "jsonrpc": expected "2.0"';
  if ("result" in bag || "error" in bag) {
    return "This endpoint accepts requests and notifications, not responses";
  }
  if (typeof bag.method !== "string" || bag.method === "") {
    return 'Missing or invalid "method"';
  }
  if ("id" in bag && bag.id !== null) {
    const type = typeof bag.id;
    if (type !== "string" && type !== "number") {
      return '"id" must be a string, a number or null';
    }
  }
  if ("params" in bag && bag.params !== undefined) {
    if (typeof bag.params !== "object" || bag.params === null) {
      return '"params" must be an object or an array';
    }
  }
  return null;
}

/** A JSON-RPC notification carries no `id` at all — distinct from `id: null`, and gets no response. */
export function isNotification(message: Record<string, unknown>): boolean {
  return !("id" in message);
}
