import { canonicalJson, randomId, sha256Hex } from "../crypto";
import { InputError } from "../validation";
import type { ResolvedHuggingFaceModel } from "./huggingface";
import type {
  ArtifactReference, HuggingFaceTaskConfiguration, JobManifest, LinearTaskConfiguration,
  PythonMapTaskConfiguration,
  VerifiableWorkUnit,
} from "./types";
import type { VistaPrompt, VistaSubmission } from "./validation";

export interface SubmissionInspection {
  class_a_compatible: true;
  row_count: number;
  input_size_bytes: number;
  detected_schema: { id: "string"; prompt: "string" };
  estimated_vwus: number;
  target_vwu_seconds: { minimum: 30; maximum: 60 };
  estimated_model_size_bytes: number;
  estimated_vram_mb: number;
}

export interface PartitionedWorkUnit {
  vwu: VerifiableWorkUnit;
  input_jsonl: string;
  input_hash: string;
  input_reference: ArtifactReference;
  prompt_ids: string[];
}

export interface PartitioningGuidance {
  /** Physical shard sizes chosen by VISTA from live server-side supply. */
  partitionSizes: number[];
}

export interface WorkloadAdapter {
  readonly workloadType: JobManifest["workload_type"];
  readonly version: JobManifest["adapter_version"];
  validateSubmission(submission: VistaSubmission, prompts: VistaPrompt[]): void;
  inspect(submission: VistaSubmission, prompts: VistaPrompt[], model: ResolvedHuggingFaceModel): SubmissionInspection;
  isClassACompatible(): true;
  estimateRequirements(submission: VistaSubmission, model: ResolvedHuggingFaceModel): JobManifest["resource_constraints"];
  partition(manifest: JobManifest, prompts: VistaPrompt[], inputPrefix: string, guidance?: PartitioningGuidance): Promise<PartitionedWorkUnit[]>;
  buildExecutionSpec(vwu: VerifiableWorkUnit): Record<string, unknown>;
  aggregate(parts: Array<{ sequence_index: number; output_jsonl: string }>): string;
  verifyOutputSchema(outputJsonl: string, expectedIds: string[], maximumOutputTokens: number): void;
}

export class HuggingFaceInferenceAdapter implements WorkloadAdapter {
  readonly workloadType = "HUGGINGFACE_TEXT_GENERATION" as const;
  readonly version = "vista.huggingface.text-generation/1.0.0" as const;

  validateSubmission(submission: VistaSubmission, prompts: VistaPrompt[]): void {
    if (submission.workload_type !== this.workloadType) throw new InputError("The selected adapter cannot execute this workload");
    if (prompts.length === 0) throw new InputError("At least one independent prompt is required");
    if (submission.settings.reproducibility !== "DETERMINISTIC") {
      throw new InputError("VISTA MVP requires deterministic generation so results can be independently audited");
    }
  }

  inspect(submission: VistaSubmission, prompts: VistaPrompt[], model: ResolvedHuggingFaceModel): SubmissionInspection {
    this.validateSubmission(submission, prompts);
    const batchSize = chooseLogicalBatchSize(submission.settings.max_new_tokens);
    return {
      class_a_compatible: true,
      row_count: prompts.length,
      input_size_bytes: new TextEncoder().encode(submission.input_jsonl).byteLength,
      detected_schema: { id: "string", prompt: "string" },
      estimated_vwus: Math.ceil(prompts.length / batchSize),
      target_vwu_seconds: { minimum: 30, maximum: 60 },
      estimated_model_size_bytes: model.estimated_size_bytes,
      estimated_vram_mb: submission.resources.minimum_vram_mb ?? model.estimated_vram_mb,
    };
  }

  isClassACompatible(): true { return true; }

  estimateRequirements(submission: VistaSubmission, model: ResolvedHuggingFaceModel): JobManifest["resource_constraints"] {
    const minimumVram = submission.resources.required_gpu
      ? Math.max(512, submission.resources.minimum_vram_mb ?? model.estimated_vram_mb)
      : 0;
    return {
      required_gpu: submission.resources.required_gpu,
      minimum_vram_mb: minimumVram,
      minimum_system_ram_mb: Math.max(submission.resources.minimum_system_ram_mb, Math.ceil(model.estimated_size_bytes / 1_048_576 * 1.2) + 2_048),
      required_runtime: "PYTHON_TRANSFORMERS",
      required_capabilities: ["vista.hf.text-generation.v1", "vista.receipt.p256.v1"],
      maximum_artifact_download_bytes: Math.max(model.estimated_size_bytes + 536_870_912, model.estimated_size_bytes * 2),
    };
  }

