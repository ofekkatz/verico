import { canonicalJson, sha256Hex } from "./crypto";

export const POMC_PROTOCOL_VERSION = "pomc-v0.2" as const;
export const DEFAULT_TRACE_AUDIT_SAMPLES = 70;

export type RequestedAssurance = "standard" | "exact" | "attested";
export type VerificationMode =
  | "trace-economic"
  | "native-exact"
  | "attested-sketch-exact"
  | "fp-sketch-bounded"
  | "refereed-exact"
  | "zk-exact";

export type ExecutionAssurance = "unverified" | VerificationMode;
export type DeviceAssurance = "unattributed" | "attested";
export type QualityAssurance = "not-claimed" | "predicate-passed";

export type ManifestPrompt = { id: string; prompt: string };

export type VericoManifest = {
  protocol: typeof POMC_PROTOCOL_VERSION;
  workload: {
    kind: string;
    model_id: string;
    model_revision: string;
    runtime_digest: string;
    runner_version: string;
  };
  input: {
    sha256: string;
    canonical_order: string[];
    prompt_count: number;
  };
  execution: {
    dtype_profile: string;
    decoding: "greedy";
    prng: "none";
    max_output_tokens: number;
    network_allowed: false;
    output_schema: "verico.output-jsonl.v1";
  };
  trace: {
    relation: string;
    interval_weights: number[];
    weight_unit: "declared-token-work";
    merkle_encoding: "verico.merkle-sha256.v1";
  };
  verification: {
    requested_assurance: RequestedAssurance;
    mode: VerificationMode;
    audit_samples: number;
    detection_floor: number;
    challenge_derivation: "verico.challenge.v1";
    quality_predicate: "row-schema-and-id-coverage";
  };
  settlement: {
    currency: "USD";
    unit: "micros";
    challenge_window_seconds: number;
    cash_movement_enabled: false;
  };
};

export type TraceLeaf = {
  job_id: string;
  index: number;
  weight: number;
  relation: string;
  input_sha256: string;
  output_sha256: string;
  input: { id: string; prompt: string };
  output: { id: string; text: string };
};

export type MerklePathItem = { position: "left" | "right"; hash: string };
export type TraceOpening = { leaf: TraceLeaf; path: MerklePathItem[] };

export type PomcReceipt = {
  version: 2;
  protocol: typeof POMC_PROTOCOL_VERSION;
  job_id: string;
  task_id: string;
  lease_id: string;
  node_id: string;
  nonce: string;
  manifest_hash: string;
  input_sha256: string;
  runtime_digest: string;
  result_root: string;
  output_sha256: string;
  trace_root: string;
  trace_leaf_count: number;
  total_compute_weight: number;
  verification_mode: VerificationMode;
  started_at: string;
  finished_at: string;
  telemetry: {
    duration_ms: number;
    gpu_seconds_milli: number;
    input_tokens: number;
    output_tokens: number;
    peak_vram_mb: number;
    runner_version: string;
  };
  attestation_evidence_hash?: string;
};

export function verificationModeFor(workloadKind: string, requested: RequestedAssurance): VerificationMode {
  if (requested === "attested") return "attested-sketch-exact";
  if (requested === "exact") return "refereed-exact";
  if (workloadKind === "verico.mock.v1") return "trace-economic";
  return "trace-economic";
}

export function buildManifest(input: {
  workloadKind: string;
  modelId: string;
  modelRevision: string;
  runtimeDigest: string;
  inputSha256: string;
  prompts: ManifestPrompt[];
  maxOutputTokens: number;
  requestedAssurance: RequestedAssurance;
}): VericoManifest {
  const mode = verificationModeFor(input.workloadKind, input.requestedAssurance);
  const intervalWeights = input.prompts.map((prompt) => Math.max(1, prompt.prompt.length + input.maxOutputTokens * 4));
  return {
    protocol: POMC_PROTOCOL_VERSION,
    workload: {
      kind: input.workloadKind,
      model_id: input.modelId,
      model_revision: input.modelRevision,
      runtime_digest: input.runtimeDigest,
      runner_version: "verico-worker/0.2.0",
    },
    input: {
      sha256: input.inputSha256,
      canonical_order: input.prompts.map((prompt) => prompt.id),
      prompt_count: input.prompts.length,
    },
    execution: {
      dtype_profile: input.workloadKind === "verico.mock.v1" ? "exact-utf8" : "pinned-bf16-cohort",
      decoding: "greedy",
      prng: "none",
      max_output_tokens: input.maxOutputTokens,
      network_allowed: false,
      output_schema: "verico.output-jsonl.v1",
    },
    trace: {
      relation: input.workloadKind === "verico.mock.v1" ? "verico.mock.prompt.v1" : "verico.tensor-tile.v1",
      interval_weights: intervalWeights,
      weight_unit: "declared-token-work",
      merkle_encoding: "verico.merkle-sha256.v1",
    },
    verification: {
      requested_assurance: input.requestedAssurance,
      mode,
      audit_samples: mode === "trace-economic" ? DEFAULT_TRACE_AUDIT_SAMPLES : 0,
      detection_floor: 0.2,
      challenge_derivation: "verico.challenge.v1",
      quality_predicate: "row-schema-and-id-coverage",
    },
    settlement: {
      currency: "USD",
      unit: "micros",
      challenge_window_seconds: 300,
      cash_movement_enabled: false,
    },
  };
}

