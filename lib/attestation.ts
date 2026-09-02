import { runtimeEnv } from "./runtime";

export type AttestationVerdict = {
  verified: boolean;
  provider: string | null;
  evidenceHash: string | null;
  deviceAttributed: boolean;
  reason: string;
};

/**
 * Fail-closed boundary for PCTR-S and device-attributed certificates.
 *
 * The MVP deliberately does not "verify" an attestation by checking that a
 * JSON field exists. Shipping this feature requires a separately deployed,
 * reviewed verifier that validates the complete vendor certificate chain,
 * freshness nonce, TCB status, measured verifier identity, model root,
 * challenge epoch, and the protected CPU↔GPU channel where device attribution
 * is claimed.
 */
export async function verifyAttestationEvidence(input: {
  evidenceHash?: string;
  jobId: string;
  nonce: string;
  manifestHash: string;
}): Promise<AttestationVerdict> {
  const env = runtimeEnv();
  if (!input.evidenceHash) {
    return { verified: false, provider: null, evidenceHash: null, deviceAttributed: false, reason: "No attestation evidence was supplied" };
  }
  if (!env.ATTESTATION_VERIFIER_URL || !env.ATTESTATION_VERIFIER_KEY) {
    return { verified: false, provider: null, evidenceHash: input.evidenceHash, deviceAttributed: false, reason: "Attestation verifier is not configured" };
  }

  // TODO(P0 before attested launch): enable this call only after the verifier
  // service has an independently reviewed schema, pinned TLS trust policy,
  // signed deployment provenance, replay cache, and vendor root bundle.
  //
  // const response = await fetch(env.ATTESTATION_VERIFIER_URL, {
  //   method: "POST",
  //   headers: {
  //     Authorization: `Bearer ${env.ATTESTATION_VERIFIER_KEY}`,
  //     "Content-Type": "application/json",
  //   },
  //   body: JSON.stringify({
  //     evidence_hash: input.evidenceHash,
  //     job_id: input.jobId,
  //     nonce: input.nonce,
  //     manifest_hash: input.manifestHash,
  //   }),
  // });
  // if (!response.ok) return failClosed(...);
  // const verdict = StrictAttestationVerdict.parse(await response.json());
  // return verdict;

  return {
    verified: false,
    provider: null,
    evidenceHash: input.evidenceHash,
    deviceAttributed: false,
    reason: "Attestation integration is scaffolded but intentionally disabled pending independent review",
  };
}
