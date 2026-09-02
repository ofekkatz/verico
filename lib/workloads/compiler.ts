import { InputError } from "../validation";
import type { VistaSubmission } from "../vista/validation";
import type { WorkloadDeclaration, WorkloadIR } from "./types";

export function declarationFromVistaSubmission(submission: VistaSubmission, inputHash: string): WorkloadDeclaration {
  return {
    schema_version: 1,
    identity: { workload_type: "HUGGINGFACE_BATCH_INFERENCE", workload_version: "1.0" },
    display_name: submission.display_name,
    description: submission.description,
    graph: { operations: [{
      operation_id: "inference", operation_type: "MAP",
      code: {
        kind: "BUILTIN_ENTRYPOINT", entrypoint: "verico.huggingface.text-generation",
        runtime: { name: "verico-hf-runner", version: "1.0.0", digest: null, container_image: null, container_digest: null },
        dependencies: [{ name: "transformers", version: "server-pinned", hash: null }],
      },
      input_ids: ["prompts"], output_ids: ["generations"], upstream_operation_ids: [], artifacts: [],
      parallelism: "INDEPENDENT", state: "STATELESS", synchronization: "NONE",
      randomness: { mode: "FIXED_PER_PARTITION", base_seed: submission.settings.base_seed }, deterministic: true,
      configuration: {
        model: submission.model, max_new_tokens: submission.settings.max_new_tokens,
        reproducibility: submission.settings.reproducibility,
      },
    }] },
    inputs: [{
      input_id: "prompts", source: "INLINE_JSONL", artifact_id: null, inline_jsonl: submission.input_jsonl,
      schema: { id: "string", prompt: "string" }, count: null, content_hash: inputHash,
    }],
    resources: {
      gpu_required: submission.resources.required_gpu, minimum_vram_mb: submission.resources.minimum_vram_mb ?? 0,
      minimum_system_ram_mb: submission.resources.minimum_system_ram_mb, minimum_cpu_cores: 1,
      minimum_disk_bytes: 0, required_capabilities: ["vista.hf.text-generation.v1"],
      dtype: submission.settings.dtype, preferred_hardware: null,
    },
    constraints: {
      maximum_cost_micros: submission.budget.maximum_cost_micros,
      deadline: submission.deadline_seconds === null ? null : new Date(Date.now() + submission.deadline_seconds * 1_000).toISOString(),
      minimum_reliability: 0.8, allowed_regions: [], public_data_only: true,
      network_during_execution: false, optimization: "COST",
    },
    verification: {
      mode: "DETERMINISTIC_REPLICATION", reproducibility: "DETERMINISTIC",
      output_predicates: ["JSONL_SCHEMA", "ID_ORDER", "ROW_COUNT", "TOKEN_LIMIT"],
      pomc: { required: true, protocol: "vista-receipt-v1" },
    },
    outputs: [{
      output_id: "generations", schema: { id: "string", text: "string" },
      aggregation: "ORDERED_CONCATENATION", ordering: "STABLE_INPUT_ORDER", destination: "VERICO_STORAGE",
    }],
  };
}

export function vistaSubmissionFromWorkload(workload: WorkloadIR, now = Date.now()): VistaSubmission {
  const operation = workload.graph.operations[0];
  const input = workload.inputs.find((candidate) => candidate.input_id === operation.input_ids[0]);
  if (!input?.inline_jsonl) throw new InputError("The executable MVP requires inline JSONL input", "unsupported_input_source", 422);
  const model = object(operation.configuration.model, "operation.configuration.model");
  const deadlineSeconds = workload.constraints.deadline === null ? null : Math.floor((new Date(workload.constraints.deadline).getTime() - now) / 1_000);
  if (deadlineSeconds !== null && (deadlineSeconds < 900 || deadlineSeconds > 604_800)) {
    throw new InputError("The workload deadline must be 15 minutes to 7 days from submission", "invalid_deadline", 422);
  }
  return {
    workload_type: "HUGGINGFACE_TEXT_GENERATION", display_name: workload.display_name,
    description: workload.description,
    model: { repo_id: string(model.repo_id, "model.repo_id"), revision: string(model.revision, "model.revision") },
    input_jsonl: input.inline_jsonl,
    settings: {
      max_new_tokens: integer(operation.configuration.max_new_tokens, "operation.configuration.max_new_tokens", 1, 2_048),
      reproducibility: "DETERMINISTIC", base_seed: operation.randomness.base_seed, dtype: workload.resources.dtype,
    },
    resources: {
      required_gpu: workload.resources.gpu_required,
      minimum_vram_mb: workload.resources.minimum_vram_mb || null,
      minimum_system_ram_mb: workload.resources.minimum_system_ram_mb,
    },
    budget: { maximum_cost_micros: workload.constraints.maximum_cost_micros }, deadline_seconds: deadlineSeconds,
    regulated_data_ack: true,
    class_a: {
      another_live_worker: false, shared_mutable_remote_state: false, collective_communication: false,
      distributed_synchronization: false, distributed_locks: false, multi_machine_gradient_exchange: false,
      remote_activation_exchange: false, barriers: false, peer_to_peer_gpu_communication: false,
    },
  };
}

export function authoritativeWorkload(
  declaration: WorkloadDeclaration,
  identity: { workloadId: string; organizationId: string; createdBy: string; createdAt: string },
): WorkloadIR {
  return {
    ...declaration,
    identity: {
      ...declaration.identity, workload_id: identity.workloadId,
      organization_id: identity.organizationId, created_by: identity.createdBy,
    },
    created_at: identity.createdAt,
  };
}

export function declarationFromAuthoritative(workload: WorkloadIR): WorkloadDeclaration {
  const declaration = {
    ...workload,
    identity: { workload_type: workload.identity.workload_type, workload_version: workload.identity.workload_version },
  } as WorkloadDeclaration & { created_at?: string };
  delete declaration.created_at;
  return declaration;
}

function object(value: unknown, name: string): Record<string, unknown> { if (!value || typeof value !== "object" || Array.isArray(value)) throw new InputError(`${name} must be an object`); return value as Record<string, unknown>; }
function string(value: unknown, name: string): string { if (typeof value !== "string" || !value) throw new InputError(`${name} must be a string`); return value; }
function integer(value: unknown, name: string, minimum: number, maximum: number): number { if (!Number.isSafeInteger(value) || Number(value) < minimum || Number(value) > maximum) throw new InputError(`${name} is outside its allowed range`); return Number(value); }
