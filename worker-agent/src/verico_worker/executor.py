from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

from .config import WorkerConfig
from .models import ExecutionResult, Lease, TraceLeaf
from .proof import mock_state_hash


RUNNER_VERSION = "verico-worker/0.2.0"


def execute(lease: Lease, config: WorkerConfig) -> ExecutionResult:
    started = time.monotonic()
    if lease.workload_kind == "verico.mock.v1":
        result = _mock_execute(lease)
    elif lease.workload_kind == "verico.batch-inference.v1":
        result = _container_execute(lease, config)
    else:
        raise ValueError("Workload kind is not locally approved")
    duration_ms = round((time.monotonic() - started) * 1_000)
    result.telemetry.update({
        "duration_ms": duration_ms,
        "gpu_seconds_milli": duration_ms if lease.workload_kind != "verico.mock.v1" else 0,
        "runner_version": RUNNER_VERSION,
    })
    return result


def _mock_execute(lease: Lease) -> ExecutionResult:
    output: list[str] = []
    trace_leaves: list[TraceLeaf] = []
    input_tokens = 0
    weights = lease.manifest.get("trace", {}).get("interval_weights")
    if not isinstance(weights, list):
        raise ValueError("Manifest does not contain trace interval weights")
    lines = lease.input_jsonl.strip().splitlines()
    if len(weights) != len(lines):
        raise ValueError("Manifest trace interval count does not match inputs")
    for index, line in enumerate(lines):
        row = json.loads(line)
        if set(row) != {"id", "prompt"} or not isinstance(row["id"], str) or not isinstance(row["prompt"], str):
            raise ValueError("Input does not match the approved prompt schema")
        digest = hashlib.sha256(row["prompt"].encode("utf-8")).hexdigest()[:32]
        output_row = {"id": row["id"], "text": f"mock:{digest}"}
        output.append(json.dumps(output_row, separators=(",", ":")))
        trace_leaves.append(TraceLeaf(
            job_id=lease.job_id,
            index=index,
            weight=int(weights[index]),
            relation="verico.mock.prompt.v1",
            input_sha256=mock_state_hash("input", row),
            output_sha256=mock_state_hash("output", output_row),
            input=row,
            output=output_row,
        ))
        input_tokens += len(row["prompt"].split())
    text = "\n".join(output) + "\n"
    return ExecutionResult(output_jsonl=text, telemetry={"input_tokens": input_tokens, "output_tokens": len(output) * 2, "peak_vram_mb": 0}, trace_leaves=trace_leaves)


def _container_execute(lease: Lease, config: WorkerConfig) -> ExecutionResult:
    image = config.runtime_images.get(lease.runtime_digest)
    model_path = config.model_paths.get(lease.model_id)
    if not image or f"@{lease.runtime_digest}" not in image:
        raise ValueError("Runtime digest is not in the local image allowlist")
    if not model_path or not model_path.is_dir():
        raise ValueError("Pinned model path is not configured locally")
    docker = shutil.which("docker")
    if not docker:
        raise RuntimeError("Docker is required for the approved inference runner")
    safe_lease = "".join(character for character in lease.lease_id if character.isalnum() or character in "_.-")[:48]
    if len(safe_lease) < 8:
        raise ValueError("Lease id is unsafe for local execution")
    container_name = f"verico-{safe_lease}"

    with tempfile.TemporaryDirectory(prefix="verico-job-") as temporary:
        root = Path(temporary)
        input_dir = root / "input"
        output_dir = root / "output"
        input_dir.mkdir(mode=0o700)
        output_dir.mkdir(mode=0o700)
        input_file = input_dir / "prompts.jsonl"
        input_file.write_text(lease.input_jsonl, encoding="utf-8")
        os.chmod(input_file, 0o400)
        command = [
            docker, "run", "--rm", "--pull", "never", "--name", container_name,
            "--network", "none", "--read-only", "--cap-drop", "ALL",
            "--security-opt", "no-new-privileges", "--pids-limit", "256",
            "--memory", "32g", "--cpus", "8", "--shm-size", "1g",
            "--ulimit", "nofile=1024:1024", "--gpus", f"device={config.gpu_index}",
            "--user", f"{os.getuid()}:{os.getgid()}",
            "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=2g",
            "--mount", f"type=bind,src={input_dir},dst=/work/input,readonly",
            "--mount", f"type=bind,src={output_dir},dst=/work/output",
            "--mount", f"type=bind,src={model_path},dst=/models/model,readonly",
            image,
            "--input", "/work/input/prompts.jsonl",
            "--output", "/work/output/results.jsonl",
            "--model", "/models/model",
            "--max-output-tokens", str(lease.max_output_tokens),
            "--temperature", "0",
        ]
        try:
            subprocess.run(command, check=True, timeout=config.max_job_seconds, shell=False, capture_output=True, text=True)
        except subprocess.TimeoutExpired as error:
            _remove_container(docker, container_name)
            raise TimeoutError("Approved runner exceeded the local wall-time limit") from error
        output_file = output_dir / "results.jsonl"
        if not output_file.is_file() or output_file.stat().st_size > 2_000_000:
            raise RuntimeError("Runner output is missing or exceeds the 2 MB MVP limit")
        output_jsonl = output_file.read_text(encoding="utf-8")
        input_tokens, output_tokens = _validate_runner_output(lease.input_jsonl, output_jsonl)
        # TODO(P0 real inference): the approved runtime must emit
        # /work/output/trace.json containing canonical PCTR-A tile/operator
        # openings whose weights exactly match the server-pinned manifest.
        # The trace collector must be part of the signed image, stream
        # commitments without exposing pre-challenge secrets, retain state
        # through the challenge window, and be independently adversarially
        # tested. Returning an empty/fabricated trace is never accepted.
        trace_file = output_dir / "trace.json"
        if not trace_file.is_file():
            raise RuntimeError("Approved real-inference runner has not shipped the required PCTR-A trace adapter")
        trace_raw = json.loads(trace_file.read_text(encoding="utf-8"))
        if not isinstance(trace_raw, list):
            raise RuntimeError("Runner trace must be a list")
        trace_leaves = [TraceLeaf.model_validate(item) for item in trace_raw]
        return ExecutionResult(output_jsonl=output_jsonl, telemetry={"input_tokens": input_tokens, "output_tokens": output_tokens, "peak_vram_mb": 0}, trace_leaves=trace_leaves)


def _validate_runner_output(input_jsonl: str, output_jsonl: str) -> tuple[int, int]:
    inputs = [json.loads(line) for line in input_jsonl.strip().splitlines()]
    outputs = [json.loads(line) for line in output_jsonl.strip().splitlines()]
    if len(inputs) != len(outputs):
        raise RuntimeError("Runner output count differs from input count")
    input_ids = {row["id"] for row in inputs}
    output_ids: set[str] = set()
    output_tokens = 0
    for row in outputs:
        if set(row) != {"id", "text"} or row["id"] not in input_ids or row["id"] in output_ids or not isinstance(row["text"], str):
            raise RuntimeError("Runner output failed the local schema check")
        output_ids.add(row["id"])
        output_tokens += len(row["text"].split())
    return sum(len(row["prompt"].split()) for row in inputs), output_tokens


def _remove_container(docker: str, name: str) -> None:
    subprocess.run([docker, "rm", "-f", name], shell=False, capture_output=True, timeout=15, check=False)
