from __future__ import annotations

import argparse
import json
import os
from pathlib import Path

from .agent import enroll, run_forever
from .config import WorkerConfig
from .hardware import run_compatibility_suite


def main() -> None:
    parser = argparse.ArgumentParser(prog="verico-worker", description="Verico provider node")
    parser.add_argument("--config", type=Path, default=Path("verico-worker.toml"))
    subcommands = parser.add_subparsers(dest="command", required=True)
    doctor = subcommands.add_parser("doctor", help="Inspect hardware and run real compatibility checks")
    doctor.add_argument("--json", action="store_true", help="Print the structured onboarding report")
    benchmark = subcommands.add_parser("benchmark", help="Run the lightweight scheduling benchmark")
    benchmark.add_argument("--json", action="store_true", help="Print structured benchmark results")
    subcommands.add_parser("enroll", help="Enroll using VERICO_ENROLLMENT_TOKEN")
    subcommands.add_parser("run", help="Claim and execute approved jobs")
    args = parser.parse_args()
    config = WorkerConfig.load(args.config)
    if args.command == "doctor":
        report = run_compatibility_suite(config.gpu_index, check_network=True)
        if args.json:
            print(json.dumps(report, indent=2))
        else:
            _print_doctor(report)
        return
    if args.command == "benchmark":
        report = run_compatibility_suite(config.gpu_index, check_network=False)
        print(json.dumps(report["benchmark_profile"], indent=2) if args.json else _benchmark_summary(report["benchmark_profile"]))
        return
    if args.command == "enroll":
        token = os.environ.get("VERICO_ENROLLMENT_TOKEN")
        if not token:
            raise SystemExit("VERICO_ENROLLMENT_TOKEN is required for enrollment")
        print(enroll(config, token))
        return
    run_forever(config)


def _print_doctor(report: dict[str, object]) -> None:
    hardware = report["hardware"]
    health = report["health_report"]
    assert isinstance(hardware, dict) and isinstance(health, dict)
    print(f"Computer: {hardware['operating_system']} · {hardware['architecture']}")
    print(f"Processor: {hardware['cpu_model']} · {hardware['cpu_cores']} cores · {hardware['system_ram_mb']} MB RAM")
    print(f"Graphics: {hardware['gpu_model']} · {hardware['vram_total_mb']} MB memory")
    for check in health["checks"]:
        symbol = "✓" if check["status"] == "PASS" else "!" if check["status"] == "WARN" else "×"
        print(f"{symbol} {check['message']}")
        if check.get("remediation") and check["status"] == "FAIL":
            print(f"  Fix: {check['remediation']}")
    print(f"\nOverall: {'Ready' if health['overall_status'] == 'PASS' else 'Needs attention'}")


def _benchmark_summary(benchmark: dict[str, object]) -> str:
    throughput = benchmark.get("fp16_matmul_tflops")
    return f"Scheduling score: {benchmark['benchmark_score']} · FP16 throughput: {throughput if throughput is not None else 'CPU mode'}"


if __name__ == "__main__":
    main()