  async partition(manifest: JobManifest, prompts: VistaPrompt[], inputPrefix: string, guidance?: PartitioningGuidance): Promise<PartitionedWorkUnit[]> {
    if (manifest.task_configuration.task !== "text-generation") throw new InputError("Inference manifest has the wrong task configuration");
    const taskConfiguration: HuggingFaceTaskConfiguration = manifest.task_configuration;
    const fallbackBatchSize = chooseLogicalBatchSize(taskConfiguration.max_new_tokens);
    const requestedSizes = guidance?.partitionSizes ?? Array.from(
      { length: Math.ceil(prompts.length / fallbackBatchSize) },
      () => fallbackBatchSize,
    );
    const shards: Array<{ start: number; rows: VistaPrompt[] }> = [];
    let offset = 0;
    for (const requested of requestedSizes) {
      if (offset >= prompts.length) break;
      if (!Number.isSafeInteger(requested) || requested < 1) throw new InputError("VISTA produced an invalid physical partition size");
      const rows = prompts.slice(offset, offset + requested);
      shards.push({ start: offset, rows });
      offset += rows.length;
    }
    if (offset !== prompts.length) throw new InputError("VISTA physical partition plan does not cover every logical input");
    const count = shards.length;
    if (manifest.budget.maximum_cost_micros < count) throw new InputError("The budget is too small for the estimated number of work units");
    const createdAt = manifest.created_at;
    let remainingBudget = manifest.budget.maximum_cost_micros;
    const output: PartitionedWorkUnit[] = [];
    for (let sequence = 0; sequence < count; sequence += 1) {
      const start = shards[sequence].start;
      const shard = shards[sequence].rows;
      const inputJsonl = `${shard.map((prompt) => JSON.stringify(prompt)).join("\n")}\n`;
      const inputHash = await sha256Hex(inputJsonl);
      const vwuId = randomId("vwu");
      const inputReference: ArtifactReference = {
        artifact_id: randomId("artifact"),
        artifact_type: "INPUT_FILE",
        source_type: "VERICO_STORAGE",
        source_location: `${inputPrefix}/${vwuId}.jsonl`,
        revision: null,
        filename: `${String(sequence).padStart(6, "0")}.jsonl`,
        content_hash: inputHash,
        size_bytes: new TextEncoder().encode(inputJsonl).byteLength,
        metadata: { sequence_index: sequence, prompt_start: start, prompt_end_exclusive: start + shard.length, row_count: shard.length },
      };
      const proportional = sequence === count - 1
        ? remainingBudget
        : Math.max(1, Math.floor(manifest.budget.maximum_cost_micros * shard.length / prompts.length));
      remainingBudget -= proportional;
      const estimatedRuntime = Math.max(5, Math.ceil(shard.length * taskConfiguration.max_new_tokens / 20));
      const vwu: VerifiableWorkUnit = {
        vwu_id: vwuId,
        job_id: manifest.job_id,
        sequence_index: sequence,
        status: "QUEUED",
        runtime_reference: manifest.runtime,
        model_references: [manifest.model_source, ...manifest.model_artifacts],
        input_references: [inputReference],
        entrypoint: manifest.entrypoint,
        arguments: {
          ...taskConfiguration,
          prompt_start: start,
          prompt_end_exclusive: start + shard.length,
        },
        seed: (manifest.random_seed_policy.base_seed + sequence) % 2_147_483_647,
        required_gpu: manifest.resource_constraints.required_gpu,
        minimum_vram_mb: manifest.resource_constraints.minimum_vram_mb,
        minimum_system_ram_mb: manifest.resource_constraints.minimum_system_ram_mb,
        required_runtime: manifest.resource_constraints.required_runtime,
        required_capabilities: manifest.resource_constraints.required_capabilities,
        estimated_work: shard.reduce((sum, row) => sum + row.prompt.length + taskConfiguration.max_new_tokens, 0),
        estimated_runtime_reference_seconds: estimatedRuntime,
        estimated_memory_usage_mb: manifest.resource_constraints.minimum_vram_mb,
        verification_mode: "DETERMINISTIC_REPLICATION",
        verification_config: manifest.verification_policy,
        maximum_price_micros: proportional,
        attempt_count: 0,
        max_attempts: 3,
        created_at: createdAt,
        updated_at: createdAt,
        accepted_output_reference: null,
        accepted_receipt_id: null,
      };
      output.push({ vwu, input_jsonl: inputJsonl, input_hash: inputHash, input_reference: inputReference, prompt_ids: shard.map((row) => row.id) });
    }
    return output;
  }