export async function hashManifest(manifest: VericoManifest): Promise<string> {
  return domainHash("pomc-manifest-v1", canonicalJson(manifest));
}

export async function challengeCommitment(secret: string): Promise<string> {
  return domainHash("pomc-challenge-commit-v1", secret);
}

export async function deriveChallengeSeed(secret: string, receiptHash: string): Promise<string> {
  return domainHash("pomc-challenge-v1", `${secret}\0${receiptHash}`);
}

export async function hashReceipt(receipt: PomcReceipt): Promise<string> {
  return domainHash("pomc-receipt-v1", canonicalJson(receipt));
}

export async function hashTraceLeaf(leaf: TraceLeaf): Promise<string> {
  return domainHash("pomc-trace-leaf-v1", canonicalJson(leaf));
}

export async function merkleRoot(leaves: TraceLeaf[]): Promise<string> {
  if (leaves.length === 0) throw new Error("A trace must contain at least one leaf");
  let level = await Promise.all(leaves.map(hashTraceLeaf));
  while (level.length > 1) {
    const next: string[] = [];
    for (let index = 0; index < level.length; index += 2) {
      const left = level[index];
      const right = level[index + 1] ?? left;
      next.push(await merkleNode(left, right));
    }
    level = next;
  }
  return level[0];
}

export async function verifyOpening(opening: TraceOpening, expectedRoot: string): Promise<boolean> {
  let current = await hashTraceLeaf(opening.leaf);
  for (const item of opening.path) {
    current = item.position === "left" ? await merkleNode(item.hash, current) : await merkleNode(current, item.hash);
  }
  return current === expectedRoot;
}

export async function verifyMockRelation(opening: TraceOpening): Promise<{ ok: boolean; code?: string }> {
  const { leaf } = opening;
  if (leaf.relation !== "verico.mock.prompt.v1") return { ok: false, code: "unsupported_relation" };
  if (leaf.input.id !== leaf.output.id) return { ok: false, code: "id_mismatch" };
  const inputHash = await domainHash("verico-mock-input-v1", canonicalJson(leaf.input));
  const outputHash = await domainHash("verico-mock-output-v1", canonicalJson(leaf.output));
  if (inputHash !== leaf.input_sha256 || outputHash !== leaf.output_sha256) return { ok: false, code: "state_hash_mismatch" };
  const promptDigest = await sha256Hex(leaf.input.prompt);
  if (leaf.output.text !== `mock:${promptDigest.slice(0, 32)}`) return { ok: false, code: "transition_mismatch" };
  return { ok: true };
}

export async function weightedChallengeIndices(seed: string, weights: number[], draws: number): Promise<number[]> {
  if (weights.length === 0 || weights.some((weight) => !Number.isSafeInteger(weight) || weight <= 0)) {
    throw new Error("Manifest trace weights must be positive safe integers");
  }
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  if (!Number.isSafeInteger(total)) throw new Error("Manifest trace weight total is unsafe");
  const indices: number[] = [];
  for (let draw = 0; draw < draws; draw += 1) {
    const digest = await domainHash("pomc-weighted-draw-v1", `${seed}\0${draw}`);
    let target = Number.parseInt(digest.slice(0, 13), 16) % total;
    let selected = weights.length - 1;
    for (let index = 0; index < weights.length; index += 1) {
      if (target < weights[index]) {
        selected = index;
        break;
      }
      target -= weights[index];
    }
    indices.push(selected);
  }
  return indices;
}

export function auditMissProbability(draws: number, invalidComputeFraction: number, detectionProbability = 1): number {
  if (!Number.isInteger(draws) || draws < 0) throw new Error("draws must be a non-negative integer");
  if (!(invalidComputeFraction >= 0 && invalidComputeFraction <= 1)) throw new Error("invalidComputeFraction must be in [0,1]");
  if (!(detectionProbability >= 0 && detectionProbability <= 1)) throw new Error("detectionProbability must be in [0,1]");
  return Math.pow(1 - detectionProbability * invalidComputeFraction, draws);
}

export function minimumBondMicros(input: {
  payoutMicros: number;
  honestCostMicros: number;
  cheatingCostMicros: number;
  decisiveAuditProbability: number;
}): number {
  const { payoutMicros, honestCostMicros, cheatingCostMicros, decisiveAuditProbability } = input;
  if (!Number.isSafeInteger(payoutMicros) || !Number.isSafeInteger(honestCostMicros) || !Number.isSafeInteger(cheatingCostMicros)) {
    throw new Error("Bond inputs must be integer micros");
  }
  if (!(decisiveAuditProbability > 0 && decisiveAuditProbability <= 1)) throw new Error("Audit probability must be in (0,1]");
  return Math.max(0, Math.ceil((honestCostMicros - cheatingCostMicros) / decisiveAuditProbability - payoutMicros));
}

export async function certificateHash(certificateBody: Record<string, unknown>): Promise<string> {
  return domainHash("pomc-certificate-v1", canonicalJson(certificateBody));
}

async function merkleNode(left: string, right: string): Promise<string> {
  return domainHash("pomc-merkle-node-v1", `${left}${right}`);
}

async function domainHash(domain: string, value: string): Promise<string> {
  return sha256Hex(`${domain}\0${value}`);
}
