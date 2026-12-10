import { describe, expect, it } from "vitest";
import { canonicalVerdictPayload, generateVerdictKeypair, signVerdict, VERDICT_SIG_PREFIX, verifyVerdict } from "./verdict-sign.ts";
import type { Verdict } from "./verdict.ts";

const sampleVerdict = (): Verdict => ({
  v: 1,
  unit: "@arkadia-so/outrun-x86#test:src/check-worker.test.ts",
  key: "a".repeat(64),
  outcome: "pass",
  durationMs: 412,
  producedAt: "2026-12-09T11:30:00.000Z",
  tier: "fleet",
  producer: {
    commit: "7580647c6",
    runner: "ms3-chk-01",
    image: "ubuntu24.04-v1",
  },
});

describe("verdict-sign (Ed25519 outrun-verdict/v1)", () => {
  it("signs and verifies a verdict and supports key rotation", () => {
    const keyA = generateVerdictKeypair();
    const keyB = generateVerdictKeypair();
    const untrusted = generateVerdictKeypair();

    const signedA = signVerdict(sampleVerdict(), keyA.privateKeyPem);
    const signedB = signVerdict(sampleVerdict(), keyB.privateKeyPem);

    expect(signedA.sig?.startsWith(VERDICT_SIG_PREFIX)).toBe(true);
    expect(verifyVerdict(signedA, [keyA.publicKeyPem])).toBe(true);
    expect(verifyVerdict(signedA, [keyB.publicKeyPem, keyA.publicKeyPem])).toBe(true);
    expect(verifyVerdict(signedB, [keyA.publicKeyPem, keyB.publicKeyPem])).toBe(true);
    expect(verifyVerdict(signedA, [untrusted.publicKeyPem])).toBe(false);
    expect(verifyVerdict(signedA, [])).toBe(false);
  });

  it("canonical payload is independent of object property insertion order", () => {
    const v1 = sampleVerdict();
    const v2: Verdict = {
      producer: { image: v1.producer.image, runner: v1.producer.runner, commit: v1.producer.commit },
      tier: v1.tier,
      producedAt: v1.producedAt,
      durationMs: v1.durationMs,
      outcome: v1.outcome,
      key: v1.key,
      unit: v1.unit,
      v: 1,
    };
    expect(canonicalVerdictPayload(v1)).toBe(canonicalVerdictPayload(v2));
    const kp = generateVerdictKeypair();
    const signed = signVerdict(v1, kp.privateKeyPem);
    expect(verifyVerdict({ ...v2, sig: signed.sig }, [kp.publicKeyPem])).toBe(true);
  });

  it("rejects every single-field tampering, missing signature, and forged signature (fault injection)", () => {
    const kp = generateVerdictKeypair();
    const signed = signVerdict(sampleVerdict(), kp.privateKeyPem);

    const mutations: Verdict[] = [
      { ...signed, unit: "@arkadia-so/other#test" },
      { ...signed, key: "b".repeat(64) },
      { ...signed, outcome: "fail" },
      { ...signed, durationMs: 413 },
      { ...signed, producedAt: "2026-12-09T11:30:01.000Z" },
      { ...signed, tier: "trusted" },
      { ...signed, producer: { ...signed.producer, commit: "deadbeef" } },
      { ...signed, producer: { ...signed.producer, runner: "attacker" } },
      { ...signed, producer: { ...signed.producer, image: "tampered" } },
      { ...signed, sig: undefined },
      { ...signed, sig: "ed25519:not-valid-base64!!!" },
      { ...signed, sig: `${VERDICT_SIG_PREFIX}${Buffer.alloc(64).toString("base64")}` },
      { ...signed, sig: `rsa:${signed.sig!.slice(VERDICT_SIG_PREFIX.length)}` },
    ];

    for (const mutated of mutations) {
      expect(verifyVerdict(mutated, [kp.publicKeyPem])).toBe(false);
    }
  });
});
