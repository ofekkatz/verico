from __future__ import annotations

import base64
import hashlib
import json
import os
import shutil
import stat
import subprocess
import tempfile
import time
import zipfile
from pathlib import Path, PurePosixPath
from threading import Event

from .config import WorkerConfig
from .models import VistaExecutionResult, VistaLease
from .process import run_cancellable_process


PYTHON_TASK_IMAGE_DIGEST = "sha256:fd95fa221297a88e1cf49c55ec1828edd7c5a428187e67b5d1805692d11588db"
PYTHON_TASK_IMAGE = f"python:3.12.10-slim-bookworm@{PYTHON_TASK_IMAGE_DIGEST}"
RUNNER_VERSION = "verico-python-task/1.0.0"


def python_task_runtime_available() -> bool:
    docker = shutil.which("docker")
    if not docker:
        return False
    try:
        result = subprocess.run(
            [docker, "image", "inspect", PYTHON_TASK_IMAGE], shell=False, capture_output=True,
            text=True, timeout=8, check=False,
        )
        return result.returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def execute_python_task(
    lease: VistaLease, config: WorkerConfig, cancellation_event: Event | None = None,
) -> VistaExecutionResult:
    started = time.monotonic()
    if lease.manifest.runtime.runtime_digest != PYTHON_TASK_IMAGE_DIGEST:
        raise ValueError("Python task runtime image digest is not approved")
    if lease.manifest.runtime.isolation != "OCI_CONTAINER" or lease.manifest.runtime.network_during_execution is not False:
        raise ValueError("Python task lease does not require the OCI isolation boundary")
    if lease.vwu.runtime_reference != lease.manifest.runtime or lease.vwu.required_gpu \
            or lease.vwu.required_runtime != "PYTHON_OCI" \
            or "vista.python.map.v1" not in lease.vwu.required_capabilities:
        raise ValueError("Python task work unit requests an unsupported runtime or resource class")
    if lease.manifest.task_configuration.task != "python-map" or lease.vwu.arguments.task != "python-map":
        raise ValueError("Python task lease has mismatched task configuration")
    task = lease.manifest.task_configuration
    arguments = lease.vwu.arguments
    if (task.python_version != "3.12.10" or arguments.python_version != task.python_version
            or arguments.bundle_hash != task.bundle_hash or arguments.output_schema != task.output_schema
            or arguments.protocol != task.protocol or arguments.id_field != task.id_field
            or arguments.cpu_cores != task.cpu_cores):
        raise ValueError("Python task work unit differs from its signed manifest")
    if not lease.code_bundle_base64:
        raise ValueError("Python task lease is missing its signed code bundle")
    try:
        bundle_bytes = base64.b64decode(lease.code_bundle_base64, validate=True)
    except ValueError as error:
        raise ValueError("Python task bundle is not valid base64") from error
    bundle_hash = hashlib.sha256(bundle_bytes).hexdigest()
    if bundle_hash != lease.manifest.task_configuration.bundle_hash:
        raise ValueError("Python task bundle hash does not match its signed manifest")
    if not lease.manifest.model_source.content_hash == bundle_hash:
        raise ValueError("Python task artifact hash does not match its signed manifest")
    if len(bundle_bytes) != lease.manifest.model_source.size_bytes or len(bundle_bytes) > 1_000_000:
        raise ValueError("Python task bundle size does not match its signed manifest")
    if lease.vwu.arguments.row_count != len(lease.input_jsonl.strip().splitlines()):
        raise ValueError("Python task input count does not match its signed lease")
    if len(lease.vwu.input_references) != 1 or hashlib.sha256(lease.input_jsonl.encode("utf-8")).hexdigest() != lease.vwu.input_references[0].content_hash:
        raise ValueError("Python task input does not match its signed artifact reference")

    docker = shutil.which("docker")
    if not docker or not python_task_runtime_available():
        raise RuntimeError(f"The pinned Python task image is unavailable; run: docker pull {PYTHON_TASK_IMAGE}")
    safe_lease = "".join(character for character in lease.lease_id if character.isalnum() or character in "_.-")[:48]
    if len(safe_lease) < 8:
        raise ValueError("Lease id is unsafe for local execution")
    container_name = f"verico-python-{safe_lease}"

    with tempfile.TemporaryDirectory(prefix="verico-python-task-") as temporary:
        root = Path(temporary)
        bundle_dir = root / "bundle"
        input_dir = root / "input"
        runtime_dir = root / "runtime"
        bundle_dir.mkdir(mode=0o700)
        input_dir.mkdir(mode=0o700)
        runtime_dir.mkdir(mode=0o700)
        archive_path = root / "task.zip"
        archive_path.write_bytes(bundle_bytes)
        _extract_bundle(archive_path, bundle_dir)
        input_path = input_dir / "input.jsonl"
        input_path.write_text(lease.input_jsonl, encoding="utf-8")
        runner_source = Path(__file__).with_name("python_task_runner.py")
        runner_path = runtime_dir / "runner.py"
        shutil.copyfile(runner_source, runner_path)
        for path in (input_path, runner_path, *bundle_dir.rglob("*")):
            if path.is_file():
                os.chmod(path, 0o400)

        memory_mb = max(256, min(32_768, lease.vwu.minimum_system_ram_mb))
        cpu_cores = max(0.25, min(32, lease.manifest.task_configuration.cpu_cores))
        command = [
            docker, "run", "--rm", "--pull", "never", "--name", container_name,
            "--network", "none", "--ipc", "none", "--read-only", "--cap-drop", "ALL",
            "--security-opt", "no-new-privileges=true", "--pids-limit", "64",
            "--memory", f"{memory_mb}m", "--memory-swap", f"{memory_mb}m", "--cpus", str(cpu_cores),
            "--shm-size", "64m", "--ulimit", "nofile=256:256", "--log-driver", "none",
            "--user", _container_user(), "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=64m",
            "--workdir", "/tmp", "--init",
            "--env", "PYTHONDONTWRITEBYTECODE=1", "--env", "PYTHONHASHSEED=7",
            "--mount", f"type=bind,src={bundle_dir},dst=/verico/task,readonly",
            "--mount", f"type=bind,src={input_dir},dst=/verico/input,readonly",
            "--mount", f"type=bind,src={runtime_dir},dst=/verico/runtime,readonly",
            "--entrypoint", "python", PYTHON_TASK_IMAGE,
            "/verico/runtime/runner.py", "--bundle", "/verico/task", "--input", "/verico/input/input.jsonl",
            "--output-schema", json.dumps(lease.manifest.task_configuration.output_schema, sort_keys=True, separators=(",", ":")),
        ]
        try:
            completed = run_cancellable_process(
                command, timeout=config.max_job_seconds, cancellation_event=cancellation_event,
                on_cancel=lambda: _remove_container(docker, container_name), encoding="utf-8",
            )
        except subprocess.TimeoutExpired as error:
            _remove_container(docker, container_name)
            raise TimeoutError("Python task exceeded the node wall-time limit") from error
        except subprocess.CalledProcessError as error:
            detail = (error.stderr or "isolated task failed").strip()[-1_000:]
            raise RuntimeError(f"Isolated Python task failed: {detail}") from error
        output = completed.stdout
        if not output or len(output.encode("utf-8")) > 5_000_000:
            raise RuntimeError("Python task output is empty or exceeds the 5 MB limit")
        _validate_output(lease, output)
        return VistaExecutionResult(output_jsonl=output, measurements={
            "duration_ms": round((time.monotonic() - started) * 1_000), "input_tokens": lease.vwu.arguments.row_count,
            "output_tokens": len(output.strip().splitlines()), "peak_vram_mb": 0,
            "cache_hits": 1, "cache_misses": 0, "runner_version": RUNNER_VERSION,
        })


