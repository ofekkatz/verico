import { canonicalJson, secureSampleBasisPoints, verifyP256Signature } from "../crypto";
import { InputError } from "../validation";
import type { VerificationPolicy, VistaReceipt } from "./types";

export interface ReceiptBinding {
  manifestHash: string;
  vwuId: string;
  leaseId: string;
  nodeId: string;
  attempt: number;
  role: "PRIMARY" | "AUDIT";
  inputHash: string;
  modelArtifactHashes: string[];
  executionConfigurationHash: string;
  leaseIssuedAt: string;
  leaseExpiresAt: string;
}

export function parseVistaReceipt(value: unknown): VistaReceipt {
  const receipt = object(value, "receipt");
  rejectUnknown(receipt, new Set([
    "version", "protocol", "job_manifest_hash", "vwu_id", "lease_id", "node_id", "attempt", "role",
    "input_hash", "model_artifact_hashes", "execution_configuration_hash", "started_at", "finished_at",
    "output_hash", "runtime_measurements",
  ]), "receipt");
  if (receipt.version !== 1 || receipt.protocol !== "vista-receipt-v1") throw new InputError("Receipt protocol is unsupported", "invalid_receipt", 422);
  if (receipt.role !== "PRIMARY" && receipt.role !== "AUDIT") throw new InputError("Receipt role is unsupported", "invalid_receipt", 422);
  if (!Array.isArray(receipt.model_artifact_hashes) || receipt.model_artifact_hashes.length < 1 || receipt.model_artifact_hashes.length > 16) {
    throw new InputError("Receipt model artifact hashes are malformed", "invalid_receipt", 422);
  }
  const measurements = object(receipt.runtime_measurements, "receipt.runtime_measurements");
  rejectUnknown(measurements, new Set(["duration_ms", "input_tokens", "output_tokens", "peak_vram_mb", "cache_hits", "cache_misses", "runner_version"]), "receipt.runtime_measurements");
  const result: VistaReceipt = {
    version: 1,
    protocol: "vista-receipt-v1",
    job_manifest_hash: digest(receipt.job_manifest_hash, "receipt.job_manifest_hash"),
    vwu_id: id(receipt.vwu_id, "receipt.vwu_id"),
    lease_id: id(receipt.lease_id, "receipt.lease_id"),
    node_id: id(receipt.node_id, "receipt.node_id"),
    attempt: integer(receipt.attempt, "receipt.attempt", 1, 100),
    role: receipt.role,
    input_hash: digest(receipt.input_hash, "receipt.input_hash"),
    model_artifact_hashes: receipt.model_artifact_hashes.map((item, index) => digest(item, `receipt.model_artifact_hashes[${index}]`)),
    execution_configuration_hash: digest(receipt.execution_configuration_hash, "receipt.execution_configuration_hash"),
    started_at: iso(receipt.started_at, "receipt.started_at"),
    finished_at: iso(receipt.finished_at, "receipt.finished_at"),
    output_hash: digest(receipt.output_hash, "receipt.output_hash"),
    runtime_measurements: {
      duration_ms: integer(measurements.duration_ms, "receipt.runtime_measurements.duration_ms", 0, 604_800_000),
      input_tokens: integer(measurements.input_tokens, "receipt.runtime_measurements.input_tokens", 0, 2_000_000_000),
      output_tokens: integer(measurements.output_tokens, "receipt.runtime_measurements.output_tokens", 0, 2_000_000_000),
      peak_vram_mb: integer(measurements.peak_vram_mb, "receipt.runtime_measurements.peak_vram_mb", 0, 1_048_576),
      cache_hits: integer(measurements.cache_hits, "receipt.runtime_measurements.cache_hits", 0, 1_000),
      cache_misses: integer(measurements.cache_misses, "receipt.runtime_measurements.cache_misses", 0, 1_000),
      runner_version: text(measurements.runner_version, "receipt.runtime_measurements.runner_version", 3, 120),
    },
  };
  const started = new Date(result.started_at).getTime();
  const finished = new Date(result.finished_at).getTime();
  if (finished < started || Math.abs(result.runtime_measurements.duration_ms - (finished - started)) > 120_000) {
    throw new InputError("Receipt execution timestamps are inconsistent", "invalid_receipt", 422);
  }
  return result;
}

