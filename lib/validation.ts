import { allowedInputKeys } from "./models";
import type { PomcReceipt, RequestedAssurance, TraceOpening, VerificationMode } from "./pomc";

export class InputError extends Error {
  status: number;
  code: string;

  constructor(message: string, code = "invalid_request", status = 400) {
    super(message);
    this.name = "InputError";
    this.code = code;
    this.status = status;
  }
}

export type Prompt = { id: string; prompt: string };

export type JobRequest = {
  modelId: string;
  prompts: Prompt[];
  maxOutputTokens: number;
  deadlineSeconds: number;
  requestedAssurance: RequestedAssurance;
};

export async function readJsonObject(request: Request, maxBytes: number): Promise<Record<string, unknown>> {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) throw new InputError("Request body is too large", "payload_too_large", 413);
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) throw new InputError("Request body is too large", "payload_too_large", 413);
  try {
    const value = JSON.parse(text) as unknown;
    if (!isRecord(value)) throw new InputError("JSON body must be an object");
    return value;
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError("Request body is not valid JSON");
  }
}

export function parseJobRequest(value: Record<string, unknown>): JobRequest {
  rejectUnknownKeys(value, allowedInputKeys);
  if (value.regulated_data_ack !== true) {
    throw new InputError("regulated_data_ack must be true; the MVP accepts only public or non-sensitive data", "data_policy_ack_required");
  }
  const modelId = boundedString(value.model_id, "model_id", 1, 96);
  const maxOutputTokens = boundedInteger(value.max_output_tokens ?? 256, "max_output_tokens", 1, 2_048);
  const deadlineSeconds = boundedInteger(value.deadline_seconds ?? 14_400, "deadline_seconds", 900, 86_400);
  const requestedAssurance = boundedString(value.requested_assurance ?? "standard", "requested_assurance", 5, 16);
  if (!(["standard", "exact", "attested"] as string[]).includes(requestedAssurance)) {
    throw new InputError("requested_assurance must be standard, exact, or attested");
  }
  if (!Array.isArray(value.prompts) || value.prompts.length === 0) throw new InputError("prompts must be a non-empty array");
  const ids = new Set<string>();
  const prompts = value.prompts.map((item, index) => {
    if (!isRecord(item)) throw new InputError(`prompts[${index}] must be an object`);
    rejectUnknownKeys(item, new Set(["id", "prompt"]), `prompts[${index}]`);
    const id = boundedString(item.id, `prompts[${index}].id`, 1, 128);
    const prompt = boundedString(item.prompt, `prompts[${index}].prompt`, 1, 8_000);
    if (ids.has(id)) throw new InputError(`Duplicate prompt id: ${id}`);
    ids.add(id);
    return { id, prompt };
  });
  return { modelId, prompts, maxOutputTokens, deadlineSeconds, requestedAssurance: requestedAssurance as RequestedAssurance };
}

export function parseNodeRegistration(value: Record<string, unknown>) {
  rejectUnknownKeys(value, new Set(["name", "public_key_jwk", "gpu_model", "vram_mb", "region", "capabilities", "benchmark_tokens_per_second", "beneficial_owner_reference"]));
  const name = boundedString(value.name, "name", 3, 80);
  const gpuModel = boundedString(value.gpu_model, "gpu_model", 2, 120);
  const vramMb = boundedInteger(value.vram_mb, "vram_mb", 0, 196_608);
  const region = boundedString(value.region, "region", 2, 48);
  const benchmark = boundedNumber(value.benchmark_tokens_per_second ?? 0, "benchmark_tokens_per_second", 0, 100_000);
  if (!isRecord(value.public_key_jwk)) throw new InputError("public_key_jwk must be a JWK object");
  const jwk = value.public_key_jwk as JsonWebKey;
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || typeof jwk.x !== "string" || typeof jwk.y !== "string") {
    throw new InputError("public_key_jwk must be an EC P-256 public key");
  }
  if (!Array.isArray(value.capabilities) || value.capabilities.length === 0 || value.capabilities.length > 8) {
    throw new InputError("capabilities must be a non-empty array");
  }
  const allowed = new Set(["verico.mock.v1", "verico.batch-inference.v1", "pctr-a-v1", "pctr-s-v1"]);
  const capabilities = Array.from(new Set(value.capabilities.map((entry, index) => {
    const capability = boundedString(entry, `capabilities[${index}]`, 1, 80);
    if (!allowed.has(capability)) throw new InputError(`Unsupported capability: ${capability}`);
    return capability;
  })));
  const beneficialOwnerReference = value.beneficial_owner_reference === undefined
    ? null
    : boundedString(value.beneficial_owner_reference, "beneficial_owner_reference", 3, 128);
  return { name, gpuModel, vramMb, region, benchmarkTokensPerSecondMilli: Math.round(benchmark * 1_000), publicKeyJwk: jwk, capabilities, beneficialOwnerReference };
}

