export const VISTA_ADAPTER_VERSION = "vista.huggingface.text-generation/1.0.0" as const;
export const VISTA_RUNTIME_VERSION = "verico-hf-runner/1.0.0" as const;
export const LINEAR_ADAPTER_VERSION = "vista.builtin.linear-regression/1.0.0" as const;
export const LINEAR_RUNTIME_VERSION = "verico-linear-runner/1.0.0" as const;
export const PYTHON_TASK_ADAPTER_VERSION = "vista.python.map/1.0.0" as const;
export const PYTHON_TASK_RUNTIME_VERSION = "verico-python-task/1.0.0" as const;
export const PYTHON_TASK_IMAGE_DIGEST = "sha256:fd95fa221297a88e1cf49c55ec1828edd7c5a428187e67b5d1805692d11588db" as const;

export type ArtifactType =
  | "MODEL" | "MODEL_WEIGHTS" | "TOKENIZER" | "DATASET" | "INPUT_FILE"
  | "CONTAINER" | "ADAPTER" | "CONFIG" | "OUTPUT";
export type ArtifactSourceType = "HUGGINGFACE" | "DIRECT_UPLOAD" | "VERICO_STORAGE" | "URL" | "LOCAL_CACHE";

export interface ArtifactReference {
  artifact_id: string;
  artifact_type: ArtifactType;
  source_type: ArtifactSourceType;
  source_location: string;
  revision: string | null;
  filename: string | null;
  content_hash: string;
  size_bytes: number;
  metadata: Record<string, unknown>;
}

export interface RuntimeSpecification {
  backend: "VERICO_HF_RUNNER" | "VERICO_LINEAR_RUNNER" | "VERICO_PYTHON_TASK";
  version: typeof VISTA_RUNTIME_VERSION | typeof LINEAR_RUNTIME_VERSION | typeof PYTHON_TASK_RUNTIME_VERSION;
  runtime_digest: string;
  isolation: "CONTAINER_OR_CONTROLLED_SUBPROCESS" | "OCI_CONTAINER";
  network_during_execution: false;
}

export interface RandomSeedPolicy {
  mode: "FIXED_PER_VWU";
  base_seed: number;
}

export interface NumericalPolicy {
  dtype: "AUTO" | "FLOAT32" | "FLOAT16" | "BFLOAT16";
  deterministic_algorithms: true;
  quantization: "NONE";
}

export interface ResourceConstraints {
  required_gpu: boolean;
  minimum_vram_mb: number;
  minimum_system_ram_mb: number;
  required_runtime: "PYTHON_TRANSFORMERS" | "PYTHON_BUILTIN" | "PYTHON_OCI";
  required_capabilities: string[];
  maximum_artifact_download_bytes: number;
}

export interface BudgetPolicy {
  maximum_cost_micros: number;
  currency: "USD";
  settlement: "SANDBOX_ONLY";
}

export interface VerificationPolicy {
  strategy: "DETERMINISTIC_REPLICATION";
  audit_probability: number;
  high_value_job_audit_probability: number;
  new_node_audit_probability: number;
  high_value_threshold_micros: number;
  output_predicates: Array<"JSONL_SCHEMA" | "ID_ORDER" | "ROW_COUNT" | "TOKEN_LIMIT" | "FINITE_VALUES">;
  comparison: { mode: "EXACT_UTF8"; cross_gpu_tolerance_note: string };
}

export interface SecurityPolicy {
  class_a_only: true;
  requester_code_allowed: boolean;
  network_during_execution: false;
  public_data_only: true;
  immutable_model_revision_required: true;
}

export interface HuggingFaceTaskConfiguration {
  task: "text-generation";
  max_new_tokens: number;
  temperature: 0;
  top_p: 1;
  do_sample: false;
  return_full_text: false;
  prompt_field: "prompt";
  id_field: "id";
}

export interface LinearTaskConfiguration {
  task: "linear-regression";
  algorithm: "ordinary-least-squares";
  x_field: "x";
  y_field: "y";
  id_field: "id";
}

export interface PythonMapTaskConfiguration {
  task: "python-map";
  protocol: "json-row-v1";
  id_field: "id";
  bundle_hash: string;
  output_schema: Record<string, "string">;
  python_version: "3.12.10";
  cpu_cores: number;
}

export interface JobManifest {
  schema_version: 1;
  job_id: string;
  /** Logical contract binding. Absent only on manifests created before Workload IR v1. */
  workload_id?: string;
  workload_ir_hash?: string;
  requester_id: string;
  workload_type: "HUGGINGFACE_TEXT_GENERATION" | "BUILTIN_LINEAR_REGRESSION" | "PYTHON_CONTAINER_TASK";
  adapter_version: typeof VISTA_ADAPTER_VERSION | typeof LINEAR_ADAPTER_VERSION | typeof PYTHON_TASK_ADAPTER_VERSION;
  display_name: string;
  description: string;
  runtime: RuntimeSpecification;
  model_source: ArtifactReference;
  model_artifacts: ArtifactReference[];
  input_source: ArtifactReference;
  input_artifact_hashes: string[];
  output_specification: {
    format: "JSONL";
    schema: Record<string, string>;
    preserve_input_order: true;
  };
  entrypoint: "verico.huggingface.text-generation" | "verico.builtin.linear-regression.train" | "verico.python.map";
  task_configuration: HuggingFaceTaskConfiguration | LinearTaskConfiguration | PythonMapTaskConfiguration;
  random_seed_policy: RandomSeedPolicy;
  numerical_policy: NumericalPolicy;
  resource_constraints: ResourceConstraints;
  budget: BudgetPolicy;
  deadline: string | null;
  verification_policy: VerificationPolicy;
  security_policy: SecurityPolicy;
  created_at: string;
  status: "QUEUED";
}

