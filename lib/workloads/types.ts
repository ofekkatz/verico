import type { ArtifactReference, NumericalPolicy } from "../vista/types";

export const WORKLOAD_IR_SCHEMA_VERSION = 1 as const;

export type WorkloadType = "HUGGINGFACE_BATCH_INFERENCE" | "PYTHON_CONTAINER_TASK" | "BUILTIN_LINEAR_REGRESSION";
export type OptimizationObjective = "COST" | "LATENCY";
export type ParallelismSemantics = "INDEPENDENT" | "STATEFUL_SINGLE_NODE" | "SYNCHRONIZED";

export interface WorkloadIdentity {
  workload_id: string;
  workload_type: WorkloadType;
  workload_version: string;
  organization_id: string;
  created_by: string;
}

export interface WorkloadCode {
  kind: "BUILTIN_ENTRYPOINT" | "OCI_CONTAINER" | "PYTHON_FUNCTION_BUNDLE";
  entrypoint: string;
  runtime: {
    name: string;
    version: string;
    digest: string | null;
    container_image: string | null;
    container_digest: string | null;
  };
  dependencies: Array<{ name: string; version: string; hash: string | null }>;
  package?: {
    format: "verico-python-function-v1";
    encoding: "base64";
    content_hash: string;
    size_bytes: number;
    content_base64: string;
    function_name: string;
    python_version: "3.12.10";
    cloudpickle_version: string;
  } | null;
}

export interface WorkloadInput {
  input_id: string;
  source: "INLINE_JSONL" | "VERICO_ARTIFACT";
  artifact_id: string | null;
  inline_jsonl: string | null;
  schema: Record<string, string>;
  count: number | null;
  content_hash: string | null;
}

export interface WorkloadOperation {
  operation_id: string;
  operation_type: "MAP";
  code: WorkloadCode;
  input_ids: string[];
  output_ids: string[];
  upstream_operation_ids: string[];
  artifacts: ArtifactReference[];
  parallelism: ParallelismSemantics;
  state: "STATELESS" | "STATEFUL";
  synchronization: "NONE" | "WORKER_TO_WORKER";
  randomness: { mode: "FIXED_PER_PARTITION"; base_seed: number };
  deterministic: boolean;
  configuration: Record<string, unknown>;
}

export interface WorkloadResources {
  gpu_required: boolean;
  minimum_vram_mb: number;
  minimum_system_ram_mb: number;
  minimum_cpu_cores: number;
  minimum_disk_bytes: number;
  required_capabilities: string[];
  dtype: NumericalPolicy["dtype"];
  preferred_hardware: string | null;
}

export interface WorkloadConstraints {
  maximum_cost_micros: number;
  deadline: string | null;
  minimum_reliability: number;
  allowed_regions: string[];
  public_data_only: boolean;
  network_during_execution: boolean;
  optimization: OptimizationObjective;
}

export interface WorkloadVerification {
  mode: "DETERMINISTIC_REPLICATION";
  reproducibility: "DETERMINISTIC";
  output_predicates: string[];
  pomc: { required: true; protocol: "vista-receipt-v1" };
}

export interface WorkloadOutput {
  output_id: string;
  schema: Record<string, string>;
  aggregation: "ORDERED_CONCATENATION";
  ordering: "STABLE_INPUT_ORDER";
  destination: "VERICO_STORAGE";
}

/**
 * The authoritative logical execution contract. It deliberately contains no
 * node IDs, provider identities, VWU sizes, leases, prices, or retry choices.
 * Those are physical decisions made by VISTA from current marketplace state.
 */
export interface WorkloadIR {
  schema_version: typeof WORKLOAD_IR_SCHEMA_VERSION;
  identity: WorkloadIdentity;
  display_name: string;
  description: string;
  graph: { operations: WorkloadOperation[] };
  inputs: WorkloadInput[];
  resources: WorkloadResources;
  constraints: WorkloadConstraints;
  verification: WorkloadVerification;
  outputs: WorkloadOutput[];
  created_at: string;
}

export type WorkloadDeclaration = Omit<WorkloadIR, "identity" | "created_at"> & {
  identity: Pick<WorkloadIdentity, "workload_type" | "workload_version">;
};

export interface PlanningNodeSnapshot {
  hardware_class: string;
  benchmark_score: number;
  minimum_rate_micros_per_hour: number;
  reliability: number;
  artifact_cached: boolean;
  eligible_nodes: number;
}

export interface VistaExecutionPlan {
  version: 1;
  workload_id: string;
  optimization: OptimizationObjective;
  logical_input_count: number;
  target_vwu_seconds: number;
  partition_sizes: number[];
  physical_vwu_count: number;
  supply_snapshot: PlanningNodeSnapshot[];
  estimate: {
    predicted_runtime_seconds: number;
    predicted_cost_micros: number;
    verification_overhead_micros: number;
    confidence: "LOW" | "MEDIUM";
  };
  planned_at: string;
}
