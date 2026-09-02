export type VericoEnv = {
  DB: D1Database;
  BUCKET: R2Bucket;
  /** Explicit development/test-only legacy enrollment secret. */
  NODE_ENROLLMENT_TOKEN?: string;
  VLLM_RUNTIME_DIGEST?: string;
  LLAMA_MODEL_REVISION?: string;
  /**
   * Production-only attestation verifier endpoint. The control plane rejects
   * attested assurance when this is absent; it never silently downgrades.
   */
  ATTESTATION_VERIFIER_URL?: string;
  ATTESTATION_VERIFIER_KEY?: string;
  /** Development-only deterministic override for exercising the audit path. */
  VISTA_FORCE_AUDIT?: "0" | "1";
  ENVIRONMENT?: string;
  /** Threshold-signed installer snapshot, managed by release CI in production. */
  VERICO_NODE_RELEASES_JSON?: string;
  /** Public threshold-signing root used to verify the snapshot and entries. */
  VERICO_NODE_RELEASE_ROOT_JSON?: string;
  /** Optional R2 object containing the release index; preferred over inline metadata. */
  VERICO_NODE_RELEASE_INDEX_KEY?: string;
  /** Deployment-seeded rollback floor for a newly initialized release checkpoint. */
  VERICO_NODE_RELEASE_MINIMUM_INDEX_SEQUENCE?: string;
};

/** @deprecated Remove after the pre-Verico prototype migration window. */
export type ProoflaneEnv = VericoEnv;

declare global {
  // The Worker entry sets this immediately before handing a request to Vinext.
  // Bindings are project-scoped and stable for the lifetime of the isolate.
  var __vericoRuntimeEnv: VericoEnv | undefined;
}

export function setRuntimeEnv(env: VericoEnv): void {
  globalThis.__vericoRuntimeEnv = env;
}

export function runtimeEnv(): VericoEnv {
  const env = globalThis.__vericoRuntimeEnv;
  if (!env?.DB || !env?.BUCKET) throw new Error("Verico runtime bindings are unavailable");
  return env;
}
