/**
 * Sealed-box encryption used on the confidential input and reply paths.
 *
 * X25519 ECDH with an ephemeral sender key, HKDF-SHA256, AES-256-GCM.
 * Wire format: ephemeral_public(32) || iv(12) || ciphertext || tag(16), base64.
 *
 * The relay only ever handles these opaque blobs: inputs are sealed by the
 * client to the enclave's encryption key, and private results are sealed by
 * the enclave to a reply key the client generated.
 */
import {
  createCipheriv,
  createDecipheriv,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  type KeyObject,
} from "node:crypto";

const INFO = Buffer.from("umbra.seal.v1", "ascii");

export interface X25519KeyPair {
  privateKey: KeyObject;
  /** Raw 32-byte public key. */
  publicKey: Buffer;
}

export function generateX25519(): X25519KeyPair {
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  return { privateKey, publicKey: rawPublic(publicKey) };
}

function rawPublic(key: KeyObject): Buffer {
  const jwk = key.export({ format: "jwk" });
  return Buffer.from(jwk.x as string, "base64url");
}

function importPublic(raw: Uint8Array): KeyObject {
  if (raw.length !== 32) throw new Error("X25519 public key must be 32 bytes");
  return createPublicKey({
    key: { kty: "OKP", crv: "X25519", x: Buffer.from(raw).toString("base64url") },
    format: "jwk",
  });
}

function deriveKey(shared: Buffer, ephemeralPublic: Buffer, recipientPublic: Buffer): Buffer {
  return Buffer.from(
    hkdfSync("sha256", shared, Buffer.concat([ephemeralPublic, recipientPublic]), INFO, 32),
  );
}

/** Encrypt `plaintext` to `recipientPublic`. `aad` is authenticated, not encrypted. */
export function seal(recipientPublic: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): string {
  const recipient = Buffer.from(recipientPublic);
  const eph = generateX25519();
  const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: importPublic(recipient) });
  const key = deriveKey(shared, eph.publicKey, recipient);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([eph.publicKey, iv, ct, cipher.getAuthTag()]).toString("base64");
}

/** Decrypt a sealed box. Throws if the box was tampered with or `aad` differs. */
export function open(recipient: X25519KeyPair, sealed: string, aad: Uint8Array): Buffer {
  const raw = Buffer.from(sealed, "base64");
  if (raw.length < 32 + 12 + 16) throw new Error("sealed box too short");
  const ephemeralPublic = raw.subarray(0, 32);
  const iv = raw.subarray(32, 44);
  const tag = raw.subarray(raw.length - 16);
  const ct = raw.subarray(44, raw.length - 16);
  const shared = diffieHellman({
    privateKey: recipient.privateKey,
    publicKey: importPublic(ephemeralPublic),
  });
  const key = deriveKey(shared, Buffer.from(ephemeralPublic), recipient.publicKey);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

/** Associated data binding a sealed input or reply to its workload and subject. */
export function sealContext(direction: "input" | "reply", workloadTag: string, subject: string): Buffer {
  return Buffer.from(`umbra.${direction}.v1|${workloadTag}|${subject}`, "utf8");
}
