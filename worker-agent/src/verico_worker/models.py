from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field


VerificationMode = Literal[
    "trace-economic",
    "native-exact",
    "attested-sketch-exact",
    "fp-sketch-bounded",
    "refereed-exact",
    "zk-exact",
]


class Lease(BaseModel):
    model_config = ConfigDict(extra="forbid")

    lease_id: str
    node_id: str
    task_id: str
    role: Literal["primary", "audit", "arbiter"]
    job_id: str
    nonce: str
    generation: int
    expires_at: str
    model_id: str
    workload_kind: Literal["verico.mock.v1", "verico.batch-inference.v1"]
    runtime_digest: str
    input_sha256: str
    input_jsonl: str
    max_output_tokens: int = Field(ge=1, le=2048)
    deadline_at: str
    manifest_hash: str
    manifest: dict[str, Any]
    challenge_commitment: str
    verification_mode: VerificationMode
    receipt_version: Literal[2]
    protocol: Literal["pomc-v0.2"]
    network_allowed: Literal[False]


class LeaseEnvelope(BaseModel):
    model_config = ConfigDict(extra="forbid")
    lease: Lease


class TraceLeaf(BaseModel):
    model_config = ConfigDict(extra="forbid")

    job_id: str
    index: int = Field(ge=0)
    weight: int = Field(gt=0)
    relation: str
    input_sha256: str
    output_sha256: str
    input: dict[str, str]
    output: dict[str, str]


class MerklePathItem(BaseModel):
    model_config = ConfigDict(extra="forbid")
    position: Literal["left", "right"]
    hash: str


class TraceOpening(BaseModel):
    model_config = ConfigDict(extra="forbid")
    leaf: TraceLeaf
    path: list[MerklePathItem]


class ExecutionResult(BaseModel):
    output_jsonl: str
    telemetry: dict[str, Any]
    trace_leaves: list[TraceLeaf]


class VistaArtifactReference(BaseModel):
    model_config = ConfigDict(extra="forbid")

    artifact_id: str
    artifact_type: Literal["MODEL", "MODEL_WEIGHTS", "TOKENIZER", "DATASET", "INPUT_FILE", "CONTAINER", "ADAPTER", "CONFIG", "OUTPUT"]
    source_type: Literal["HUGGINGFACE", "DIRECT_UPLOAD", "VERICO_STORAGE", "URL", "LOCAL_CACHE"]
    source_location: str
    revision: str | None
    filename: str | None
    content_hash: str
    size_bytes: int = Field(ge=0)
    metadata: dict[str, Any]


class VistaRuntimeSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")

    backend: Literal["VERICO_HF_RUNNER", "VERICO_LINEAR_RUNNER", "VERICO_PYTHON_TASK"]
    version: Literal["verico-hf-runner/1.0.0", "verico-linear-runner/1.0.0", "verico-python-task/1.0.0"]
    runtime_digest: str
    isolation: Literal["CONTAINER_OR_CONTROLLED_SUBPROCESS", "OCI_CONTAINER"]
    network_during_execution: Literal[False]


class VistaTaskConfiguration(BaseModel):
    model_config = ConfigDict(extra="forbid")

    task: Literal["text-generation"]
    max_new_tokens: int = Field(ge=1, le=2048)
    temperature: Literal[0]
    top_p: Literal[1]
    do_sample: Literal[False]
    return_full_text: Literal[False]
    prompt_field: Literal["prompt"]
    id_field: Literal["id"]


class LinearTaskConfiguration(BaseModel):
    model_config = ConfigDict(extra="forbid")

    task: Literal["linear-regression"]
    algorithm: Literal["ordinary-least-squares"]
    x_field: Literal["x"]
    y_field: Literal["y"]
    id_field: Literal["id"]


class PythonMapTaskConfiguration(BaseModel):
    model_config = ConfigDict(extra="forbid")

    task: Literal["python-map"]
    protocol: Literal["json-row-v1"]
    id_field: Literal["id"]
    bundle_hash: str
    output_schema: dict[str, Literal["string"]]
    python_version: Literal["3.12.10"]
    cpu_cores: int = Field(ge=1, le=1024)