  buildExecutionSpec(vwu: VerifiableWorkUnit): Record<string, unknown> {
    return {
      entrypoint: vwu.entrypoint,
      arguments: vwu.arguments,
      seed: vwu.seed,
      runtime: vwu.runtime_reference,
      network_allowed_during_execution: false,
      requester_code_allowed: false,
    };
  }

  aggregate(parts: Array<{ sequence_index: number; output_jsonl: string }>): string {
    const ordered = [...parts].sort((left, right) => left.sequence_index - right.sequence_index);
    return `${ordered.flatMap((part) => part.output_jsonl.trimEnd().split("\n")).join("\n")}\n`;
  }

  verifyOutputSchema(outputJsonl: string, expectedIds: string[], maximumOutputTokens: number): void {
    const lines = outputJsonl.replace(/\r\n/g, "\n").trimEnd().split("\n");
    if (lines.length !== expectedIds.length) throw new InputError("Output row count does not match this work unit", "invalid_output", 422);
    lines.forEach((line, index) => {
      let value: unknown;
      try { value = JSON.parse(line); } catch { throw new InputError(`Output line ${index + 1} is not valid JSON`, "invalid_output", 422); }
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new InputError(`Output line ${index + 1} must be an object`, "invalid_output", 422);
      const row = value as Record<string, unknown>;
      if (Object.keys(row).sort().join(",") !== "id,text" || row.id !== expectedIds[index] || typeof row.text !== "string") {
        throw new InputError(`Output line ${index + 1} does not match the required id/text schema and order`, "invalid_output", 422);
      }
      if (row.text.length > maximumOutputTokens * 20) throw new InputError(`Output line ${index + 1} exceeds the configured output limit`, "invalid_output", 422);
      if (row.text.includes("\u0000")) throw new InputError(`Output line ${index + 1} contains invalid control data`, "invalid_output", 422);
    });
  }
}

export interface LinearSample { id: string; x: string; y: string }

const LINEAR_DECIMAL = /^-?(?:0|[1-9]\d{0,12})(?:\.\d{1,12})?$/;

export function parseLinearJsonl(inputJsonl: string): LinearSample[] {
  const lines = inputJsonl.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines.length < 2 || lines.length > 100_000) throw new InputError("Linear regression requires 2-100000 samples");
  const ids = new Set<string>();
  return lines.map((line, index) => {
    let value: unknown;
    try { value = JSON.parse(line); } catch { throw new InputError(`Linear input line ${index + 1} is not valid JSON`); }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new InputError(`Linear input line ${index + 1} must be an object`);
    const row = value as Record<string, unknown>;
    if (Object.keys(row).sort().join(",") !== "id,x,y" || typeof row.id !== "string"
      || typeof row.x !== "string" || typeof row.y !== "string") {
      throw new InputError(`Linear input line ${index + 1} must contain string id, x, and y fields`);
    }
    if (!row.id || ids.has(row.id)) throw new InputError("Linear input IDs must be unique non-empty strings");
    ids.add(row.id);
    if (!LINEAR_DECIMAL.test(row.x) || !LINEAR_DECIMAL.test(row.y)
      || Math.abs(Number(row.x)) > 1_000_000_000_000 || Math.abs(Number(row.y)) > 1_000_000_000_000) {
      throw new InputError("Linear x and y fields must be bounded fixed-point decimal strings");
    }
    return { id: row.id, x: row.x, y: row.y };
  });
}

export class LinearRegressionAdapter {
  readonly workloadType = "BUILTIN_LINEAR_REGRESSION" as const;
  readonly version = "vista.builtin.linear-regression/1.0.0" as const;

