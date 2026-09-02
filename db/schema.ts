import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

const timestamps = {
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
};

export const organizations = sqliteTable("organizations", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  ...timestamps,
});

export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull().references(() => organizations.id),
  email: text("email").notNull(),
  displayName: text("display_name").notNull().default(""),
  accountType: text("account_type", { enum: ["buyer", "provider"] }).notNull().default("buyer"),
  passwordHash: text("password_hash"),
  passwordSalt: text("password_salt"),
  passwordIterations: integer("password_iterations"),
  role: text("role", { enum: ["owner", "operator", "viewer"] }).notNull().default("owner"),
  ...timestamps,
  // SQLite cannot add a column with a non-constant default to an existing table.
  // Runtime profile writes replace this migration-safe sentinel immediately.
  updatedAt: text("updated_at").notNull().default("1970-01-01T00:00:00.000Z"),
}, (table) => [uniqueIndex("users_email_uq").on(table.email), index("users_org_idx").on(table.organizationId)]);

export const authSessions = sqliteTable("auth_sessions", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id),
  tokenHash: text("token_hash").notNull(),
  expiresAt: text("expires_at").notNull(),
  lastSeenAt: text("last_seen_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  userAgentHash: text("user_agent_hash"),
  ...timestamps,
}, (table) => [
  uniqueIndex("auth_sessions_token_hash_uq").on(table.tokenHash),
  index("auth_sessions_user_idx").on(table.userId),
  index("auth_sessions_expiry_idx").on(table.expiresAt),
]);

export const apiKeys = sqliteTable("api_keys", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull().references(() => organizations.id),
  name: text("name").notNull(),
  prefix: text("prefix").notNull(),
  keyHash: text("key_hash").notNull(),
  scopes: text("scopes").notNull(),
  status: text("status", { enum: ["active", "revoked"] }).notNull().default("active"),
  lastUsedAt: text("last_used_at"),
  revokedAt: text("revoked_at"),
  ...timestamps,
}, (table) => [uniqueIndex("api_keys_hash_uq").on(table.keyHash), index("api_keys_org_idx").on(table.organizationId)]);

export const nodes = sqliteTable("nodes", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").references(() => organizations.id),
  name: text("name").notNull(),
  tokenPrefix: text("token_prefix").notNull(),
  tokenHash: text("token_hash").notNull(),
  publicKeyJwk: text("public_key_jwk").notNull(),
  status: text("status", { enum: ["probation", "active", "quarantined", "disabled"] }).notNull().default("probation"),
  desiredState: text("desired_state", { enum: ["RUNNING", "PAUSED", "STOPPED"] }).notNull().default("RUNNING"),
  observedState: text("observed_state", { enum: ["REGISTERING", "READY", "BUSY", "PAUSED", "DRAINING", "STOPPED", "OFFLINE"] }).notNull().default("OFFLINE"),
  credentialState: text("credential_state", { enum: ["ACTIVE", "CONTROL_ONLY", "REVOKED"] }).notNull().default("ACTIVE"),
  workState: text("work_state", { enum: ["IDLE", "LEASED", "DRAINING", "STOPPED"] }).notNull().default("IDLE"),
  revocationCommandId: text("revocation_command_id"),
  revocationReason: text("revocation_reason"),
  revocationRequestedAt: text("revocation_requested_at"),
  revocationAcknowledgedAt: text("revocation_acknowledged_at"),
  revokedAt: text("revoked_at"),
  controlCredentialExpiresAt: text("control_credential_expires_at"),
  auditRateBps: integer("audit_rate_bps").notNull().default(2000),
  gpuModel: text("gpu_model").notNull(),
  vramMb: integer("vram_mb").notNull(),
  region: text("region").notNull(),
  capabilitiesJson: text("capabilities_json").notNull(),
  trustTier: text("trust_tier", { enum: ["commodity", "attested", "referee"] }).notNull().default("commodity"),
  attestationStatus: text("attestation_status", { enum: ["unverified", "pending", "verified", "rejected"] }).notNull().default("unverified"),
  attestationProvider: text("attestation_provider"),
  attestationEvidenceHash: text("attestation_evidence_hash"),
  beneficialOwnerHash: text("beneficial_owner_hash"),
  reputationMilli: integer("reputation_milli").notNull().default(500),
  bondMicros: integer("bond_micros").notNull().default(0),
  unsettledExposureMicros: integer("unsettled_exposure_micros").notNull().default(0),
  maxUnsettledExposureMicros: integer("max_unsettled_exposure_micros").notNull().default(5_000_000),
  proofSuccesses: integer("proof_successes").notNull().default(0),
  proofFailures: integer("proof_failures").notNull().default(0),
  benchmarkTokensPerSecondMilli: integer("benchmark_tokens_per_second_milli").notNull().default(0),
  acceptedTasks: integer("accepted_tasks").notNull().default(0),
  failedTasks: integer("failed_tasks").notNull().default(0),
  lastSeenAt: text("last_seen_at"),
  ...timestamps,
  updatedAt: text("updated_at").notNull().default(sql`CURRENT_TIMESTAMP`),
}, (table) => [
  uniqueIndex("nodes_token_hash_uq").on(table.tokenHash),
  uniqueIndex("nodes_revocation_command_uq").on(table.revocationCommandId)
    .where(sql`${table.revocationCommandId} IS NOT NULL`),
  index("nodes_status_idx").on(table.status),
  index("nodes_org_idx").on(table.organizationId),
  index("nodes_lifecycle_idx").on(table.credentialState, table.desiredState, table.status),
  check("nodes_bond_nonnegative", sql`${table.bondMicros} >= 0`),
  check("nodes_exposure_nonnegative", sql`${table.unsettledExposureMicros} >= 0`),
]);

