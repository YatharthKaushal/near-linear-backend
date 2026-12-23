import { createHash, randomBytes } from "node:crypto";

/** Prefix of every personal gateway key. Lets secret scanners and humans recognise a leaked key. */
export const KEY_PREFIX = "nhai_";

export interface GeneratedKey {
  /** The full key. Shown to the person once and never stored. */
  key: string;
  hash: string;
  prefix: string;
  last4: string;
}

export function hashKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

export function generateKey(): GeneratedKey {
  const key = KEY_PREFIX + randomBytes(32).toString("base64url");
  return { key, hash: hashKey(key), prefix: key.slice(0, KEY_PREFIX.length + 4), last4: key.slice(-4) };
}

export function looksLikeFlowKey(value: string): boolean {
  return value.startsWith(KEY_PREFIX) && value.length >= KEY_PREFIX.length + 32 && value.length <= 128;
}