  async partition(
    manifest: JobManifest, samples: LinearSample[], inputPrefix: string,
  ): Promise<PartitionedWorkUnit[]> {
    if (manifest.task_configuration.task !== "linear-regression") {
      throw new InputError("Linear manifest has the wrong task configuration");
    }
    const taskConfiguration: LinearTaskConfiguration = manifest.task_configuration;
    const inputJsonl = `${samples.map((sample) => JSON.stringify(sample)).join("\n")}\n`;
    const inputHash = await sha256Hex(inputJsonl);
    const vwuId = randomId("vwu");
    const inputReference: ArtifactReference = {
      artifact_id: randomId("artifact"), artifact_type: "INPUT_FILE", source_type: "VERICO_STORAGE",
      source_location: `${inputPrefix}/${vwuId}.jsonl`, revision: null, filename: "training-data.jsonl",
      content_hash: inputHash, size_bytes: new TextEncoder().encode(inputJsonl).byteLength,
      metadata: { row_count: samples.length, schema: { id: "string", x: "string", y: "string" } },
    };
    const vwu: VerifiableWorkUnit = {
      vwu_id: vwuId, job_id: manifest.job_id, sequence_index: 0, status: "QUEUED",
      runtime_reference: manifest.runtime, model_references: [manifest.model_source],
      input_references: [inputReference], entrypoint: "verico.builtin.linear-regression.train",
      arguments: { ...taskConfiguration, sample_count: samples.length },
      seed: manifest.random_seed_policy.base_seed, required_gpu: false, minimum_vram_mb: 0,
      minimum_system_ram_mb: manifest.resource_constraints.minimum_system_ram_mb,
      required_runtime: manifest.resource_constraints.required_runtime,
      required_capabilities: manifest.resource_constraints.required_capabilities,
      estimated_work: samples.length, estimated_runtime_reference_seconds: 5,
      estimated_memory_usage_mb: 64, verification_mode: "DETERMINISTIC_REPLICATION",
      verification_config: manifest.verification_policy,
      maximum_price_micros: manifest.budget.maximum_cost_micros, attempt_count: 0, max_attempts: 3,
      created_at: manifest.created_at, updated_at: manifest.created_at,
      accepted_output_reference: null, accepted_receipt_id: null,
    };
    return [{
      vwu, input_jsonl: inputJsonl, input_hash: inputHash, input_reference: inputReference,
      prompt_ids: samples.map((sample) => sample.id),
    }];
  }

  verifyOutputSchema(outputJsonl: string, expectedSamples: number): void {
    const lines = outputJsonl.replace(/\r\n/g, "\n").trimEnd().split("\n");
    if (lines.length !== 1) throw new InputError("Linear training must return exactly one model row", "invalid_output", 422);
    let value: unknown;
    try { value = JSON.parse(lines[0]); } catch { throw new InputError("Linear model output is not valid JSON", "invalid_output", 422); }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new InputError("Linear model output must be an object", "invalid_output", 422);
    const row = value as Record<string, unknown>;
    if (Object.keys(row).sort().join(",") !== "id,intercept,mse,samples,slope"
      || row.id !== "linear-model" || typeof row.slope !== "string" || typeof row.intercept !== "string"
      || typeof row.mse !== "string" || row.samples !== expectedSamples
      || !Number.isFinite(Number(row.slope)) || !Number.isFinite(Number(row.intercept))
      || !Number.isFinite(Number(row.mse))) {
      throw new InputError("Linear model output failed its signed schema", "invalid_output", 422);
    }
  }
}

export type PythonTaskRow = Record<string, string> & { id: string };

export function parsePythonTaskJsonl(inputJsonl: string): PythonTaskRow[] {
  const lines = inputJsonl.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines.length < 1 || lines.length > 100_000) throw new InputError("Dynamic Python requires 1-100000 input rows");
  const ids = new Set<string>();
  let expectedKeys: string | null = null;
  return lines.map((line, index) => {
    let value: unknown;
    try { value = JSON.parse(line); } catch { throw new InputError(`Python task input line ${index + 1} is not valid JSON`); }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new InputError(`Python task input line ${index + 1} must be an object`);
    const row = value as Record<string, unknown>;
    const keys = Object.keys(row).sort().join(",");
    if (!keys.split(",").includes("id") || Object.values(row).some((item) => typeof item !== "string")) {
      throw new InputError(`Python task input line ${index + 1} must contain an id and string values only`);
    }
    if (expectedKeys === null) expectedKeys = keys;
    if (keys !== expectedKeys) throw new InputError("Dynamic Python input rows must use one consistent schema");
    if (!row.id || ids.has(row.id as string)) throw new InputError("Dynamic Python input IDs must be unique non-empty strings");
    ids.add(row.id as string);
    return row as PythonTaskRow;
  });
}

