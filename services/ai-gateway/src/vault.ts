import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/**
 * Envelope encryption for provider API keys.
 *
 * Each secret gets its own random 256-bit data key (DEK). The secret is encrypted with the DEK,
 * and the DEK is encrypted ("wrapped") with the master key. Both layers are AES-256-GCM and are
 * bound to `aad` (the credential id and provider), so a sealed value copied onto a different row
 * will not open. The master key lives only in the process environment (or, later, a KMS); the
 * database holds nothing that decrypts on its own.
 *
 * Rotation: set the new key as GATEWAY_MASTER_KEY and the old one as GATEWAY_MASTER_KEY_PREVIOUS,
 * start the gateway (it re-wraps every DEK under the new key), then remove the old key.
 */

interface Box {
  iv: string;
  ct: string;
  tag: string;
}

interface Sealed {
  v: 1;
  kid: string;
  dek: Box;
  data: Box;
}

const b64 = (b: Buffer): string => b.toString("base64");
const fromB64 = (s: string): Buffer => Buffer.from(s, "base64");

export function keyId(key: Buffer): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 8);
}

function encrypt(key: Buffer, plaintext: Buffer, aad: Buffer): Box {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { iv: b64(iv), ct: b64(ct), tag: b64(cipher.getAuthTag()) };
}

function decrypt(key: Buffer, box: Box, aad: Buffer): Buffer {
  const decipher = createDecipheriv("aes-256-gcm", key, fromB64(box.iv));
  decipher.setAAD(aad);
  decipher.setAuthTag(fromB64(box.tag));
  return Buffer.concat([decipher.update(fromB64(box.ct)), decipher.final()]);
}

export class Vault {
  readonly currentKid: string;
  private readonly keys = new Map<string, Buffer>();

  constructor(
    private readonly current: Buffer,
    previous: Buffer[] = [],
  ) {
    if (current.length !== 32) throw new Error("Vault master key must be 32 bytes");
    this.currentKid = keyId(current);
    this.keys.set(this.currentKid, current);
    for (const key of previous) {
      if (key.length !== 32) throw new Error("Vault previous key must be 32 bytes");
      this.keys.set(keyId(key), key);
    }
  }

  /** Encrypt `plaintext`; the result is an opaque string safe to store in the database. */
  seal(plaintext: string, aad: string): string {
    const aadBuf = Buffer.from(aad, "utf8");
    const dek = randomBytes(32);
    const sealed: Sealed = {
      v: 1,
      kid: this.currentKid,
      dek: encrypt(this.current, dek, aadBuf),
      data: encrypt(dek, Buffer.from(plaintext, "utf8"), aadBuf),
    };
    dek.fill(0);
    return JSON.stringify(sealed);
  }

  /** Decrypt a sealed value. Throws if it was tampered with, moved to another row, or the key is gone. */
  open(sealedText: string, aad: string): string {
    const sealed = JSON.parse(sealedText) as Sealed;
    const master = this.keys.get(sealed.kid);
    if (master === undefined) throw new Error(`No master key available for kid ${sealed.kid}`);
    const aadBuf = Buffer.from(aad, "utf8");
    const dek = decrypt(master, sealed.dek, aadBuf);
    try {
      return decrypt(dek, sealed.data, aadBuf).toString("utf8");
    } finally {
      dek.fill(0);
    }
  }

  needsRewrap(sealedText: string): boolean {
    return (JSON.parse(sealedText) as Sealed).kid !== this.currentKid;
  }

  /** Re-wrap the data key under the current master key. The secret itself is never re-encrypted. */
  rewrap(sealedText: string, aad: string): string {
    const sealed = JSON.parse(sealedText) as Sealed;
    if (sealed.kid === this.currentKid) return sealedText;
    const master = this.keys.get(sealed.kid);
    if (master === undefined) throw new Error(`No master key available for kid ${sealed.kid}`);
    const aadBuf = Buffer.from(aad, "utf8");
    const dek = decrypt(master, sealed.dek, aadBuf);
    try {
      return JSON.stringify({ ...sealed, kid: this.currentKid, dek: encrypt(this.current, dek, aadBuf) });
    } finally {
      dek.fill(0);
    }
  }
}

/** The associated data that binds a sealed secret to its row. */
export function credentialAad(id: string, provider: string): string {
  return `credential:${provider}:${id}`;
}
