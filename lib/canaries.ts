/** Hidden canaries are research-only in v0.2; visible fixed tests are not evidence. */
export const HIDDEN_CANARIES_ENABLED = false as const;

export type HiddenCanaryPlan = {
  manifestHash: string;
  encryptedCanarySetId: string;
  teacherForcedFragmentIndices: number[];
  modelFingerprintVersion: string;
  disclosureAt: string;
};

export function createHiddenCanaryPlan(): never {
  throw new Error("Hidden model canaries are disabled pending adversarial calibration");
}

// TODO(P1): Implement canary selection in an isolated scheduler service that
// commits to the encrypted set before assignment and reveals only after the
// provider's trace commitment. Bind each canary to model revision, tokenizer,
// decoding semantics and compatible hardware cohort. Pre-register attacks and
// measure both false rejection and evasion; never market a hand-picked demo as
// a general model-integrity guarantee. Keep canary secrets out of job manifests,
// provider logs, customer-visible inputs and application analytics.