class VistaManifest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    schema_version: Literal[1]
    job_id: str
    workload_id: str | None = None
    workload_ir_hash: str | None = None
    requester_id: str
    workload_type: Literal["HUGGINGFACE_TEXT_GENERATION", "BUILTIN_LINEAR_REGRESSION", "PYTHON_CONTAINER_TASK"]
    adapter_version: Literal[
        "vista.huggingface.text-generation/1.0.0", "vista.builtin.linear-regression/1.0.0", "vista.python.map/1.0.0",
    ]
    display_name: str
    description: str
    runtime: VistaRuntimeSpec
    model_source: VistaArtifactReference
    model_artifacts: list[VistaArtifactReference]
    input_source: VistaArtifactReference
    input_artifact_hashes: list[str]
    output_specification: dict[str, Any]
    entrypoint: Literal["verico.huggingface.text-generation", "verico.builtin.linear-regression.train", "verico.python.map"]
    task_configuration: VistaTaskConfiguration | LinearTaskConfiguration | PythonMapTaskConfiguration
    random_seed_policy: dict[str, Any]
    numerical_policy: dict[str, Any]
    resource_constraints: dict[str, Any]
    budget: dict[str, Any]
    deadline: str | None
    verification_policy: dict[str, Any]
    security_policy: dict[str, Any]
    created_at: str
    status: Literal["QUEUED"]


class VistaVwuArguments(VistaTaskConfiguration):
    prompt_start: int = Field(ge=0)
    prompt_end_exclusive: int = Field(gt=0)


class LinearVwuArguments(LinearTaskConfiguration):
    sample_count: int = Field(ge=2, le=100_000)


class PythonMapVwuArguments(PythonMapTaskConfiguration):
    row_count: int = Field(ge=1, le=100_000)


class VistaVwu(BaseModel):
    model_config = ConfigDict(extra="forbid")

    vwu_id: str
    job_id: str
    sequence_index: int = Field(ge=0)
    status: Literal["QUEUED", "LEASED", "RUNNING", "VERIFYING", "ACCEPTED", "FAILED", "RETRYING", "CANCELLED"]
    runtime_reference: VistaRuntimeSpec
    model_references: list[VistaArtifactReference]
    input_references: list[VistaArtifactReference]
    entrypoint: Literal["verico.huggingface.text-generation", "verico.builtin.linear-regression.train", "verico.python.map"]
    arguments: VistaVwuArguments | LinearVwuArguments | PythonMapVwuArguments
    seed: int = Field(ge=0)
    required_gpu: bool
    minimum_vram_mb: int = Field(ge=0)
    minimum_system_ram_mb: int = Field(ge=0)
    required_runtime: Literal["PYTHON_TRANSFORMERS", "PYTHON_BUILTIN", "PYTHON_OCI"]
    required_capabilities: list[str]
    estimated_work: int = Field(ge=0)
    estimated_runtime_reference_seconds: int = Field(ge=0)
    estimated_memory_usage_mb: int = Field(ge=0)
    verification_mode: Literal["DETERMINISTIC_REPLICATION"]
    verification_config: dict[str, Any]
    maximum_price_micros: int = Field(ge=0)
    attempt_count: int = Field(ge=0)
    max_attempts: int = Field(gt=0)
    created_at: str
    updated_at: str
    accepted_output_reference: str | None
    accepted_receipt_id: str | None


class VistaLease(BaseModel):
    model_config = ConfigDict(extra="forbid")

    version: Literal[1]
    protocol: Literal["vista-lease-v1"]
    lease_id: str
    vwu_id: str
    job_id: str
    node_id: str
    manifest_hash: str
    attempt: int = Field(gt=0)
    role: Literal["PRIMARY", "AUDIT"]
    issued_at: str
    expires_at: str
    execution_token: str
    predicted_runtime_seconds: int = Field(gt=0)
    manifest: VistaManifest
    vwu: VistaVwu
    input_jsonl: str
    code_bundle_base64: str | None = Field(default=None, max_length=1_400_000)


class SignedVistaLease(BaseModel):
    model_config = ConfigDict(extra="forbid")

    lease: VistaLease
    coordinator_key_id: str
    coordinator_public_key_jwk: dict[str, Any]
    coordinator_signature_base64: str


class VistaExecutionResult(BaseModel):
    output_jsonl: str
    measurements: dict[str, Any]