export function parseProofCommitment(value: Record<string, unknown>): { receipt: PomcReceipt; signatureBase64: string } {
  rejectUnknownKeys(value, new Set(["receipt", "signature_base64"]));
  if (!isRecord(value.receipt)) throw new InputError("receipt must be an object");
  const raw = value.receipt;
  rejectUnknownKeys(raw, new Set(["version", "protocol", "job_id", "task_id", "lease_id", "nonce", "node_id", "manifest_hash", "input_sha256", "runtime_digest", "result_root", "output_sha256", "trace_root", "trace_leaf_count", "total_compute_weight", "verification_mode", "started_at", "finished_at", "telemetry", "attestation_evidence_hash"]), "receipt");
  if (raw.version !== 2 || raw.protocol !== "pomc-v0.2") throw new InputError("receipt must use Verico POMC v0.2");
  if (!isRecord(raw.telemetry)) throw new InputError("receipt.telemetry must be an object");
  rejectUnknownKeys(raw.telemetry, new Set(["duration_ms", "gpu_seconds_milli", "input_tokens", "output_tokens", "peak_vram_mb", "runner_version"]), "receipt.telemetry");
  const verificationMode = boundedString(raw.verification_mode, "receipt.verification_mode", 8, 32);
  if (!(["trace-economic", "native-exact", "attested-sketch-exact", "fp-sketch-bounded", "refereed-exact", "zk-exact"] as string[]).includes(verificationMode)) {
    throw new InputError("receipt.verification_mode is unsupported");
  }
  const receipt: PomcReceipt = {
    version: 2,
    protocol: "pomc-v0.2",
    job_id: boundedString(raw.job_id, "receipt.job_id", 8, 128),
    task_id: boundedString(raw.task_id, "receipt.task_id", 8, 128),
    lease_id: boundedString(raw.lease_id, "receipt.lease_id", 8, 128),
    nonce: boundedString(raw.nonce, "receipt.nonce", 16, 128),
    node_id: boundedString(raw.node_id, "receipt.node_id", 8, 128),
    manifest_hash: digestString(raw.manifest_hash, "receipt.manifest_hash"),
    input_sha256: digestString(raw.input_sha256, "receipt.input_sha256"),
    runtime_digest: runtimeDigest(raw.runtime_digest),
    result_root: digestString(raw.result_root, "receipt.result_root"),
    output_sha256: digestString(raw.output_sha256, "receipt.output_sha256"),
    trace_root: digestString(raw.trace_root, "receipt.trace_root"),
    trace_leaf_count: boundedInteger(raw.trace_leaf_count, "receipt.trace_leaf_count", 1, 100_000),
    total_compute_weight: boundedInteger(raw.total_compute_weight, "receipt.total_compute_weight", 1, 2_000_000_000),
    verification_mode: verificationMode as VerificationMode,
    started_at: isoDate(raw.started_at, "receipt.started_at"),
    finished_at: isoDate(raw.finished_at, "receipt.finished_at"),
    telemetry: {
      duration_ms: boundedInteger(raw.telemetry.duration_ms, "receipt.telemetry.duration_ms", 0, 86_400_000),
      gpu_seconds_milli: boundedInteger(raw.telemetry.gpu_seconds_milli, "receipt.telemetry.gpu_seconds_milli", 0, 86_400_000),
      input_tokens: boundedInteger(raw.telemetry.input_tokens, "receipt.telemetry.input_tokens", 0, 2_000_000_000),
      output_tokens: boundedInteger(raw.telemetry.output_tokens, "receipt.telemetry.output_tokens", 0, 2_000_000_000),
      peak_vram_mb: boundedInteger(raw.telemetry.peak_vram_mb, "receipt.telemetry.peak_vram_mb", 0, 196_608),
      runner_version: boundedString(raw.telemetry.runner_version, "receipt.telemetry.runner_version", 1, 80),
    },
  };
  if (raw.attestation_evidence_hash !== undefined) {
    receipt.attestation_evidence_hash = digestString(raw.attestation_evidence_hash, "receipt.attestation_evidence_hash");
  }
  const signatureBase64 = boundedString(value.signature_base64, "signature_base64", 40, 256);
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(signatureBase64)) throw new InputError("signature_base64 is malformed");
  return { receipt, signatureBase64 };
}

export function parseProofCompletion(value: Record<string, unknown>): { outputJsonl: string; openings: TraceOpening[] } {
  rejectUnknownKeys(value, new Set(["output_jsonl", "openings"]));
  const outputJsonl = boundedString(value.output_jsonl, "output_jsonl", 1, 2_000_000);
  if (!Array.isArray(value.openings) || value.openings.length > 1_000) {
    throw new InputError("openings must be an array with at most 1,000 items");
  }
  const openings = value.openings.map((item, index) => parseOpening(item, index));
  return { outputJsonl, openings };
}