export const jobs = sqliteTable("jobs", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull().references(() => organizations.id),
  createdBy: text("created_by").notNull(),
  idempotencyKey: text("idempotency_key").notNull(),
  workloadKind: text("workload_kind").notNull(),
  modelId: text("model_id").notNull(),
  runtimeDigest: text("runtime_digest").notNull(),
  manifestJson: text("manifest_json").notNull().default("{}"),
  manifestHash: text("manifest_hash").notNull().default(""),
  challengeCommitment: text("challenge_commitment").notNull().default(""),
  challengeSecret: text("challenge_secret").notNull().default(""),
  requestedAssurance: text("requested_assurance", { enum: ["standard", "exact", "attested"] }).notNull().default("standard"),
  verificationMode: text("verification_mode", { enum: ["trace-economic", "native-exact", "attested-sketch-exact", "fp-sketch-bounded", "refereed-exact", "zk-exact"] }).notNull().default("trace-economic"),
  executionAssurance: text("execution_assurance", { enum: ["unverified", "trace-economic", "native-exact", "attested-sketch-exact", "fp-sketch-bounded", "refereed-exact", "zk-exact"] }).notNull().default("unverified"),
  deviceAssurance: text("device_assurance", { enum: ["unattributed", "attested"] }).notNull().default("unattributed"),
  qualityAssurance: text("quality_assurance", { enum: ["not-claimed", "predicate-passed"] }).notNull().default("not-claimed"),
  missProbabilityPpm: integer("miss_probability_ppm"),
  certificateId: text("certificate_id"),
  requiredVramMb: integer("required_vram_mb").notNull(),
  inputObjectKey: text("input_object_key").notNull(),
  inputSha256: text("input_sha256").notNull(),
  inputBytes: integer("input_bytes").notNull(),
  promptCount: integer("prompt_count").notNull(),
  maxOutputTokens: integer("max_output_tokens").notNull(),
  status: text("status", { enum: ["queued", "running", "auditing", "arbitrating", "verified", "failed", "cancelled"] }).notNull().default("queued"),
  deadlineAt: text("deadline_at").notNull(),
  estimatedCostMicros: integer("estimated_cost_micros").notNull(),
  actualCostMicros: integer("actual_cost_micros"),
  verificationStatus: text("verification_status", { enum: ["pending", "passed", "disputed", "failed"] }).notNull().default("pending"),
  outputObjectKey: text("output_object_key"),
  outputSha256: text("output_sha256"),
  outputRoot: text("output_root"),
  challengeWindowEndsAt: text("challenge_window_ends_at"),
  settledAt: text("settled_at"),
  updatedAt: text("updated_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  ...timestamps,
}, (table) => [
  uniqueIndex("jobs_org_idempotency_uq").on(table.organizationId, table.idempotencyKey),
  index("jobs_org_created_idx").on(table.organizationId, table.createdAt),
  index("jobs_status_deadline_idx").on(table.status, table.deadlineAt),
  check("jobs_estimated_cost_nonnegative", sql`${table.estimatedCostMicros} >= 0`),
]);

export const workloads = sqliteTable("workloads", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull().references(() => organizations.id),
  createdBy: text("created_by").notNull().references(() => users.id),
  idempotencyKey: text("idempotency_key").notNull(),
  workloadType: text("workload_type", { enum: ["HUGGINGFACE_BATCH_INFERENCE", "PYTHON_CONTAINER_TASK"] }).notNull(),
  workloadVersion: text("workload_version").notNull(),
  irJson: text("ir_json").notNull(),
  irHash: text("ir_hash").notNull(),
  status: text("status", { enum: ["CREATED", "VALIDATING", "PLANNING", "QUEUED", "RUNNING", "VERIFYING", "AGGREGATING", "COMPLETED", "VALIDATION_FAILED", "PLANNING_FAILED", "FAILED", "CANCELLED"] }).notNull().default("CREATED"),
  jobId: text("job_id").references(() => jobs.id),
  ...timestamps,
  updatedAt: text("updated_at").notNull().default(sql`CURRENT_TIMESTAMP`),
}, (table) => [
  uniqueIndex("workloads_org_idempotency_uq").on(table.organizationId, table.idempotencyKey),
  uniqueIndex("workloads_job_uq").on(table.jobId),
  index("workloads_org_created_idx").on(table.organizationId, table.createdAt),
  index("workloads_status_idx").on(table.status, table.updatedAt),
]);