export async function verifyReceiptBindings(input: {
  receipt: VistaReceipt;
  binding: ReceiptBinding;
  workerPublicKeyJwk: JsonWebKey;
  signatureBase64: string;
}): Promise<void> {
  const { receipt, binding } = input;
  const expected: Array<[string, unknown, unknown]> = [
    ["job_manifest_hash", receipt.job_manifest_hash, binding.manifestHash],
    ["vwu_id", receipt.vwu_id, binding.vwuId],
    ["lease_id", receipt.lease_id, binding.leaseId],
    ["node_id", receipt.node_id, binding.nodeId],
    ["attempt", receipt.attempt, binding.attempt],
    ["role", receipt.role, binding.role],
    ["input_hash", receipt.input_hash, binding.inputHash],
    ["execution_configuration_hash", receipt.execution_configuration_hash, binding.executionConfigurationHash],
  ];
  for (const [field, actual, wanted] of expected) {
    if (actual !== wanted) throw new InputError(`Receipt field ${field} does not match the active lease`, "receipt_binding_mismatch", 422);
  }
  if (canonicalJson(receipt.model_artifact_hashes) !== canonicalJson(binding.modelArtifactHashes)) {
    throw new InputError("Receipt model artifacts do not match the manifest", "receipt_binding_mismatch", 422);
  }
  const started = new Date(receipt.started_at).getTime();
  const issued = new Date(binding.leaseIssuedAt).getTime();
  const expires = new Date(binding.leaseExpiresAt).getTime();
  if (started < issued - 60_000 || started > expires + 60_000) throw new InputError("Receipt start time falls outside the lease", "invalid_receipt", 422);
  if (!/^[A-Za-z0-9_-]{40,256}$/.test(input.signatureBase64)) throw new InputError("Worker signature is malformed", "invalid_receipt", 422);
  if (!await verifyP256Signature(input.workerPublicKeyJwk, canonicalJson(receipt), input.signatureBase64)) {
    throw new InputError("Worker signature could not be verified", "invalid_receipt_signature", 422);
  }
}

export function shouldAuditResult(input: {
  policy: VerificationPolicy;
  maximumJobCostMicros: number;
  successfulLeases: number;
}): { audit: boolean; probability: number; reason: "BASELINE" | "HIGH_VALUE" | "NEW_NODE" } {
  let probability = input.policy.audit_probability;
  let reason: "BASELINE" | "HIGH_VALUE" | "NEW_NODE" = "BASELINE";
  if (input.maximumJobCostMicros >= input.policy.high_value_threshold_micros && input.policy.high_value_job_audit_probability > probability) {
    probability = input.policy.high_value_job_audit_probability;
    reason = "HIGH_VALUE";
  }
  if (input.successfulLeases < 10 && input.policy.new_node_audit_probability > probability) {
    probability = input.policy.new_node_audit_probability;
    reason = "NEW_NODE";
  }
  const bounded = Math.max(0, Math.min(1, probability));
  // The decision happens only after the provider commits a signed output. The
  // worker therefore cannot know which result will be independently replayed.
  return { audit: secureSampleBasisPoints(Math.round(bounded * 10_000)), probability: bounded, reason };
}

export function compareReplicatedOutputs(primaryHash: string, auditHash: string): { match: boolean; mode: "EXACT_UTF8" } {
  // RESEARCH: Cross-GPU numerical equivalence needs workload-specific
  // tolerance policies. The MVP pins greedy generation and accepts only exact
  // UTF-8 equality; a mismatch is never silently approximated.
  return { match: primaryHash === auditHash, mode: "EXACT_UTF8" };
}

/*
 * RESEARCH: Stronger strategies can plug into this boundary: post-commit
 * challenges, PCTR-A committed trace audits, TEE-backed trusted execution,
 * compute-weighted trace sampling, fraud-economic bonding, and cryptographic
 * attestations. This MVP deliberately claims a Verified Execution Receipt,
 * not mathematically perfect Proof of Meaningful Compute.
 * SECURITY: Sybil-resistant provider identity and coordinated-audit fraud
 * defenses remain production work.
 */

function object(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new InputError(`${name} must be an object`, "invalid_receipt", 422);
  return value as Record<string, unknown>;
}
function text(value: unknown, name: string, minimum: number, maximum: number): string {
  if (typeof value !== "string" || value.length < minimum || value.length > maximum) throw new InputError(`${name} is malformed`, "invalid_receipt", 422);
  return value;
}
function id(value: unknown, name: string): string {
  const result = text(value, name, 8, 128);
  if (!/^[A-Za-z0-9_-]+$/.test(result)) throw new InputError(`${name} is malformed`, "invalid_receipt", 422);
  return result;
}
function digest(value: unknown, name: string): string {
  const result = text(value, name, 64, 64);
  if (!/^[a-f0-9]{64}$/.test(result)) throw new InputError(`${name} is not a SHA-256 digest`, "invalid_receipt", 422);
  return result;
}
function integer(value: unknown, name: string, minimum: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || Number(value) < minimum || Number(value) > maximum) throw new InputError(`${name} is outside its allowed range`, "invalid_receipt", 422);
  return Number(value);
}
function iso(value: unknown, name: string): string {
  const result = text(value, name, 20, 40);
  const time = new Date(result).getTime();
  if (!Number.isFinite(time)) throw new InputError(`${name} is not an ISO timestamp`, "invalid_receipt", 422);
  return new Date(time).toISOString();
}
function rejectUnknown(value: Record<string, unknown>, allowed: Set<string>, name: string): void {
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length > 0) throw new InputError(`${name} contains unsupported fields: ${unknown.join(", ")}`, "invalid_receipt", 422);
}