export type VwuStatus = "QUEUED" | "LEASED" | "RUNNING" | "VERIFYING" | "ACCEPTED" | "FAILED" | "RETRYING" | "CANCELLED";

export interface VerifiableWorkUnit {
  vwu_id: string;
  job_id: string;
  sequence_index: number;
  status: VwuStatus;
  runtime_reference: RuntimeSpecification;
  model_references: ArtifactReference[];
  input_references: ArtifactReference[];
  entrypoint: JobManifest["entrypoint"];
  arguments: (HuggingFaceTaskConfiguration & { prompt_start: number; prompt_end_exclusive: number })
    | (LinearTaskConfiguration & { sample_count: number })
    | (PythonMapTaskConfiguration & { row_count: number });
  seed: number;
  required_gpu: boolean;
  minimum_vram_mb: number;
  minimum_system_ram_mb: number;
  required_runtime: string;
  required_capabilities: string[];
  estimated_work: number;
  estimated_runtime_reference_seconds: number;
  estimated_memory_usage_mb: number;
  verification_mode: "DETERMINISTIC_REPLICATION";
  verification_config: VerificationPolicy;
  maximum_price_micros: number;
  attempt_count: number;
  max_attempts: number;
  created_at: string;
  updated_at: string;
  accepted_output_reference: string | null;
  accepted_receipt_id: string | null;
}

export interface NodeHardwareProfile {
  operating_system: string;
  architecture: string;
  cpu_model: string;
  cpu_cores: number;
  system_ram_mb: number;
  gpu_vendor: string;
  gpu_model: string;
  gpu_uuid: string | null;
  gpu_count: number;
  vram_total_mb: number;
  vram_available_mb: number;
  driver_version: string | null;
  accelerator_runtime_version: string | null;
  compute_capability: string | null;
  disk_available_bytes: number;
}

export interface BenchmarkProfile {
  version: 1;
  measured_at: string;
  fp16_matmul_tflops: number | null;
  bf16_supported: boolean;
  int8_supported: boolean;
  memory_allocation_passed: boolean;
  memory_bandwidth_gbps: number | null;
  tensor_sanity_passed: boolean;
  benchmark_score: number;
}

export interface NodeHealthReport {
  version: 1;
  checked_at: string;
  overall_status: "PASS" | "FAIL";
  checks: Array<{ code: string; status: "PASS" | "FAIL" | "WARN"; message: string; remediation: string | null }>;
}

export interface NodeRegistration {
  name: string;
  public_key_jwk: JsonWebKey;
  region: string;
  hardware: NodeHardwareProfile;
  benchmark_profile: BenchmarkProfile;
  health_report: NodeHealthReport;
  runtime_capabilities: string[];
  verification_capabilities: string[];
  preferences: NodePreferences;
}

export interface NodePreferences {
  available: boolean;
  maximum_vram_mb: number;
  schedule: { timezone: string; windows: Array<{ days: number[]; start: string; end: string }> };
  minimum_rate_micros_per_hour: number;
  maximum_download_bytes: number;
  cache_limit_bytes: number;
}

export interface VistaReceipt {
  version: 1;
  protocol: "vista-receipt-v1";
  job_manifest_hash: string;
  vwu_id: string;
  lease_id: string;
  node_id: string;
  attempt: number;
  role: "PRIMARY" | "AUDIT";
  input_hash: string;
  model_artifact_hashes: string[];
  execution_configuration_hash: string;
  started_at: string;
  finished_at: string;
  output_hash: string;
  runtime_measurements: {
    duration_ms: number;
    input_tokens: number;
    output_tokens: number;
    peak_vram_mb: number;
    cache_hits: number;
    cache_misses: number;
    runner_version: string;
  };
}

export interface SignedVistaLease {
  lease: {
    version: 1;
    protocol: "vista-lease-v1";
    lease_id: string;
    vwu_id: string;
    job_id: string;
    node_id: string;
    manifest_hash: string;
    attempt: number;
    role: "PRIMARY" | "AUDIT";
    issued_at: string;
    expires_at: string;
    execution_token: string;
    predicted_runtime_seconds: number;
    manifest: JobManifest;
    vwu: VerifiableWorkUnit;
    input_jsonl: string;
    code_bundle_base64: string | null;
  };
  coordinator_key_id: string;
  coordinator_public_key_jwk: JsonWebKey;
  coordinator_signature_base64: string;
}

export interface RuntimePrediction {
  runtime_seconds: number;
  artifact_staging_seconds: number;
  confidence: "LOW" | "MEDIUM" | "HIGH";
}

export interface EligibilityDecision {
  eligible: boolean;
  reasons: string[];
}

export interface SchedulerScore {
  expected_accepted_cost_micros: number;
  compute_cost_micros: number;
  artifact_staging_cost_micros: number;
  verification_cost_micros: number;
  probability_execution_completes: number;
  probability_result_is_accepted: number;
  deadline_risk_penalty_micros: number;
  urgency_bonus_micros: number;
}