export const vistaExecutionPlans = sqliteTable("vista_execution_plans", {
  jobId: text("job_id").primaryKey().references(() => jobs.id),
  workloadId: text("workload_id").notNull().references(() => workloads.id),
  version: integer("version").notNull().default(1),
  objective: text("objective", { enum: ["COST", "LATENCY"] }).notNull(),
  logicalInputCount: integer("logical_input_count").notNull(),
  targetVwuSeconds: integer("target_vwu_seconds").notNull(),
  physicalVwuCount: integer("physical_vwu_count").notNull(),
  supplySnapshotJson: text("supply_snapshot_json").notNull(),
  partitionSizesJson: text("partition_sizes_json").notNull(),
  estimateJson: text("estimate_json").notNull(),
  status: text("status", { enum: ["PLANNED", "ACTIVE", "REPLANNING", "COMPLETED", "FAILED", "CANCELLED"] }).notNull().default("PLANNED"),
  ...timestamps,
  updatedAt: text("updated_at").notNull().default(sql`CURRENT_TIMESTAMP`),
}, (table) => [index("vista_plan_workload_idx").on(table.workloadId), index("vista_plan_status_idx").on(table.status, table.updatedAt)]);

export const tasks = sqliteTable("tasks", {
  id: text("id").primaryKey(),
  jobId: text("job_id").notNull().references(() => jobs.id),
  role: text("role", { enum: ["primary", "audit", "arbiter"] }).notNull(),
  status: text("status", { enum: ["queued", "leased", "completed", "failed", "expired"] }).notNull().default("queued"),
  activeLeaseId: text("active_lease_id"),
  excludeNodeId: text("exclude_node_id"),
  attempt: integer("attempt").notNull().default(0),
  updatedAt: text("updated_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  ...timestamps,
}, (table) => [index("tasks_claim_idx").on(table.status, table.createdAt), index("tasks_job_idx").on(table.jobId)]);

export const leases = sqliteTable("leases", {
  id: text("id").primaryKey(),
  taskId: text("task_id").notNull().references(() => tasks.id),
  jobId: text("job_id").notNull().references(() => jobs.id),
  nodeId: text("node_id").notNull().references(() => nodes.id),
  nonce: text("nonce").notNull(),
  status: text("status", { enum: ["active", "completed", "expired", "revoked"] }).notNull().default("active"),
  generation: integer("generation").notNull().default(1),
  expiresAt: text("expires_at").notNull(),
  lastHeartbeatAt: text("last_heartbeat_at").notNull(),
  startedAt: text("started_at").notNull(),
  acceptedAt: text("accepted_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  commitmentDeadlineAt: text("commitment_deadline_at"),
  completedAt: text("completed_at"),
  ...timestamps,
}, (table) => [
  index("leases_node_status_idx").on(table.nodeId, table.status),
  uniqueIndex("leases_one_active_node_uq").on(table.nodeId).where(sql`${table.status} = 'active'`),
  index("leases_expiry_idx").on(table.status, table.expiresAt),
]);

export const receipts = sqliteTable("receipts", {
  id: text("id").primaryKey(),
  leaseId: text("lease_id").notNull().references(() => leases.id),
  jobId: text("job_id").notNull().references(() => jobs.id),
  taskId: text("task_id").notNull().references(() => tasks.id),
  nodeId: text("node_id").notNull().references(() => nodes.id),
  canonicalJson: text("canonical_json").notNull(),
  signatureBase64: text("signature_base64").notNull(),
  outputObjectKey: text("output_object_key").notNull(),
  outputSha256: text("output_sha256").notNull(),
  inputSha256: text("input_sha256").notNull(),
  runtimeDigest: text("runtime_digest").notNull(),
  manifestHash: text("manifest_hash").notNull().default(""),
  resultRoot: text("result_root").notNull().default(""),
  traceRoot: text("trace_root").notNull().default(""),
  traceLeafCount: integer("trace_leaf_count").notNull().default(0),
  totalComputeWeight: integer("total_compute_weight").notNull().default(0),
  commitmentHash: text("commitment_hash").notNull().default(""),
  challengeSeed: text("challenge_seed"),
  verificationMode: text("verification_mode").notNull().default("trace-economic"),
  attestationEvidenceHash: text("attestation_evidence_hash"),
  startedAt: text("started_at").notNull(),
  finishedAt: text("finished_at").notNull(),
  telemetryJson: text("telemetry_json").notNull(),
  verificationResult: text("verification_result", { enum: ["pending", "accepted", "rejected", "disputed"] }).notNull().default("pending"),
  ...timestamps,
}, (table) => [uniqueIndex("receipts_lease_uq").on(table.leaseId), index("receipts_job_idx").on(table.jobId)]);

/**
 * VISTA is an additive Class-A execution layer. The existing jobs table remains
 * the customer-facing aggregate and ledger reservation boundary; these tables
 * make the manifest, work-unit, attempt, lease, receipt, and machine contracts
 * explicit without changing the legacy POMC protocol.
 */
export const vistaJobManifests = sqliteTable("vista_job_manifests", {
  jobId: text("job_id").primaryKey().references(() => jobs.id),
  requesterId: text("requester_id").notNull().references(() => users.id),
  workloadType: text("workload_type", { enum: ["HUGGINGFACE_TEXT_GENERATION"] }).notNull(),
  adapterVersion: text("adapter_version").notNull(),
  displayName: text("display_name").notNull(),
  description: text("description").notNull().default(""),
  manifestJson: text("manifest_json").notNull(),
  manifestHash: text("manifest_hash").notNull(),
  status: text("status", { enum: ["QUEUED", "RUNNING", "VERIFYING", "COMPLETED", "FAILED", "CANCELLED"] }).notNull().default("QUEUED"),
  ...timestamps,
  executionStartedAt: text("execution_started_at"),
  completedAt: text("completed_at"),
}, (table) => [
  uniqueIndex("vista_manifest_hash_uq").on(table.manifestHash),
  index("vista_manifest_requester_idx").on(table.requesterId, table.createdAt),
  index("vista_manifest_status_idx").on(table.status, table.createdAt),
]);

export const vistaArtifacts = sqliteTable("vista_artifacts", {
  id: text("id").primaryKey(),
  jobId: text("job_id").references(() => jobs.id),
  organizationId: text("organization_id").notNull().references(() => organizations.id),
  artifactType: text("artifact_type", { enum: ["MODEL", "MODEL_WEIGHTS", "TOKENIZER", "DATASET", "INPUT_FILE", "CONTAINER", "ADAPTER", "CONFIG", "OUTPUT"] }).notNull(),
  sourceType: text("source_type", { enum: ["HUGGINGFACE", "DIRECT_UPLOAD", "VERICO_STORAGE", "URL", "LOCAL_CACHE"] }).notNull(),
  sourceLocation: text("source_location").notNull(),
  revision: text("revision"),
  filename: text("filename"),
  contentHash: text("content_hash").notNull(),
  sizeBytes: integer("size_bytes").notNull().default(0),
  metadataJson: text("metadata_json").notNull().default("{}"),
  objectKey: text("object_key"),
  status: text("status", { enum: ["PENDING", "READY", "REJECTED", "DELETED"] }).notNull().default("READY"),
  ...timestamps,
}, (table) => [
  index("vista_artifact_job_idx").on(table.jobId, table.artifactType),
  index("vista_artifact_owner_idx").on(table.organizationId, table.createdAt),
  index("vista_artifact_hash_idx").on(table.contentHash),
]);

export const vistaVwus = sqliteTable("vista_vwus", {
  id: text("id").primaryKey(),
  jobId: text("job_id").notNull().references(() => jobs.id),
  sequenceIndex: integer("sequence_index").notNull(),
  status: text("status", { enum: ["QUEUED", "LEASED", "RUNNING", "VERIFYING", "ACCEPTED", "FAILED", "RETRYING", "CANCELLED"] }).notNull().default("QUEUED"),
  runtimeReferenceJson: text("runtime_reference_json").notNull(),
  modelReferencesJson: text("model_references_json").notNull(),
  inputReferencesJson: text("input_references_json").notNull(),
  entrypoint: text("entrypoint").notNull(),
  argumentsJson: text("arguments_json").notNull(),
  seed: integer("seed").notNull(),
  requiredGpu: integer("required_gpu", { mode: "boolean" }).notNull().default(true),
  minimumVramMb: integer("minimum_vram_mb").notNull().default(0),
  minimumSystemRamMb: integer("minimum_system_ram_mb").notNull().default(4096),
  requiredRuntime: text("required_runtime").notNull(),
  requiredCapabilitiesJson: text("required_capabilities_json").notNull(),
  estimatedWorkUnits: integer("estimated_work_units").notNull(),
  estimatedRuntimeReferenceSeconds: integer("estimated_runtime_reference_seconds").notNull(),
  estimatedMemoryMb: integer("estimated_memory_mb").notNull(),
  verificationMode: text("verification_mode", { enum: ["DETERMINISTIC_REPLICATION"] }).notNull().default("DETERMINISTIC_REPLICATION"),
  verificationConfigJson: text("verification_config_json").notNull(),
  maximumPriceMicros: integer("maximum_price_micros").notNull(),
  attemptCount: integer("attempt_count").notNull().default(0),
  maxAttempts: integer("max_attempts").notNull().default(3),
  activeLeaseId: text("active_lease_id"),
  auditStatus: text("audit_status", { enum: ["NONE", "QUEUED", "LEASED", "PASSED", "FAILED"] }).notNull().default("NONE"),
  auditExcludeNodeId: text("audit_exclude_node_id"),
  primaryReceiptId: text("primary_receipt_id"),
  acceptedOutputReference: text("accepted_output_reference"),
  acceptedReceiptId: text("accepted_receipt_id"),
  failureReason: text("failure_reason"),
  ...timestamps,
  updatedAt: text("updated_at").notNull().default(sql`CURRENT_TIMESTAMP`),
}, (table) => [
  uniqueIndex("vista_vwu_job_sequence_uq").on(table.jobId, table.sequenceIndex),
  index("vista_vwu_queue_idx").on(table.status, table.createdAt),
  index("vista_vwu_audit_queue_idx").on(table.auditStatus, table.updatedAt),
  index("vista_vwu_job_status_idx").on(table.jobId, table.status),
  check("vista_vwu_attempts_nonnegative", sql`${table.attemptCount} >= 0`),
  check("vista_vwu_price_nonnegative", sql`${table.maximumPriceMicros} >= 0`),
]);

export const vistaVwuAttempts = sqliteTable("vista_vwu_attempts", {
  id: text("id").primaryKey(),
  vwuId: text("vwu_id").notNull().references(() => vistaVwus.id),
  nodeId: text("node_id").notNull().references(() => nodes.id),
  leaseId: text("lease_id"),
  attemptNumber: integer("attempt_number").notNull(),
  role: text("role", { enum: ["PRIMARY", "AUDIT"] }).notNull().default("PRIMARY"),
  status: text("status", { enum: ["LEASED", "RUNNING", "COMMITTED", "ACCEPTED", "REJECTED", "FAILED", "TIMED_OUT", "CANCELLED"] }).notNull().default("LEASED"),
  startedAt: text("started_at"),
  completedAt: text("completed_at"),
  receiptId: text("receipt_id"),
  failureReason: text("failure_reason"),
  predictedRuntimeSeconds: integer("predicted_runtime_seconds").notNull(),
  actualRuntimeMs: integer("actual_runtime_ms"),
  ...timestamps,
}, (table) => [
  uniqueIndex("vista_attempt_vwu_number_role_uq").on(table.vwuId, table.attemptNumber, table.role),
  index("vista_attempt_node_idx").on(table.nodeId, table.createdAt),
  index("vista_attempt_vwu_idx").on(table.vwuId, table.createdAt),
]);

export const vistaCoordinatorKeys = sqliteTable("vista_coordinator_keys", {
  id: text("id").primaryKey(),
  algorithm: text("algorithm").notNull().default("ECDSA_P256_SHA256"),
  publicJwkJson: text("public_jwk_json").notNull(),
  privateJwkJson: text("private_jwk_json").notNull(),
  status: text("status", { enum: ["ACTIVE", "RETIRED"] }).notNull().default("ACTIVE"),
  ...timestamps,
}, (table) => [index("vista_coordinator_key_status_idx").on(table.status, table.createdAt)]);

export const vistaLeases = sqliteTable("vista_leases", {
  id: text("id").primaryKey(),
  vwuId: text("vwu_id").notNull().references(() => vistaVwus.id),
  attemptId: text("attempt_id").notNull().references(() => vistaVwuAttempts.id),
  nodeId: text("node_id").notNull().references(() => nodes.id),
  manifestHash: text("manifest_hash").notNull(),
  attemptNumber: integer("attempt_number").notNull(),
  role: text("role", { enum: ["PRIMARY", "AUDIT"] }).notNull().default("PRIMARY"),
  issuedAt: text("issued_at").notNull(),
  expiresAt: text("expires_at").notNull(),
  lastHeartbeatAt: text("last_heartbeat_at").notNull(),
  executionTokenHash: text("execution_token_hash").notNull(),
  canonicalJson: text("canonical_json").notNull(),
  coordinatorKeyId: text("coordinator_key_id").notNull().references(() => vistaCoordinatorKeys.id),
  coordinatorSignatureBase64: text("coordinator_signature_base64").notNull(),
  predictedRuntimeSeconds: integer("predicted_runtime_seconds").notNull(),
  predictedStagingSeconds: integer("predicted_staging_seconds").notNull(),
  expectedAcceptedCostMicros: integer("expected_accepted_cost_micros").notNull(),
  status: text("status", { enum: ["ACTIVE", "COMPLETED", "EXPIRED", "REVOKED", "FAILED"] }).notNull().default("ACTIVE"),
  completedAt: text("completed_at"),
  ...timestamps,
}, (table) => [
  uniqueIndex("vista_lease_attempt_uq").on(table.attemptId),
  uniqueIndex("vista_lease_active_node_uq").on(table.nodeId).where(sql`${table.status} = 'ACTIVE'`),
  index("vista_lease_expiry_idx").on(table.status, table.expiresAt),
  index("vista_lease_vwu_idx").on(table.vwuId, table.status),
]);

export const vistaExecutionReceipts = sqliteTable("vista_execution_receipts", {
  id: text("id").primaryKey(),
  vwuId: text("vwu_id").notNull().references(() => vistaVwus.id),
  attemptId: text("attempt_id").notNull().references(() => vistaVwuAttempts.id),
  leaseId: text("lease_id").notNull().references(() => vistaLeases.id),
  nodeId: text("node_id").notNull().references(() => nodes.id),
  role: text("role", { enum: ["PRIMARY", "AUDIT"] }).notNull(),
  manifestHash: text("manifest_hash").notNull(),
  inputHash: text("input_hash").notNull(),
  artifactHashesJson: text("artifact_hashes_json").notNull(),
  executionConfigHash: text("execution_config_hash").notNull(),
  outputHash: text("output_hash").notNull(),
  outputObjectKey: text("output_object_key").notNull(),
  canonicalJson: text("canonical_json").notNull(),
  workerSignatureBase64: text("worker_signature_base64").notNull(),
  startedAt: text("started_at").notNull(),
  finishedAt: text("finished_at").notNull(),
  runtimeMs: integer("runtime_ms").notNull(),
  measurementsJson: text("measurements_json").notNull(),
  verificationResult: text("verification_result", { enum: ["PENDING_AUDIT", "ACCEPTED", "REJECTED"] }).notNull().default("PENDING_AUDIT"),
  rejectionReason: text("rejection_reason"),
  ...timestamps,
}, (table) => [
  uniqueIndex("vista_receipt_lease_uq").on(table.leaseId),
  index("vista_receipt_vwu_idx").on(table.vwuId, table.createdAt),
  index("vista_receipt_node_idx").on(table.nodeId, table.createdAt),
]);

export const vistaNodeProfiles = sqliteTable("vista_node_profiles", {
  nodeId: text("node_id").primaryKey().references(() => nodes.id),
  ownerUserId: text("owner_user_id").references(() => users.id),
  readinessStatus: text("readiness_status", { enum: ["CHECKING", "READY", "BUSY", "OFFLINE", "NEEDS_ATTENTION"] }).notNull().default("CHECKING"),
  availability: text("availability", { enum: ["AVAILABLE", "UNAVAILABLE", "SCHEDULED"] }).notNull().default("UNAVAILABLE"),
  operatingSystem: text("operating_system").notNull(),
  architecture: text("architecture").notNull(),
  cpuModel: text("cpu_model").notNull(),
  cpuCores: integer("cpu_cores").notNull(),
  systemRamMb: integer("system_ram_mb").notNull(),
  gpuVendor: text("gpu_vendor").notNull(),
  gpuModel: text("gpu_model").notNull(),
  gpuUuid: text("gpu_uuid"),
  gpuCount: integer("gpu_count").notNull().default(0),
  vramTotalMb: integer("vram_total_mb").notNull().default(0),
  vramAvailableMb: integer("vram_available_mb").notNull().default(0),
  driverVersion: text("driver_version"),
  acceleratorRuntimeVersion: text("accelerator_runtime_version"),
  computeCapability: text("compute_capability"),
  diskAvailableBytes: integer("disk_available_bytes").notNull(),
  networkUploadMbpsMilli: integer("network_upload_mbps_milli").notNull().default(0),
  networkDownloadMbpsMilli: integer("network_download_mbps_milli").notNull().default(0),
  latencyMs: integer("latency_ms").notNull().default(0),
  runtimeCapabilitiesJson: text("runtime_capabilities_json").notNull(),
  benchmarkProfileJson: text("benchmark_profile_json").notNull(),
  verificationCapabilitiesJson: text("verification_capabilities_json").notNull(),
  healthReportJson: text("health_report_json").notNull(),
  artifactCacheMetadataJson: text("artifact_cache_metadata_json").notNull().default("{}"),
  successfulLeases: integer("successful_leases").notNull().default(0),
  failedLeases: integer("failed_leases").notNull().default(0),
  timedOutLeases: integer("timed_out_leases").notNull().default(0),
  verificationFailures: integer("verification_failures").notNull().default(0),
  recentUptimeMilli: integer("recent_uptime_milli").notNull().default(1000),
  lastSeenAt: text("last_seen_at"),
  ...timestamps,
  updatedAt: text("updated_at").notNull().default(sql`CURRENT_TIMESTAMP`),
}, (table) => [
  index("vista_node_ready_idx").on(table.readinessStatus, table.availability, table.lastSeenAt),
  index("vista_node_owner_idx").on(table.ownerUserId),
]);

export const vistaNodePreferences = sqliteTable("vista_node_preferences", {
  nodeId: text("node_id").primaryKey().references(() => nodes.id),
  available: integer("available", { mode: "boolean" }).notNull().default(false),
  maximumVramMb: integer("maximum_vram_mb").notNull().default(0),
  scheduleJson: text("schedule_json").notNull().default("{}"),
  minimumRateMicrosPerHour: integer("minimum_rate_micros_per_hour").notNull().default(0),
  maximumDownloadBytes: integer("maximum_download_bytes").notNull().default(10_737_418_240),
  cacheLimitBytes: integer("cache_limit_bytes").notNull().default(53_687_091_200),
  ...timestamps,
  updatedAt: text("updated_at").notNull().default(sql`CURRENT_TIMESTAMP`),
}, (table) => [check("vista_node_rate_nonnegative", sql`${table.minimumRateMicrosPerHour} >= 0`)]);

export const vistaNodeCacheEntries = sqliteTable("vista_node_cache_entries", {
  id: text("id").primaryKey(),
  nodeId: text("node_id").notNull().references(() => nodes.id),
  contentHash: text("content_hash").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  artifactType: text("artifact_type").notNull(),
  source: text("source").notNull(),
  lastAccessAt: text("last_access_at").notNull(),
  ...timestamps,
}, (table) => [
  uniqueIndex("vista_node_cache_hash_uq").on(table.nodeId, table.contentHash),
  index("vista_node_cache_lru_idx").on(table.nodeId, table.lastAccessAt),
]);

export const vistaRuntimeObservations = sqliteTable("vista_runtime_observations", {
  id: text("id").primaryKey(),
  vwuId: text("vwu_id").notNull().references(() => vistaVwus.id),
  attemptId: text("attempt_id").notNull().references(() => vistaVwuAttempts.id),
  nodeId: text("node_id").notNull().references(() => nodes.id),
  predictedRuntimeSeconds: integer("predicted_runtime_seconds").notNull(),
  actualRuntimeMs: integer("actual_runtime_ms").notNull(),
  hardwareProfileJson: text("hardware_profile_json").notNull(),
  workloadMetadataJson: text("workload_metadata_json").notNull(),
  accepted: integer("accepted", { mode: "boolean" }).notNull(),
  ...timestamps,
}, (table) => [
  uniqueIndex("vista_runtime_attempt_uq").on(table.attemptId),
  index("vista_runtime_node_idx").on(table.nodeId, table.createdAt),
  index("vista_runtime_vwu_idx").on(table.vwuId, table.createdAt),
]);

export const providerInvites = sqliteTable("provider_invites", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull().references(() => organizations.id),
  createdBy: text("created_by").notNull(),
  tokenPrefix: text("token_prefix").notNull(),
  tokenHash: text("token_hash").notNull(),
  status: text("status", { enum: ["active", "used", "revoked", "expired"] }).notNull().default("active"),
  expiresAt: text("expires_at").notNull(),
  usedByNodeId: text("used_by_node_id"),
  usedAt: text("used_at"),
  ...timestamps,
}, (table) => [
  uniqueIndex("provider_invites_hash_uq").on(table.tokenHash),
  index("provider_invites_org_status_idx").on(table.organizationId, table.status),
]);

export const nodePairingSessions = sqliteTable("node_pairing_sessions", {
  id: text("id").primaryKey(),
  deviceCodeHash: text("device_code_hash").notNull(),
  userCode: text("user_code").notNull(),
  publicKeyJwkJson: text("public_key_jwk_json").notNull(),
  protocolVersion: integer("protocol_version").notNull(),
  agentVersion: text("agent_version").notNull(),
  platform: text("platform", { enum: ["windows", "linux", "macos"] }).notNull(),
  architecture: text("architecture", { enum: ["x86_64", "arm64"] }).notNull(),
  status: text("status", { enum: ["PENDING", "APPROVED", "EXCHANGED", "REGISTERED", "DENIED", "EXPIRED"] }).notNull().default("PENDING"),
  onboardingState: text("onboarding_state").notNull().default("PAIRING"),
  errorCode: text("error_code"),
  organizationId: text("organization_id").references(() => organizations.id),
  approvedBy: text("approved_by").references(() => users.id),
  providerInviteId: text("provider_invite_id").references(() => providerInvites.id),
  nodeId: text("node_id").references(() => nodes.id),
  expiresAt: text("expires_at").notNull(),
  approvedAt: text("approved_at"),
  exchangedAt: text("exchanged_at"),
  registeredAt: text("registered_at"),
  computeConsentAt: text("compute_consent_at"),
  lastReportAt: text("last_report_at"),
  ...timestamps,
  updatedAt: text("updated_at").notNull().default(sql`CURRENT_TIMESTAMP`),
}, (table) => [
  uniqueIndex("node_pairing_device_hash_uq").on(table.deviceCodeHash),
  uniqueIndex("node_pairing_user_code_uq").on(table.userCode),
  uniqueIndex("node_pairing_invite_uq").on(table.providerInviteId),
  index("node_pairing_org_status_idx").on(table.organizationId, table.status),
  index("node_pairing_expiry_idx").on(table.status, table.expiresAt),
]);

export const proofCommitments = sqliteTable("proof_commitments", {
  id: text("id").primaryKey(),
  leaseId: text("lease_id").notNull().references(() => leases.id),
  jobId: text("job_id").notNull().references(() => jobs.id),
  nodeId: text("node_id").notNull().references(() => nodes.id),
  receiptCanonicalJson: text("receipt_canonical_json").notNull(),
  receiptSignatureBase64: text("receipt_signature_base64").notNull(),
  receiptHash: text("receipt_hash").notNull(),
  traceRoot: text("trace_root").notNull(),
  resultRoot: text("result_root").notNull(),
  leafCount: integer("leaf_count").notNull(),
  totalComputeWeight: integer("total_compute_weight").notNull(),
  challengeSeed: text("challenge_seed").notNull(),
  challengeReveal: text("challenge_reveal").notNull(),
  challengeIndicesJson: text("challenge_indices_json").notNull(),
  auditSamples: integer("audit_samples").notNull(),
  status: text("status", { enum: ["challenged", "opened", "accepted", "rejected", "expired"] }).notNull().default("challenged"),
  openedAt: text("opened_at"),
  ...timestamps,
}, (table) => [
  uniqueIndex("proof_commitments_lease_uq").on(table.leaseId),
  index("proof_commitments_job_idx").on(table.jobId),
  check("proof_commitment_leaf_count_positive", sql`${table.leafCount} > 0`),
  check("proof_commitment_weight_positive", sql`${table.totalComputeWeight} > 0`),
]);

export const proofOpenings = sqliteTable("proof_openings", {
  id: text("id").primaryKey(),
  commitmentId: text("commitment_id").notNull().references(() => proofCommitments.id),
  leafIndex: integer("leaf_index").notNull(),
  openingJson: text("opening_json").notNull(),
  openingHash: text("opening_hash").notNull(),
  verdict: text("verdict", { enum: ["passed", "failed"] }).notNull(),
  failureCode: text("failure_code"),
  ...timestamps,
}, (table) => [
  uniqueIndex("proof_openings_commitment_leaf_uq").on(table.commitmentId, table.leafIndex),
]);

export const certificates = sqliteTable("certificates", {
  id: text("id").primaryKey(),
  jobId: text("job_id").notNull().references(() => jobs.id),
  organizationId: text("organization_id").notNull().references(() => organizations.id),
  version: integer("version").notNull().default(1),
  manifestHash: text("manifest_hash").notNull(),
  demandStatus: text("demand_status", { enum: ["sandbox-funded", "funded", "invalid"] }).notNull(),
  executionStatus: text("execution_status", { enum: ["unverified", "trace-economic", "native-exact", "attested-sketch-exact", "fp-sketch-bounded", "refereed-exact", "zk-exact"] }).notNull(),
  deviceStatus: text("device_status", { enum: ["unattributed", "attested"] }).notNull(),
  qualityStatus: text("quality_status", { enum: ["not-claimed", "predicate-passed"] }).notNull(),
  evidenceJson: text("evidence_json").notNull(),
  errorBoundJson: text("error_bound_json").notNull().default("{}"),
  certificateHash: text("certificate_hash").notNull(),
  status: text("status", { enum: ["provisional", "final", "revoked"] }).notNull().default("provisional"),
  finalizedAt: text("finalized_at"),
  ...timestamps,
}, (table) => [
  uniqueIndex("certificates_job_uq").on(table.jobId),
  uniqueIndex("certificates_hash_uq").on(table.certificateHash),
  index("certificates_org_idx").on(table.organizationId, table.createdAt),
]);

export const riskCases = sqliteTable("risk_cases", {
  id: text("id").primaryKey(),
  jobId: text("job_id").references(() => jobs.id),
  nodeId: text("node_id").references(() => nodes.id),
  severity: text("severity", { enum: ["low", "medium", "high", "critical"] }).notNull(),
  category: text("category").notNull(),
  status: text("status", { enum: ["open", "investigating", "resolved", "dismissed"] }).notNull().default("open"),
  summary: text("summary").notNull(),
  evidenceJson: text("evidence_json").notNull().default("{}"),
  assignedTo: text("assigned_to"),
  resolvedAt: text("resolved_at"),
  ...timestamps,
}, (table) => [index("risk_cases_status_idx").on(table.status, table.severity)]);

export const nodeReputationEvents = sqliteTable("node_reputation_events", {
  id: text("id").primaryKey(),
  nodeId: text("node_id").notNull().references(() => nodes.id),
  jobId: text("job_id").references(() => jobs.id),
  deltaMilli: integer("delta_milli").notNull(),
  reason: text("reason").notNull(),
  evidenceJson: text("evidence_json").notNull().default("{}"),
  ...timestamps,
}, (table) => [index("node_reputation_node_idx").on(table.nodeId, table.createdAt)]);

export const ledgerAccounts = sqliteTable("ledger_accounts", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id"),
  nodeId: text("node_id"),
  kind: text("kind", { enum: ["customer_available", "customer_reserved", "provider_payable", "platform_revenue", "external_clearing"] }).notNull(),
  currency: text("currency").notNull().default("USD"),
  status: text("status", { enum: ["active", "closed"] }).notNull().default("active"),
  ...timestamps,
}, (table) => [uniqueIndex("ledger_account_owner_kind_uq").on(table.organizationId, table.nodeId, table.kind), index("ledger_accounts_org_idx").on(table.organizationId)]);

