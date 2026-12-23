import { describe, expect, it } from "vitest";
import { ATTRIBUTE_CATALOGUE, SYSTEM_ROLE_ATTRIBUTES } from "../src/core/authz/catalogue";

/**
 * Pure (no database): the attribute vocabulary the AI gateway (services/ai-gateway) reads from
 * GET /auth/me. If one of these keys is renamed here, the gateway silently stops recognising its
 * admins, so the names are pinned.
 */
describe("attribute catalogue: AI gateway keys", () => {
  const aiKeys = ["ai:admin", "ai:use", "ai:audit:read"];

  it("lists each AI key once, workspace-scoped", () => {
    for (const key of aiKeys) {
      const entries = ATTRIBUTE_CATALOGUE.filter((a) => a.key === key);
      expect(entries, key).toHaveLength(1);
      expect(entries[0]!.scope, key).toBe("workspace");
    }
  });

  it("has no duplicate keys", () => {
    const keys = ATTRIBUTE_CATALOGUE.map((a) => a.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("gives the admin role the AI keys and nobody else by default", () => {
    for (const key of aiKeys) {
      expect(SYSTEM_ROLE_ATTRIBUTES.admin).toContain(key);
      expect(SYSTEM_ROLE_ATTRIBUTES.member).not.toContain(key);
      expect(SYSTEM_ROLE_ATTRIBUTES.guest).not.toContain(key);
    }
  });
});
