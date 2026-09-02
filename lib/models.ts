import type { VericoEnv } from "./runtime";

export type WorkloadPolicy = {
  modelId: string;
  workloadKind: "verico.mock.v1" | "verico.batch-inference.v1";
  runtimeDigest: string;
  modelRevision: string;
  requiredVramMb: number;
  maxPrompts: number;
  enabled: boolean;
  note?: string;
};

const MOCK_DIGEST = `sha256:${"0".repeat(63)}1`;

export function resolveWorkloadPolicy(env: VericoEnv, modelId: string): WorkloadPolicy | null {
  if (modelId === "verico/mock-v1" || modelId === "prooflane/mock-v1") {
    return {
      modelId: "verico/mock-v1",
      workloadKind: "verico.mock.v1",
      runtimeDigest: MOCK_DIGEST,
      modelRevision: "deterministic-mock-1",
      requiredVramMb: 0,
      maxPrompts: 1_000,
      enabled: true,
      note: "Control-plane and worker smoke tests only; it does not perform AI inference.",
    };
  }

  if (modelId === "llama-3.1-8b-instruct") {
    const runtimeDigest = env.VLLM_RUNTIME_DIGEST ?? "";
    const modelRevision = env.LLAMA_MODEL_REVISION ?? "";
    const validDigest = /^sha256:[a-f0-9]{64}$/.test(runtimeDigest);
    const validRevision = /^[a-f0-9]{40,64}$/.test(modelRevision);
    return {
      modelId,
      workloadKind: "verico.batch-inference.v1",
      runtimeDigest,
      modelRevision,
      requiredVramMb: 16_384,
      maxPrompts: 1_000,
      enabled: validDigest && validRevision,
      note: validDigest && validRevision ? undefined : "Set pinned VLLM_RUNTIME_DIGEST and LLAMA_MODEL_REVISION before enabling real inference.",
    };
  }

  return null;
}

export const allowedInputKeys = new Set(["model_id", "prompts", "max_output_tokens", "deadline_seconds", "regulated_data_ack", "requested_assurance"]);
