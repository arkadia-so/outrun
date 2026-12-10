// Ed25519 signing and verification for `outrun-verdict/v1` records (`verdict.ts`).
//
// A verdict signature binds every field of `Verdict` except `sig` itself using a canonical
// positional JSON array so key ordering can never cause signature drift across runtimes.
// Signing keys live on the runner host outside the guest VM's reach; verifiers accept an array
// of trusted SPKI PEM public keys to support zero-downtime key rotation.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import type { Verdict } from "./verdict.ts";

export const VERDICT_SIG_PREFIX = "ed25519:";

export interface VerdictKeypair {
  readonly privateKeyPem: string;
  readonly publicKeyPem: string;
}

/** Generates a fresh Ed25519 keypair in PKCS8 (private) and SPKI (public) PEM format. */
export const generateVerdictKeypair = (): VerdictKeypair => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
};

/** Deterministic canonical byte representation of a `Verdict` excluding `sig`. */
export const canonicalVerdictPayload = (verdict: Omit<Verdict, "sig">): string =>
  JSON.stringify([
    "outrun-verdict/v1",
    verdict.v,
    verdict.unit,
    verdict.key,
    verdict.outcome,
    verdict.durationMs,
    verdict.producedAt,
    verdict.tier,
    verdict.producer.commit,
    verdict.producer.runner,
    verdict.producer.image,
  ]);

/** Signs a `Verdict` with an Ed25519 PKCS8 PEM private key, returning a copy with `sig` populated. */
export const signVerdict = (verdict: Verdict, privateKeyPem: string): Verdict => {
  const { sig: _ignored, ...unsigned } = verdict;
  const payload = Buffer.from(canonicalVerdictPayload(unsigned), "utf8");
  const key = createPrivateKey(privateKeyPem);
  const signature = sign(null, payload, key).toString("base64");
  return { ...unsigned, sig: `${VERDICT_SIG_PREFIX}${signature}` };
};

/**
 * Verifies a `Verdict`'s `sig` against one or more trusted Ed25519 SPKI PEM public keys.
 * Fails closed (`false`) on missing, malformed, tampered, or untrusted signatures.
 */
export const verifyVerdict = (verdict: Verdict, trustedPublicKeyPems: readonly string[]): boolean => {
  if (!verdict.sig || !verdict.sig.startsWith(VERDICT_SIG_PREFIX) || trustedPublicKeyPems.length === 0) {
    return false;
  }
  const encoded = verdict.sig.slice(VERDICT_SIG_PREFIX.length);
  if (encoded.length === 0) return false;
  let signature: Buffer;
  try {
    signature = Buffer.from(encoded, "base64");
  } catch {
    return false;
  }
  if (signature.length !== 64) return false;

  const { sig: _ignored, ...unsigned } = verdict;
  const payload = Buffer.from(canonicalVerdictPayload(unsigned), "utf8");

  for (const pem of trustedPublicKeyPems) {
    try {
      const publicKey = createPublicKey(pem);
      if (verify(null, payload, publicKey, signature)) return true;
    } catch {
      // Invalid PEM in rotation list: skip and check remaining keys.
    }
  }
  return false;
};