export const ledgerTransactions = sqliteTable("ledger_transactions", {
  id: text("id").primaryKey(),
  referenceType: text("reference_type").notNull(),
  referenceId: text("reference_id").notNull(),
  idempotencyKey: text("idempotency_key").notNull(),
  description: text("description").notNull(),
  ...timestamps,
}, (table) => [uniqueIndex("ledger_tx_idempotency_uq").on(table.idempotencyKey), index("ledger_tx_reference_idx").on(table.referenceType, table.referenceId)]);

export const ledgerEntries = sqliteTable("ledger_entries", {
  id: text("id").primaryKey(),
  transactionId: text("transaction_id").notNull().references(() => ledgerTransactions.id),
  accountId: text("account_id").notNull().references(() => ledgerAccounts.id),
  amountMicros: integer("amount_micros").notNull(),
  ...timestamps,
}, (table) => [index("ledger_entries_tx_idx").on(table.transactionId), index("ledger_entries_account_idx").on(table.accountId), check("ledger_entry_nonzero", sql`${table.amountMicros} != 0`)]);

export const outboxEvents = sqliteTable("outbox_events", {
  id: text("id").primaryKey(),
  type: text("type").notNull(),
  aggregateId: text("aggregate_id").notNull(),
  payloadJson: text("payload_json").notNull(),
  status: text("status", { enum: ["pending", "delivered", "failed"] }).notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: text("next_attempt_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  ...timestamps,
}, (table) => [index("outbox_delivery_idx").on(table.status, table.nextAttemptAt)]);

export const auditEvents = sqliteTable("audit_events", {
  id: text("id").primaryKey(),
  actorType: text("actor_type").notNull(),
  actorId: text("actor_id").notNull(),
  action: text("action").notNull(),
  objectType: text("object_type").notNull(),
  objectId: text("object_id").notNull(),
  requestId: text("request_id").notNull(),
  metadataJson: text("metadata_json").notNull().default("{}"),
  ...timestamps,
}, (table) => [index("audit_object_idx").on(table.objectType, table.objectId), index("audit_actor_idx").on(table.actorType, table.actorId)]);

export const rateLimits = sqliteTable("rate_limits", {
  key: text("key").primaryKey(),
  count: integer("count").notNull(),
  expiresAt: text("expires_at").notNull(),
});

export const nodeReleaseCheckpoints = sqliteTable("node_release_checkpoints", {
  repository: text("repository").primaryKey(),
  indexSequence: integer("index_sequence").notNull(),
  metadataDigest: text("metadata_digest").notNull(),
  updatedAt: text("updated_at").notNull().default(sql`CURRENT_TIMESTAMP`),
}, (table) => [
  check("node_release_checkpoint_repository", sql`${table.repository} = 'verico-node'`),
  check("node_release_checkpoint_sequence", sql`${table.indexSequence} >= 1`),
  check(
    "node_release_checkpoint_digest",
    sql`length(${table.metadataDigest}) = 64 AND ${table.metadataDigest} NOT GLOB '*[^0-9a-f]*'`,
  ),
]);
