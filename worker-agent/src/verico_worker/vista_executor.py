from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from threading import Event

from .cache import ArtifactCache
from .config import WorkerConfig
from .models import VistaExecutionResult, VistaLease
from .linear_runner import RUNNER_VERSION as LINEAR_RUNNER_VERSION, train_linear_regression
from .python_task_executor import execute_python_task
from .process import run_cancellable_process


RUNNER_VERSION = "verico-hf-runner/1.0.0"


def execute_vista(
    lease: VistaLease, config: WorkerConfig, cache: ArtifactCache, cancellation_event: Event | None = None,
) -> VistaExecutionResult:
    if lease.vwu.entrypoint == "verico.python.map":
        if lease.manifest.security_policy.get("requester_code_allowed") is not True:
            raise ValueError("Python task lease did not explicitly authorize sandboxed requester code")
        if lease.manifest.security_policy.get("class_a_only") is not True \
                or lease.manifest.security_policy.get("network_during_execution") is not False:
            raise ValueError("Python task lease violates the Class-A offline sandbox policy")
        return execute_python_task(lease, config, cancellation_event)
    if lease.manifest.security_policy.get("requester_code_allowed") is not False:
        raise ValueError("Requester-provided code is never executable in the VISTA MVP")
    if lease.manifest.security_policy.get("class_a_only") is not True:
        raise ValueError("The lease does not contain the required Class-A boundary")
    if lease.manifest.runtime.network_during_execution is not False:
        raise ValueError("Execution-time network access is not approved")
    if lease.vwu.entrypoint == "verico.builtin.linear-regression.train":
        started = time.monotonic()
        output, metrics = train_linear_regression(lease.input_jsonl)
        if lease.vwu.arguments.task != "linear-regression":
            raise ValueError("Linear runner received mismatched task arguments")
        if int(metrics["samples"]) != lease.vwu.arguments.sample_count:
            raise ValueError("Linear runner sample count does not match its signed lease")
        duration_ms = round((time.monotonic() - started) * 1_000)
        return VistaExecutionResult(output_jsonl=output, measurements={
            "duration_ms": duration_ms,
            "input_tokens": int(metrics["samples"]),
            "output_tokens": 1,
            "peak_vram_mb": 0,
            "cache_hits": 0,
            "cache_misses": 0,
            "runner_version": LINEAR_RUNNER_VERSION,
        })
    if lease.vwu.entrypoint != "verico.huggingface.text-generation":
        raise ValueError("The signed lease requests an unknown fixed runner")
    model = lease.manifest.model_source
    model_path, cache_hit = cache.acquire_huggingface(model)
    started = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="verico-vista-") as temporary:
        root = Path(temporary)
        input_path = root / "input.jsonl"
        output_path = root / "output.jsonl"
        metrics_path = root / "metrics.json"
        config_path = root / "execution.json"
        input_path.write_text(lease.input_jsonl, encoding="utf-8")
        os.chmod(input_path, 0o400)
        config_path.write_text(json.dumps({
            "max_new_tokens": lease.vwu.arguments.max_new_tokens,
            "seed": lease.vwu.seed,
            "dtype": lease.manifest.numerical_policy.get("dtype", "AUTO"),
            "required_gpu": lease.vwu.required_gpu,
            "gpu_index": config.gpu_index,
        }, sort_keys=True), encoding="utf-8")
        os.chmod(config_path, 0o400)
        command = [
            sys.executable, "-m", "verico_worker.hf_runner",
            "--input", str(input_path), "--output", str(output_path), "--metrics", str(metrics_path),
            "--model", str(model_path), "--config", str(config_path),
        ]
        environment = _runner_environment()
        # SECURITY: This fixed first-party runner never executes requester code,
        # disables model remote code, and runs offline in a constrained child
        # process. A subprocess is not equivalent to a hardened production
        # sandbox. Production arbitrary-container support requires namespaces or
        # microVM isolation, a deny-by-default network policy, seccomp, cgroups,
        # and signed-image provenance before it can be enabled.
        try:
            run_cancellable_process(
                command, timeout=config.max_job_seconds, cancellation_event=cancellation_event,
                cwd=root,
                env=environment,
                preexec_fn=_sandbox_preexec if os.name == "posix" else None,
            )
        except subprocess.CalledProcessError as error:
            detail = (error.stderr or error.stdout or "runner failed").strip()[-1_000:]
            raise RuntimeError(f"Approved model runner failed: {detail}") from error
        except subprocess.TimeoutExpired as error:
            raise TimeoutError("Approved model runner exceeded the host's wall-time limit") from error
        if not output_path.is_file() or output_path.stat().st_size > 5_000_000:
            raise RuntimeError("Approved model runner did not produce a bounded output file")
        if not metrics_path.is_file():
            raise RuntimeError("Approved model runner did not produce runtime measurements")
        output = output_path.read_text(encoding="utf-8")
        _validate_output(lease.input_jsonl, output)
        metrics = json.loads(metrics_path.read_text(encoding="utf-8"))
        duration_ms = round((time.monotonic() - started) * 1_000)
        measurements = {
            "duration_ms": duration_ms,
            "input_tokens": int(metrics["input_tokens"]),
            "output_tokens": int(metrics["output_tokens"]),
            "peak_vram_mb": int(metrics["peak_vram_mb"]),
            "cache_hits": 1 if cache_hit else 0,
            "cache_misses": 0 if cache_hit else 1,
            "runner_version": RUNNER_VERSION,
        }
        return VistaExecutionResult(output_jsonl=output, measurements=measurements)


def _validate_output(input_jsonl: str, output_jsonl: str) -> None:
    inputs = [json.loads(line) for line in input_jsonl.strip().splitlines()]
    outputs = [json.loads(line) for line in output_jsonl.strip().splitlines()]
    if len(inputs) != len(outputs):
        raise RuntimeError("Runner output count differs from its input count")
    for source, result in zip(inputs, outputs, strict=True):
        if not isinstance(result, dict) or set(result) != {"id", "text"} or result.get("id") != source.get("id") or not isinstance(result.get("text"), str):
            raise RuntimeError("Runner output failed the local id/text schema and order check")


def _runner_environment() -> dict[str, str]:
    allowed = {
        "PATH", "SYSTEMROOT", "WINDIR", "LD_LIBRARY_PATH", "CUDA_HOME", "CUDA_PATH",
        "CUDA_VISIBLE_DEVICES", "NVIDIA_VISIBLE_DEVICES", "NVIDIA_DRIVER_CAPABILITIES",
        "TEMP", "TMP", "TMPDIR", "PYTHONPATH",
    }
    environment = {key: value for key, value in os.environ.items() if key in allowed}
    environment.update({
        "HF_HUB_OFFLINE": "1",
        "TRANSFORMERS_OFFLINE": "1",
        "HF_HUB_DISABLE_TELEMETRY": "1",
        "TOKENIZERS_PARALLELISM": "false",
        "PYTHONNOUSERSITE": "1",
        "PYTHONDONTWRITEBYTECODE": "1",
    })
    return environment


def _sandbox_preexec() -> None:
    os.umask(0o077)
    try:
        import resource

        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
        resource.setrlimit(resource.RLIMIT_NOFILE, (1_024, 1_024))
        if hasattr(resource, "RLIMIT_NPROC"):
            resource.setrlimit(resource.RLIMIT_NPROC, (256, 256))
    except (ImportError, OSError, ValueError):
        pass