function parseOpening(value: unknown, index: number): TraceOpening {
  if (!isRecord(value)) throw new InputError(`openings[${index}] must be an object`);
  rejectUnknownKeys(value, new Set(["leaf", "path"]), `openings[${index}]`);
  if (!isRecord(value.leaf)) throw new InputError(`openings[${index}].leaf must be an object`);
  const leaf = value.leaf;
  rejectUnknownKeys(leaf, new Set(["job_id", "index", "weight", "relation", "input_sha256", "output_sha256", "input", "output"]), `openings[${index}].leaf`);
  if (!isRecord(leaf.input) || !isRecord(leaf.output)) throw new InputError(`openings[${index}] states must be objects`);
  rejectUnknownKeys(leaf.input, new Set(["id", "prompt"]), `openings[${index}].leaf.input`);
  rejectUnknownKeys(leaf.output, new Set(["id", "text"]), `openings[${index}].leaf.output`);
  if (!Array.isArray(value.path) || value.path.length > 64) throw new InputError(`openings[${index}].path is malformed`);
  const path = value.path.map((item, pathIndex) => {
    if (!isRecord(item)) throw new InputError(`openings[${index}].path[${pathIndex}] must be an object`);
    rejectUnknownKeys(item, new Set(["position", "hash"]), `openings[${index}].path[${pathIndex}]`);
    if (item.position !== "left" && item.position !== "right") throw new InputError(`openings[${index}].path[${pathIndex}].position is invalid`);
    return { position: item.position as "left" | "right", hash: digestString(item.hash, `openings[${index}].path[${pathIndex}].hash`) };
  });
  return {
    leaf: {
      job_id: boundedString(leaf.job_id, `openings[${index}].leaf.job_id`, 8, 128),
      index: boundedInteger(leaf.index, `openings[${index}].leaf.index`, 0, 99_999),
      weight: boundedInteger(leaf.weight, `openings[${index}].leaf.weight`, 1, 2_000_000_000),
      relation: boundedString(leaf.relation, `openings[${index}].leaf.relation`, 3, 80),
      input_sha256: digestString(leaf.input_sha256, `openings[${index}].leaf.input_sha256`),
      output_sha256: digestString(leaf.output_sha256, `openings[${index}].leaf.output_sha256`),
      input: {
        id: boundedString(leaf.input.id, `openings[${index}].leaf.input.id`, 1, 128),
        prompt: boundedString(leaf.input.prompt, `openings[${index}].leaf.input.prompt`, 1, 8_000),
      },
      output: {
        id: boundedString(leaf.output.id, `openings[${index}].leaf.output.id`, 1, 128),
        text: boundedString(leaf.output.text, `openings[${index}].leaf.output.text`, 0, 100_000),
      },
    },
    path,
  };
}

export function validateOutputJsonl(output: string, inputIds: string[]): void {
  const lines = output.trimEnd().split("\n");
  if (lines.length !== inputIds.length) throw new InputError("Output row count does not match input row count", "invalid_output", 422);
  const seen = new Set<string>();
  for (let index = 0; index < lines.length; index += 1) {
    let row: unknown;
    try { row = JSON.parse(lines[index]); } catch { throw new InputError(`Output line ${index + 1} is not valid JSON`, "invalid_output", 422); }
    if (!isRecord(row)) throw new InputError(`Output line ${index + 1} must be an object`, "invalid_output", 422);
    rejectUnknownKeys(row, new Set(["id", "text"]), `output line ${index + 1}`);
    const id = boundedString(row.id, `output line ${index + 1}.id`, 1, 128);
    boundedString(row.text, `output line ${index + 1}.text`, 0, 100_000);
    if (!inputIds.includes(id) || seen.has(id)) throw new InputError(`Output id is missing, duplicated, or unknown: ${id}`, "invalid_output", 422);
    seen.add(id);
  }
}

export function idempotencyKey(request: Request): string {
  const value = request.headers.get("idempotency-key") ?? "";
  if (!/^[A-Za-z0-9._:-]{8,128}$/.test(value)) throw new InputError("Idempotency-Key header is required (8–128 safe characters)", "idempotency_key_required");
  return value;
}

export function boundedString(value: unknown, name: string, min: number, max: number): string {
  if (typeof value !== "string" || value.length < min || value.length > max) throw new InputError(`${name} must be a string between ${min} and ${max} characters`);
  return value;
}

function boundedInteger(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw new InputError(`${name} must be an integer between ${min} and ${max}`);
  return value;
}

function boundedNumber(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) throw new InputError(`${name} must be a number between ${min} and ${max}`);
  return value;
}

function digestString(value: unknown, name: string): string {
  const digest = boundedString(value, name, 64, 64);
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new InputError(`${name} must be a lowercase SHA-256 hex digest`);
  return digest;
}

function runtimeDigest(value: unknown): string {
  const digest = boundedString(value, "receipt.runtime_digest", 71, 71);
  if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new InputError("receipt.runtime_digest is malformed");
  return digest;
}

function isoDate(value: unknown, name: string): string {
  const text = boundedString(value, name, 20, 40);
  const date = new Date(text);
  if (!Number.isFinite(date.getTime())) throw new InputError(`${name} must be an ISO timestamp`);
  return date.toISOString();
}

function rejectUnknownKeys(value: Record<string, unknown>, allowed: Set<string>, prefix = "request"): void {
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length > 0) throw new InputError(`${prefix} contains unsupported fields: ${unknown.join(", ")}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
