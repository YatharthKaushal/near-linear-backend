import type { z } from "zod";

/**
 * Minimal zod-shape -> JSON Schema converter, scoped to exactly the constructs the MCP tool
 * input shapes use (string/number/enum/array/union/optional) — not a general-purpose library.
 * Avoids a new dependency (`zod-to-json-schema`) and avoids hand-duplicating every schema a
 * second time as a literal object, which would drift from the zod shape actually validated at
 * runtime. Used for `tools/list`'s `inputSchema` field (frontend/BACKEND_API.md §11.2/§11.5).
 */
export function zodShapeToJsonSchema(shape: Record<string, z.ZodTypeAny>, workspace = false): {
  type: "object";
  properties: Record<string, unknown>;
  required: string[];
} {
  const properties: Record<string, unknown> = {};
  if (workspace) properties.workspace = { type: "string", description: "Workspace slug or ID from list_workspaces. Defaults to the workspace at connection time." };
  const required: string[] = [];
  for (const [key, field] of Object.entries(shape)) {
    const { schema, isOptional } = convert(field);
    properties[key] = schema;
    if (!isOptional) required.push(key);
  }
  return { type: "object", properties, required };
}

function convert(field: z.ZodTypeAny): { schema: Record<string, unknown>; isOptional: boolean } {
  let current: z.ZodTypeAny = field;
  let isOptional = false;
  let description = current.description;

  // Unwrap ZodOptional/ZodDefault wrappers (chained via .optional()/.default()).
  for (;;) {
    const typeName = (current._def as { typeName?: string }).typeName;
    if (typeName === "ZodOptional" || typeName === "ZodDefault") {
      if (typeName === "ZodOptional") isOptional = true;
      current = (current._def as { innerType: z.ZodTypeAny }).innerType;
      description = description ?? current.description;
      continue;
    }
    break;
  }

  const def = current._def as { typeName: string; values?: string[]; type?: z.ZodTypeAny; options?: z.ZodTypeAny[] };
  let schema: Record<string, unknown>;
  switch (def.typeName) {
    case "ZodString":
      schema = { type: "string" };
      break;
    case "ZodNumber":
      schema = { type: "number" };
      break;
    case "ZodEnum":
      schema = { type: "string", enum: def.values ?? [] };
      break;
    case "ZodArray":
      schema = { type: "array", items: def.type ? convert(def.type).schema : {} };
      break;
    case "ZodUnion":
      schema = { anyOf: (def.options ?? []).map((option) => convert(option).schema) };
      break;
    default:
      schema = {};
  }
  if (description !== undefined) schema.description = description;
  return { schema, isOptional };
}
