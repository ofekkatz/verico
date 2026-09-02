from __future__ import annotations

import csv
import importlib
import importlib.util
import os
import platform
import shutil
import subprocess
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from functools import lru_cache
from pathlib import Path
from typing import Any

from .linear_runner import RUNNER_VERSION as LINEAR_RUNNER_VERSION, train_linear_regression


_LINEAR_BENCHMARK_INPUT = (
    '{"id":"benchmark-1","x":"-2","y":"-4"}\n'
    '{"id":"benchmark-2","x":"-1","y":"-1"}\n'
    '{"id":"benchmark-3","x":"0","y":"2"}\n'
    '{"id":"benchmark-4","x":"1","y":"5"}\n'
    '{"id":"benchmark-5","x":"2","y":"8"}\n'
)
_LINEAR_BENCHMARK_OUTPUT = (
    '{"id":"linear-model","intercept":"2","mse":"0","samples":5,"slope":"3"}\n'
)


@dataclass(frozen=True)
class HardwareInfo:
    gpu_model: str
    vram_mb: int
    gpu_uuid: str
    driver_version: str


def inspect_gpu(gpu_index: int) -> HardwareInfo:
    report = inspect_hardware(gpu_index)
    return HardwareInfo(
        report["gpu_model"], report["vram_total_mb"], report["gpu_uuid"] or "none",
        report["driver_version"] or "none",
    )


def inspect_hardware(gpu_index: int) -> dict[str, Any]:
    disk = shutil.disk_usage(Path.cwd())
    base: dict[str, Any] = {
        "operating_system": f"{platform.system()} {platform.release()}",
        "architecture": platform.machine() or "unknown",
        "cpu_model": platform.processor() or _linux_cpu_model() or "Unknown CPU",
        "cpu_cores": os.cpu_count() or 1,
        "system_ram_mb": _system_memory_mb(),
        "gpu_vendor": "None",
        "gpu_model": "No compatible GPU detected (CPU work only)",
        "gpu_uuid": None,
        "gpu_count": 0,
        "vram_total_mb": 0,
        "vram_available_mb": 0,
        "driver_version": None,
        "accelerator_runtime_version": None,
        "compute_capability": None,
        "disk_available_bytes": disk.free,
    }
    executable = shutil.which("nvidia-smi")
    if not executable:
        return base
    command = [
        executable,
        "--query-gpu=name,memory.total,memory.free,uuid,driver_version,count",
        "--format=csv,noheader,nounits",
        f"--id={gpu_index}",
    ]
    try:
        result = subprocess.run(command, capture_output=True, text=True, timeout=10, check=True, shell=False)
        row = next(csv.reader([result.stdout.strip()]))
        if len(row) != 6:
            raise RuntimeError("The graphics-card inspection returned an unexpected result")
        base.update({
            "gpu_vendor": "NVIDIA",
            "gpu_model": row[0].strip(),
            "vram_total_mb": int(row[1].strip()),
            "vram_available_mb": int(row[2].strip()),
            "gpu_uuid": row[3].strip(),
            "driver_version": row[4].strip(),
            "gpu_count": max(1, int(row[5].strip())),
        })
    except Exception:
        # GPU acceleration is optional. A broken inventory command must fail
        # closed to the CPU capability set, not block the built-in runner.
        return base
    try:
        import torch  # type: ignore

        base["accelerator_runtime_version"] = str(torch.version.cuda) if torch.version.cuda else None
        capability = torch.cuda.get_device_capability(gpu_index) if torch.cuda.is_available() else None
        base["compute_capability"] = f"{capability[0]}.{capability[1]}" if capability else None
    except Exception:
        pass
    return base