def _extract_bundle(archive_path: Path, destination: Path) -> None:
    with zipfile.ZipFile(archive_path) as archive:
        members = archive.infolist()
        if len(members) > 32 or sum(item.file_size for item in members) > 2_000_000:
            raise ValueError("Python task archive exceeds extraction limits")
        names = {item.filename for item in members}
        if not {"manifest.json", "function.pkl", "vendor/cloudpickle/__init__.py", "vendor/cloudpickle/cloudpickle.py", "vendor/cloudpickle/LICENSE"}.issubset(names):
            raise ValueError("Python task archive is incomplete")
        for item in members:
            path = PurePosixPath(item.filename)
            mode = item.external_attr >> 16
            if (path.is_absolute() or ".." in path.parts or not path.parts or "\\" in item.filename
                    or ":" in item.filename or stat.S_ISLNK(mode)):
                raise ValueError("Python task archive contains an unsafe path")
        archive.extractall(destination)


def _validate_output(lease: VistaLease, output: str) -> None:
    inputs = [json.loads(line) for line in lease.input_jsonl.strip().splitlines()]
    outputs = [json.loads(line) for line in output.strip().splitlines()]
    schema = lease.manifest.task_configuration.output_schema
    if len(inputs) != len(outputs):
        raise RuntimeError("Python task output count differs from input count")
    for source, result in zip(inputs, outputs, strict=True):
        if not isinstance(result, dict) or set(result) != set(schema) or result.get("id") != source.get("id"):
            raise RuntimeError("Python task output failed its id/schema check")
        if any(not isinstance(value, str) for value in result.values()):
            raise RuntimeError("Python task output contains a non-string value")


def _container_user() -> str:
    if os.name == "posix" and hasattr(os, "getuid") and hasattr(os, "getgid"):
        return f"{os.getuid()}:{os.getgid()}"
    return "65532:65532"


def _remove_container(docker: str, name: str) -> None:
    subprocess.run([docker, "rm", "-f", name], shell=False, capture_output=True, timeout=15, check=False)