export class PythonTaskAdapter {
  readonly workloadType = "PYTHON_CONTAINER_TASK" as const;
  readonly version = "vista.python.map/1.0.0" as const;

  async partition(manifest: JobManifest, rows: PythonTaskRow[], inputPrefix: string): Promise<PartitionedWorkUnit[]> {
    if (manifest.task_configuration.task !== "python-map") throw new InputError("Python manifest has the wrong task configuration");
    const taskConfiguration: PythonMapTaskConfiguration = manifest.task_configuration;
    const inputJsonl = `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
    const inputHash = await sha256Hex(inputJsonl);
    const vwuId = randomId("vwu");
    const inputReference: ArtifactReference = {
      artifact_id: randomId("artifact"), artifact_type: "INPUT_FILE", source_type: "VERICO_STORAGE",
      source_location: `${inputPrefix}/${vwuId}.jsonl`, revision: null, filename: "task-input.jsonl",
      content_hash: inputHash, size_bytes: new TextEncoder().encode(inputJsonl).byteLength,
      metadata: { row_count: rows.length, schema: Object.fromEntries(Object.keys(rows[0]).map((key) => [key, "string"])) },
    };
    const vwu: VerifiableWorkUnit = {
      vwu_id: vwuId, job_id: manifest.job_id, sequence_index: 0, status: "QUEUED",
      runtime_reference: manifest.runtime, model_references: [manifest.model_source], input_references: [inputReference],
      entrypoint: "verico.python.map", arguments: { ...taskConfiguration, row_count: rows.length },
      seed: manifest.random_seed_policy.base_seed, required_gpu: false, minimum_vram_mb: 0,
      minimum_system_ram_mb: manifest.resource_constraints.minimum_system_ram_mb,
      required_runtime: manifest.resource_constraints.required_runtime,
      required_capabilities: manifest.resource_constraints.required_capabilities,
      estimated_work: rows.length, estimated_runtime_reference_seconds: Math.max(5, Math.ceil(rows.length / 100)),
      estimated_memory_usage_mb: manifest.resource_constraints.minimum_system_ram_mb,
      verification_mode: "DETERMINISTIC_REPLICATION", verification_config: manifest.verification_policy,
      maximum_price_micros: manifest.budget.maximum_cost_micros, attempt_count: 0, max_attempts: 3,
      created_at: manifest.created_at, updated_at: manifest.created_at,
      accepted_output_reference: null, accepted_receipt_id: null,
    };
    return [{ vwu, input_jsonl: inputJsonl, input_hash: inputHash, input_reference: inputReference, prompt_ids: rows.map((row) => row.id) }];
  }

  verifyOutputSchema(outputJsonl: string, expectedIds: string[], schema: Record<string, string>): void {
    const lines = outputJsonl.replace(/\r\n/g, "\n").trimEnd().split("\n");
    if (lines.length !== expectedIds.length) throw new InputError("Python task output row count does not match its input", "invalid_output", 422);
    const expectedKeys = Object.keys(schema).sort().join(",");
    lines.forEach((line, index) => {
      let value: unknown;
      try { value = JSON.parse(line); } catch { throw new InputError(`Python task output line ${index + 1} is not valid JSON`, "invalid_output", 422); }
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new InputError("Python task output must contain objects", "invalid_output", 422);
      const row = value as Record<string, unknown>;
      if (Object.keys(row).sort().join(",") !== expectedKeys || row.id !== expectedIds[index]
        || Object.values(row).some((item) => typeof item !== "string")) {
        throw new InputError(`Python task output line ${index + 1} failed its declared schema or input order`, "invalid_output", 422);
      }
    });
  }
}

export function executionConfigurationHashInput(manifest: JobManifest, vwu: VerifiableWorkUnit): string {
  return canonicalJson({
    runtime: manifest.runtime,
    entrypoint: vwu.entrypoint,
    arguments: vwu.arguments,
    seed: vwu.seed,
    numerical_policy: manifest.numerical_policy,
  });
}

function chooseLogicalBatchSize(maxNewTokens: number): number {
  const estimatedSecondsPerPrompt = Math.max(1, maxNewTokens / 20);
  // RESEARCH: Adaptive VWU sizing should eventually optimize scheduling
  // overhead, batching efficiency, retry cost, verification cost, and
  // heterogeneous provider performance using empirical runtime data.
  return Math.max(1, Math.min(32, Math.floor(45 / estimatedSecondsPerPrompt)));
}