def run_compatibility_suite(gpu_index: int, *, check_network: bool = True) -> dict[str, Any]:
    # Retained for callers on the 1.x API. Compatibility never probes a third-party
    # artifact registry; the onboarding layer checks the configured control plane.
    del check_network
    hardware = inspect_hardware(gpu_index)
    checks: list[dict[str, Any]] = []
    benchmark: dict[str, Any] = {
        "version": 1, "measured_at": _utc_now(), "fp16_matmul_tflops": None,
        "bf16_supported": False, "int8_supported": False, "memory_allocation_passed": False,
        "memory_bandwidth_gbps": None, "tensor_sanity_passed": False, "benchmark_score": 0.05,
    }
    started = time.perf_counter()
    try:
        output, metrics = train_linear_regression(_LINEAR_BENCHMARK_INPUT)
        linear_elapsed = max(0.000001, time.perf_counter() - started)
        linear_runner_available = (
            output == _LINEAR_BENCHMARK_OUTPUT
            and metrics == {"samples": 5, "runner_version": LINEAR_RUNNER_VERSION}
        )
    except Exception:
        linear_elapsed = 0.0
        linear_runner_available = False
    checks.append(_check(
        "approved_runner", linear_runner_available,
        "The approved built-in linear runner produced the exact expected result."
        if linear_runner_available else "The required built-in linear runner failed its exact execution check.",
        None if linear_runner_available else "Repair or reinstall the Verico-owned runtime.",
    ))
    checks.append(_check(
        "builtin_linear_operation", linear_runner_available,
        "A deterministic fixed-point linear workload completed locally."
        if linear_runner_available else "The deterministic built-in workload could not complete.",
        None if linear_runner_available else "Repair or reinstall the Verico-owned runtime, then run doctor again.",
    ))
    if linear_runner_available:
        benchmark["benchmark_score"] = max(0.05, min(1000.0, round(0.005 / linear_elapsed, 4)))

    hf_packages_available = _optional_hf_runtime_available()
    checks.append({
        "code": "optional_huggingface_runner",
        "status": "PASS" if hf_packages_available else "WARN",
        "message": (
            "Optional Hugging Face runner packages are installed; immutable HF leases may be accepted."
            if hf_packages_available
            else "Optional Hugging Face runner packages are not installed; built-in and sandboxed tasks remain available."
        ),
        "remediation": None,
    })
    disk_ok = hardware["disk_available_bytes"] >= 1_073_741_824
    checks.append(_check("free_disk", disk_ok, f"{hardware['disk_available_bytes'] / 1_073_741_824:.1f} GB of free disk is available.", "Free at least 1 GB, then run the check again." if not disk_ok else None))
    if shutil.which("nvidia-smi") and hardware.get("gpu_count", 0) == 0:
        checks.append({
            "code": "gpu_inventory", "status": "WARN",
            "message": "The NVIDIA inventory tool is present but returned no usable GPU; CPU-only capability is advertised.",
            "remediation": "Repair the optional NVIDIA driver/runtime before enabling GPU workloads.",
        })

    torch_available = importlib.util.find_spec("torch") is not None
    gpu_runtime_available = False
    if torch_available:
        try:
            import torch  # type: ignore

            cuda_expected = hardware["gpu_count"] > 0
            cuda_visible = bool(torch.cuda.is_available())
            if cuda_expected and not cuda_visible:
                checks.append({
                    "code": "gpu_runtime", "status": "WARN",
                    "message": "An NVIDIA GPU was detected, but the optional tensor runtime cannot use CUDA.",
                    "remediation": "Install a compatible optional GPU runtime before accepting CUDA workloads.",
                })
            else:
                checks.append({
                    "code": "gpu_runtime", "status": "PASS" if cuda_visible else "WARN",
                    "message": (
                        "The optional graphics-card runtime is available."
                        if cuda_visible else "No usable optional GPU runtime is present; built-in CPU work remains available."
                    ),
                    "remediation": None,
                })
            device = f"cuda:{gpu_index}" if cuda_visible else "cpu"
            dtype = torch.float16 if cuda_visible else torch.float32
            size = 2048 if cuda_visible else 256
            torch.manual_seed(7)
            if cuda_visible:
                torch.cuda.set_device(gpu_index)
                torch.cuda.empty_cache()
            first = torch.randn((size, size), device=device, dtype=dtype)
            second = torch.randn((size, size), device=device, dtype=dtype)
            started = time.perf_counter()
            product = first @ second
            if cuda_visible:
                torch.cuda.synchronize()
            elapsed = max(0.000001, time.perf_counter() - started)
            valid = bool(torch.isfinite(product).all().item())
            if not valid:
                hf_packages_available = False
            benchmark["tensor_sanity_passed"] = valid
            benchmark["memory_allocation_passed"] = valid
            operations = 2 * size**3
            benchmark["fp16_matmul_tflops"] = round(operations / elapsed / 1e12, 4) if cuda_visible else None
            benchmark["bf16_supported"] = bool(cuda_visible and torch.cuda.is_bf16_supported())
            benchmark["int8_supported"] = True
            if benchmark["fp16_matmul_tflops"] is not None:
                benchmark["benchmark_score"] = max(
                    benchmark["benchmark_score"],
                    max(0.05, min(1000.0, benchmark["fp16_matmul_tflops"] / 10)),
                )
            gpu_runtime_available = bool(cuda_visible and valid)
            checks.append({
                "code": "tensor_operation",
                "status": "PASS" if valid else "WARN",
                "message": (
                    "A real installed tensor runtime completed a GPU operation."
                    if gpu_runtime_available else
                    "A real installed tensor runtime completed a CPU operation."
                    if valid else "The optional tensor sanity check returned invalid values."
                ),
                "remediation": None if valid else "Update the optional tensor runtime before accepting tensor work.",
            })
            del first, second, product
        except Exception as error:
            hf_packages_available = False
            checks.append({
                "code": "tensor_operation", "status": "WARN",
                "message": "The optional installed tensor runtime could not complete its execution check.",
                "remediation": f"PyTorch reported: {str(error)[:180]}",
            })
    else:
        checks.append({
            "code": "tensor_operation", "status": "WARN",
            "message": "No optional tensor runtime is installed; GPU/tensor capability is not advertised.",
            "remediation": None,
        })

    docker = shutil.which("docker")
    dynamic_runtime = False
    pinned_image = "the pinned Verico Python task image"
    if docker:
        try:
            from .python_task_executor import PYTHON_TASK_IMAGE, python_task_runtime_available

            pinned_image = PYTHON_TASK_IMAGE
            dynamic_runtime = python_task_runtime_available()
        except Exception:
            dynamic_runtime = False
    checks.append({
        "code": "container_runtime", "status": "PASS" if dynamic_runtime else "WARN",
        "message": "Dynamic Python tasks are enabled in the pinned Docker sandbox." if dynamic_runtime
        else ("Docker is installed, but the pinned Python task image is missing; dynamic tasks are disabled."
              if docker else "Docker is unavailable; dynamic Python tasks are disabled while fixed runners can continue."),
        "remediation": None if dynamic_runtime else (f"Run: docker pull {pinned_image}" if docker
                                                      else "Install Docker, then pull the pinned Verico Python task image."),
    })
    overall = "FAIL" if any(item["status"] == "FAIL" for item in checks) else "PASS"
    return {
        "hardware": hardware,
        "benchmark_profile": benchmark,
        "health_report": {"version": 1, "checked_at": _utc_now(), "overall_status": overall, "checks": checks},
        "runtime_capabilities": _runtime_capabilities(
            hardware, linear_runner_available, hf_packages_available, benchmark, gpu_runtime_available,
            dynamic_runtime,
        ),
        "verification_capabilities": ["DETERMINISTIC_REPLICATION"],
    }


def _runtime_capabilities(
    hardware: dict[str, Any], linear_runner_available: bool, hf_runner_available: bool,
    benchmark: dict[str, Any], gpu_runtime_available: bool, dynamic_runtime_available: bool,
) -> list[str]:
    output = ["vista.receipt.p256.v1"]
    if linear_runner_available:
        output.extend(["PYTHON_BUILTIN", "vista.builtin.linear-regression.v1", "CPU_INFERENCE"])
    if hf_runner_available:
        output.extend(["PYTHON_TRANSFORMERS", "vista.hf.text-generation.v1"])
    if hardware.get("gpu_count", 0) > 0 and gpu_runtime_available:
        output.extend(["CUDA", "FP16"])
    if gpu_runtime_available and benchmark["bf16_supported"]:
        output.append("BF16")
    if dynamic_runtime_available:
        output.extend(["PYTHON_OCI", "vista.python.map.v1"])
    return output


def current_runtime_capabilities(hardware: dict[str, Any]) -> list[str]:
    """Cheap capability refresh used by heartbeats after a worker upgrade."""
    linear_runner_available = importlib.util.find_spec("verico_worker.linear_runner") is not None
    hf_runner_available = _optional_hf_runtime_available()
    gpu_runtime_available = bool(
        hardware.get("gpu_count", 0) > 0
        and hardware.get("accelerator_runtime_version")
        and hardware.get("compute_capability")
    )
    try:
        from .python_task_executor import python_task_runtime_available

        dynamic_runtime_available = python_task_runtime_available()
    except Exception:
        dynamic_runtime_available = False
    benchmark = {"bf16_supported": False}
    return _runtime_capabilities(
        hardware, linear_runner_available, hf_runner_available, benchmark, gpu_runtime_available,
        dynamic_runtime_available,
    )


def _check(code: str, passed: bool, message: str, remediation: str | None) -> dict[str, Any]:
    return {"code": code, "status": "PASS" if passed else "FAIL", "message": message, "remediation": remediation}


@lru_cache(maxsize=1)
def _optional_hf_runtime_available() -> bool:
    required = ("torch", "transformers", "huggingface_hub", "safetensors")
    if not all(importlib.util.find_spec(name) is not None for name in required):
        return False
    try:
        torch = importlib.import_module("torch")
        transformers = importlib.import_module("transformers")
        hub = importlib.import_module("huggingface_hub")
        safetensors = importlib.import_module("safetensors")
        return all((
            callable(getattr(torch, "manual_seed", None)),
            getattr(transformers, "AutoModelForCausalLM", None) is not None,
            callable(getattr(hub, "snapshot_download", None)),
            callable(getattr(safetensors, "safe_open", None)),
        ))
    except Exception:
        return False


def _system_memory_mb() -> int:
    try:
        return max(512, int(os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / 1_048_576))
    except (AttributeError, ValueError, OSError):
        return 4096


def _linux_cpu_model() -> str | None:
    path = Path("/proc/cpuinfo")
    if not path.is_file():
        return None
    for line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
        if line.lower().startswith("model name") and ":" in line:
            return line.split(":", 1)[1].strip()
    return None


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
