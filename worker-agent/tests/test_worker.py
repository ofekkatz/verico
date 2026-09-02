from __future__ import annotations

import base64
import hashlib
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature

from verico_worker.config import WorkerConfig
from verico_worker.agent import LeaseLost, _execute_vista_lease, _report_status, run_forever
from verico_worker.api import _problem_code
from verico_worker.executor import execute
from verico_worker.hardware import (
    _optional_hf_runtime_available,
    current_runtime_capabilities,
    inspect_hardware,
    run_compatibility_suite,
)
from verico_worker.keys import canonical_json, load_or_create_key, sign_receipt
from verico_worker.linear_runner import RUNNER_VERSION, train_linear_regression
from verico_worker.models import Lease
from verico_worker.models import TraceLeaf
from verico_worker.proof import merkle_openings, merkle_root, verify_opening
from verico_worker.process import ExecutionCancelled, run_cancellable_process
from verico_worker.python_task_executor import PYTHON_TASK_IMAGE, PYTHON_TASK_IMAGE_DIGEST, _extract_bundle, execute_python_task
from verico_worker.vista_executor import execute_vista


class WorkerSecurityTests(unittest.TestCase):
    def test_problem_code_falls_back_to_rfc7807_title_and_type(self) -> None:
        self.assertEqual(_problem_code({"title": "node_revoked"}), "node_revoked")
        self.assertEqual(
            _problem_code({"type": "https://verico.example/problems/invalid_node_credential"}),
            "invalid_node_credential",
        )

    def test_cancellable_child_process_is_terminated_before_work_completes(self) -> None:
        cancelled = threading.Event()
        cancelled.set()
        with self.assertRaises(ExecutionCancelled):
            run_cancellable_process(
                [sys.executable, "-c", "import time; time.sleep(30)"], timeout=60,
                cancellation_event=cancelled,
            )

    def test_dynamic_python_uses_only_the_pinned_bounded_oci_command(self) -> None:
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as archive:
            for name in (
                "manifest.json", "function.pkl", "vendor/cloudpickle/__init__.py",
                "vendor/cloudpickle/cloudpickle.py", "vendor/cloudpickle/LICENSE",
            ):
                archive.writestr(name, b"{}" if name == "manifest.json" else b"x")
        bundle = buffer.getvalue()
        bundle_hash = hashlib.sha256(bundle).hexdigest()
        input_jsonl = '{"id":"a","value":"6"}\n'
        task = SimpleNamespace(
            task="python-map", protocol="json-row-v1", id_field="id", bundle_hash=bundle_hash,
            output_schema={"id": "string", "result": "string"}, python_version="3.12.10", cpu_cores=2,
        )
        arguments = SimpleNamespace(**vars(task), row_count=1)
        runtime = SimpleNamespace(runtime_digest=PYTHON_TASK_IMAGE_DIGEST, isolation="OCI_CONTAINER", network_during_execution=False)
        lease = SimpleNamespace(
            lease_id="lease_dynamic_12345678", input_jsonl=input_jsonl,
            code_bundle_base64=base64.b64encode(bundle).decode("ascii"),
            manifest=SimpleNamespace(
                runtime=runtime,
                task_configuration=task,
                model_source=SimpleNamespace(content_hash=bundle_hash, size_bytes=len(bundle)),
            ),
            vwu=SimpleNamespace(
                arguments=arguments, minimum_system_ram_mb=512, runtime_reference=runtime,
                required_gpu=False, required_runtime="PYTHON_OCI", required_capabilities=["vista.python.map.v1"],
                input_references=[SimpleNamespace(content_hash=hashlib.sha256(input_jsonl.encode()).hexdigest())],
            ),
        )
        completed = SimpleNamespace(stdout='{"id":"a","result":"42"}\n', stderr="", returncode=0)
        with tempfile.TemporaryDirectory() as directory:
            config = WorkerConfig("https://example.test", Path(directory), "test", "node", 1, 0, {}, {}, 60)
            with patch("verico_worker.python_task_executor.shutil.which", return_value="docker"), \
                    patch("verico_worker.python_task_executor.python_task_runtime_available", return_value=True), \
                    patch("verico_worker.python_task_executor.run_cancellable_process", return_value=completed) as run:
                result = execute_python_task(lease, config)
        command = run.call_args.args[0]
        self.assertEqual(result.output_jsonl, completed.stdout)
        self.assertIn(PYTHON_TASK_IMAGE, command)
        self.assertIn("none", command[command.index("--network") + 1:command.index("--network") + 2])
        self.assertIn("--read-only", command)
        self.assertEqual(command[command.index("--cap-drop") + 1], "ALL")
        self.assertEqual(command[command.index("--pull") + 1], "never")
        self.assertNotIn(bundle.decode("latin1"), " ".join(command))

    def test_terminal_control_is_acknowledged_and_exits_without_claiming(self) -> None:
        acknowledged: list[tuple[str, str]] = []
        cleaned: list[str] = []

        class Api:
            def __init__(self, *_args, **_kwargs) -> None:
                self.claimed = False

            def node_heartbeat(self, node_id, _payload):
                return {"control_command": {
                    "command": "STOP_AND_UNLINK", "command_id": "node_command_12345678",
                    "requested_at": "2026-08-29T00:00:00Z", "acknowledged": False,
                }}

            def acknowledge_node_revocation(self, node_id, command_id):
                acknowledged.append((node_id, command_id))
                return {"acknowledged": True}

            def claim_vista(self):
                self.claimed = True
                raise AssertionError("terminal nodes must never claim work")

            def close(self):
                pass

        with tempfile.TemporaryDirectory() as directory:
            config = WorkerConfig("https://example.test", Path(directory), "test", "node", 1, 0, {}, {}, 60)
            with patch("verico_worker.agent.VericoNodeApi", Api), \
                    patch("verico_worker.agent.ArtifactCache"), \
                    patch("verico_worker.agent.inspect_hardware", return_value={
                        "vram_available_mb": 0, "disk_available_bytes": 1,
                    }), patch("verico_worker.agent.current_runtime_capabilities", return_value=[]):
                run_forever(
                    config, node_token="vc_node_secret", node_id="node_12345678", signing_key=object(),
                    terminal_handler=cleaned.append,
                )
        self.assertEqual(acknowledged, [("node_12345678", "node_command_12345678")])
        self.assertEqual(cleaned, ["node_command_12345678"])

    def test_local_uninstall_signal_exits_without_heartbeat_or_claim(self) -> None:
        api_instances = []

        class Api:
            def __init__(self, *_args, **_kwargs) -> None:
                api_instances.append(self)

            def node_heartbeat(self, *_args, **_kwargs):
                raise AssertionError("a locally removed node must not send another heartbeat")

            def claim_vista(self):
                raise AssertionError("a locally removed node must not claim work")

            def close(self):
                pass

        with tempfile.TemporaryDirectory() as directory:
            config = WorkerConfig("https://example.test", Path(directory), "test", "node", 1, 0, {}, {}, 60)
            with patch("verico_worker.agent.VericoNodeApi", Api), patch("verico_worker.agent.ArtifactCache"):
                run_forever(
                    config, node_token="vc_node_secret", node_id="node_12345678", signing_key=object(),
                    shutdown_provider=lambda: True,
                )
        self.assertEqual(len(api_instances), 1)

    def test_local_uninstall_cancels_active_sandbox_and_never_submits_output(self) -> None:
        api = Mock()
        lease = SimpleNamespace(lease_id="lease_12345678", execution_token="execution_secret")

        def cancelled_execution(_lease, _config, _cache, cancellation_event):
            self.assertTrue(cancellation_event.wait(2), "the local shutdown marker must cancel execution")
            raise ExecutionCancelled("cancelled by local uninstall")

        with patch("verico_worker.agent.execute_vista", side_effect=cancelled_execution):
            with self.assertRaises(LeaseLost):
                _execute_vista_lease(
                    api, object(), lease, Mock(max_job_seconds=60), Mock(), shutdown_provider=lambda: True,
                )
        api.complete_vista.assert_not_called()

    def test_dynamic_python_archive_rejects_host_path_traversal(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            archive_path = root / "task.zip"
            with zipfile.ZipFile(archive_path, "w") as archive:
                archive.writestr("../outside", b"unsafe")
                for name in (
                    "manifest.json", "function.pkl", "vendor/cloudpickle/__init__.py",
                    "vendor/cloudpickle/cloudpickle.py", "vendor/cloudpickle/LICENSE",
                ):
                    archive.writestr(name, b"x")
            destination = root / "bundle"
            destination.mkdir()
            with self.assertRaisesRegex(ValueError, "unsafe path"):
                _extract_bundle(archive_path, destination)
            self.assertFalse((root / "outside").exists())

    def test_linear_runner_trains_known_function_deterministically(self) -> None:
        input_jsonl = "".join(
            json.dumps({"id": f"p{x}", "x": str(x), "y": str(3 * x + 2)}, separators=(",", ":")) + "\n"
            for x in range(-20, 21)
        )
        first, metrics = train_linear_regression(input_jsonl)
        second, _ = train_linear_regression(input_jsonl)
        self.assertEqual(first, second)
        self.assertEqual(json.loads(first), {
            "id": "linear-model", "intercept": "2", "mse": "0", "samples": 41, "slope": "3",
        })
        self.assertEqual(metrics, {"samples": 41, "runner_version": RUNNER_VERSION})

    def test_linear_runner_rejects_non_string_training_values(self) -> None:
        with self.assertRaisesRegex(ValueError, "decimal strings"):
            train_linear_regression('{"id":"a","x":0,"y":"2"}\n{"id":"b","x":"1","y":"5"}\n')

    def test_base_worker_is_ready_without_hugging_face_or_network_probe(self) -> None:
        hardware = {
            "disk_available_bytes": 2_147_483_648, "gpu_count": 0,
            "accelerator_runtime_version": None, "compute_capability": None,
        }
        with patch("verico_worker.hardware.inspect_hardware", return_value=hardware), \
                patch("verico_worker.hardware.importlib.util.find_spec", return_value=None), \
                patch("verico_worker.hardware._optional_hf_runtime_available", return_value=False), \
                patch("verico_worker.hardware.shutil.which", return_value=None), \
                patch("httpx.get", side_effect=AssertionError("compatibility must not probe the internet")):
            report = run_compatibility_suite(0, check_network=True)
        checks = {item["code"]: item for item in report["health_report"]["checks"]}
        self.assertEqual(report["health_report"]["overall_status"], "PASS")
        self.assertEqual(checks["approved_runner"]["status"], "PASS")
        self.assertEqual(checks["optional_huggingface_runner"]["status"], "WARN")
        self.assertNotIn("artifact_network", checks)
        self.assertFalse(report["benchmark_profile"]["tensor_sanity_passed"])
        self.assertIsNone(report["benchmark_profile"]["fp16_matmul_tflops"])
        self.assertIn("PYTHON_BUILTIN", report["runtime_capabilities"])
        self.assertIn("vista.builtin.linear-regression.v1", report["runtime_capabilities"])
        self.assertNotIn("PYTHON_TRANSFORMERS", report["runtime_capabilities"])
        self.assertNotIn("CUDA", report["runtime_capabilities"])
        self.assertNotIn("FP16", report["runtime_capabilities"])

    def test_detected_gpu_without_usable_cuda_remains_cpu_ready(self) -> None:
        hardware = {
            "disk_available_bytes": 2_147_483_648, "gpu_count": 1,
            "accelerator_runtime_version": None, "compute_capability": None,
        }

        class Tensor:
            def __matmul__(self, _other):
                return self

        torch = SimpleNamespace(
            cuda=SimpleNamespace(is_available=lambda: False),
            float16=object(), float32=object(), manual_seed=lambda _seed: None,
            randn=lambda *_args, **_kwargs: Tensor(),
            isfinite=lambda _tensor: SimpleNamespace(all=lambda: SimpleNamespace(item=lambda: True)),
        )

        def find_spec(name: str):
            return object() if name == "torch" else None

        with patch("verico_worker.hardware.inspect_hardware", return_value=hardware), \
                patch("verico_worker.hardware.importlib.util.find_spec", side_effect=find_spec), \
                patch("verico_worker.hardware._optional_hf_runtime_available", return_value=False), \
                patch("verico_worker.hardware.shutil.which", return_value=None), \
                patch.dict(sys.modules, {"torch": torch}):
            report = run_compatibility_suite(0)
        checks = {item["code"]: item for item in report["health_report"]["checks"]}
        self.assertEqual(report["health_report"]["overall_status"], "PASS")
        self.assertEqual(checks["gpu_runtime"]["status"], "WARN")
        self.assertTrue(report["benchmark_profile"]["tensor_sanity_passed"])
        self.assertIsNone(report["benchmark_profile"]["fp16_matmul_tflops"])
        self.assertNotIn("CUDA", report["runtime_capabilities"])
        self.assertNotIn("FP16", report["runtime_capabilities"])

    def test_broken_nvidia_inventory_fails_closed_to_cpu_hardware(self) -> None:
        with patch("verico_worker.hardware.shutil.which", return_value="nvidia-smi"), \
                patch("verico_worker.hardware.subprocess.run", side_effect=subprocess.CalledProcessError(1, [])):
            hardware = inspect_hardware(0)
        self.assertEqual(hardware["gpu_count"], 0)
        self.assertEqual(hardware["gpu_vendor"], "None")
        self.assertIsNone(hardware["accelerator_runtime_version"])
        hardware["disk_available_bytes"] = 2_147_483_648
        with patch("verico_worker.hardware.inspect_hardware", return_value=hardware), \
                patch("verico_worker.hardware.importlib.util.find_spec", return_value=None), \
                patch("verico_worker.hardware._optional_hf_runtime_available", return_value=False), \
                patch(
                    "verico_worker.hardware.shutil.which",
                    side_effect=lambda name: "nvidia-smi" if name == "nvidia-smi" else None,
                ):
            report = run_compatibility_suite(0)
        checks = {item["code"]: item for item in report["health_report"]["checks"]}
        self.assertEqual(report["health_report"]["overall_status"], "PASS")
        self.assertEqual(checks["gpu_inventory"]["status"], "WARN")
        self.assertTrue(checks["gpu_inventory"]["remediation"])

    def test_heartbeat_capabilities_do_not_infer_cuda_from_inventory(self) -> None:
        hardware = {
            "gpu_count": 1, "accelerator_runtime_version": None, "compute_capability": None,
        }

        def find_spec(name: str):
            return object() if name == "verico_worker.linear_runner" else None

        with patch("verico_worker.hardware.importlib.util.find_spec", side_effect=find_spec), \
                patch("verico_worker.hardware._optional_hf_runtime_available", return_value=False), \
                patch("verico_worker.python_task_executor.python_task_runtime_available", return_value=False):
            capabilities = current_runtime_capabilities(hardware)
        self.assertIn("PYTHON_BUILTIN", capabilities)
        self.assertNotIn("CUDA", capabilities)
        self.assertNotIn("FP16", capabilities)

    def test_partial_hugging_face_extra_is_not_advertised(self) -> None:
        def find_spec(name: str):
            return None if name == "safetensors" else object()

        _optional_hf_runtime_available.cache_clear()
        try:
            with patch("verico_worker.hardware.importlib.util.find_spec", side_effect=find_spec):
                self.assertFalse(_optional_hf_runtime_available())
        finally:
            _optional_hf_runtime_available.cache_clear()

    def test_vista_executor_routes_linear_lease_to_local_builtin(self) -> None:
        cache = Mock()
        lease = SimpleNamespace(
            input_jsonl='{"id":"a","x":"0","y":"2"}\n{"id":"b","x":"1","y":"5"}\n',
            manifest=SimpleNamespace(
                security_policy={"requester_code_allowed": False, "class_a_only": True},
                runtime=SimpleNamespace(network_during_execution=False),
            ),
            vwu=SimpleNamespace(
                entrypoint="verico.builtin.linear-regression.train",
                arguments=SimpleNamespace(task="linear-regression", sample_count=2),
            ),
        )
        result = execute_vista(lease, Mock(), cache)
        self.assertEqual(json.loads(result.output_jsonl)["slope"], "3")
        self.assertEqual(result.measurements["runner_version"], RUNNER_VERSION)
        cache.acquire_huggingface.assert_not_called()

    def test_vista_executor_routes_authorized_dynamic_lease_to_oci_sandbox(self) -> None:
        lease = SimpleNamespace(
            manifest=SimpleNamespace(
                security_policy={
                    "requester_code_allowed": True, "class_a_only": True,
                    "network_during_execution": False,
                },
            ),
            vwu=SimpleNamespace(entrypoint="verico.python.map"),
        )
        expected = SimpleNamespace(output_jsonl='{"id":"a","result":"42"}\n')
        with patch("verico_worker.vista_executor.execute_python_task", return_value=expected) as sandbox:
            self.assertIs(execute_vista(lease, Mock(), Mock()), expected)
        sandbox.assert_called_once()

    def test_external_local_pause_reports_unavailable_without_changing_legacy_schedule(self) -> None:
        api = Mock()
        cache = Mock()
        cache.report.return_value = []
        config = Mock()
        config.available = True
        with patch("verico_worker.agent.inspect_hardware", return_value={
            "vram_available_mb": 1234, "disk_available_bytes": 5678,
        }):
            _report_status(api, config, cache, "node_12345678", False, True)
            _report_status(api, config, cache, "node_12345678", False, False)
        self.assertEqual(api.node_heartbeat.call_args_list[0].args[1]["availability"], "UNAVAILABLE")
        self.assertEqual(api.node_heartbeat.call_args_list[1].args[1]["availability"], "SCHEDULED")

    def test_canonical_json_is_recursive_and_compact(self) -> None:
        self.assertEqual(canonical_json({"z": 1, "a": {"y": 2, "b": 3}}), '{"a":{"b":3,"y":2},"z":1}')

    def test_receipt_signature_is_raw_p256_and_verifies(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            key = load_or_create_key(Path(directory) / "key.pem")
            receipt = {"version": 2, "protocol": "pomc-v0.2", "lease_id": "lease_test", "telemetry": {"duration_ms": 1}}
            raw = base64.urlsafe_b64decode(sign_receipt(key, receipt) + "==")
            self.assertEqual(len(raw), 64)
            r, s = int.from_bytes(raw[:32], "big"), int.from_bytes(raw[32:], "big")
            key.public_key().verify(encode_dss_signature(r, s), canonical_json(receipt).encode(), ec.ECDSA(hashes.SHA256()))

    def test_mock_runner_is_deterministic(self) -> None:
        lease = Lease(
            lease_id="lease_12345678", node_id="node_12345678", task_id="task_12345678", role="primary",
            job_id="job_12345678", nonce="n" * 24, generation=1, expires_at="2026-08-18T21:00:00Z",
            model_id="verico/mock-v1", workload_kind="verico.mock.v1",
            runtime_digest="sha256:" + "0" * 63 + "1", input_sha256="0" * 64,
            input_jsonl='{"id":"p1","prompt":"hello"}\n', max_output_tokens=32,
            deadline_at="2026-08-18T22:00:00Z", manifest_hash="1" * 64,
            manifest={"trace": {"interval_weights": [133]}}, challenge_commitment="2" * 64,
            verification_mode="trace-economic", receipt_version=2, protocol="pomc-v0.2", network_allowed=False,
        )
        with tempfile.TemporaryDirectory() as directory:
            config = WorkerConfig("https://example.test", Path(directory), "test", "node", 1, 0, {}, {}, 60)
            first = execute(lease, config)
            second = execute(lease, config)
        self.assertEqual(first.output_jsonl, second.output_jsonl)
        self.assertEqual(set(json.loads(first.output_jsonl)), {"id", "text"})
        self.assertEqual(merkle_root(first.trace_leaves), merkle_root(second.trace_leaves))
        self.assertEqual(merkle_openings(first.trace_leaves)[0].path, [])

    def test_config_rejects_mutable_runtime_tag(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "worker.toml"
            path.write_text(
                'api_url="https://example.test"\nstate_dir="/tmp/verico-test"\nregion="test"\nnode_name="node"\n[runtime_images]\n"sha256:' + "a" * 64 + '"="registry.example/runner:latest"\n',
                encoding="utf-8",
            )
            with self.assertRaises(ValueError):
                WorkerConfig.load(path)

    def test_config_api_url_can_be_scoped_to_the_dashboard_origin(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "worker.toml"
            path.write_text(
                'api_url="https://old.example"\nstate_dir=' + json.dumps(directory)
                + '\nregion="test"\nnode_name="node"\n',
                encoding="utf-8",
            )
            previous = os.environ.get("VERICO_API_URL")
            os.environ["VERICO_API_URL"] = "https://new.example/"
            try:
                self.assertEqual(WorkerConfig.load(path).api_url, "https://new.example")
            finally:
                if previous is None:
                    os.environ.pop("VERICO_API_URL", None)
                else:
                    os.environ["VERICO_API_URL"] = previous

    def test_merkle_openings_cover_odd_tree_and_reject_tampering(self) -> None:
        leaves = [
            TraceLeaf(
                job_id="job_12345678", index=index, weight=index + 1,
                relation="verico.mock.prompt.v1", input_sha256=f"{index + 1:064x}",
                output_sha256=f"{index + 11:064x}",
                input={"id": f"p{index}", "prompt": f"prompt {index}"},
                output={"id": f"p{index}", "text": f"mock:{index}"},
            )
            for index in range(3)
        ]
        root = merkle_root(leaves)
        openings = merkle_openings(leaves)
        self.assertTrue(all(verify_opening(opening, root) for opening in openings))
        tampered = openings[1].model_copy(deep=True)
        tampered.leaf.output["text"] = "tampered"
        self.assertFalse(verify_opening(tampered, root))


if __name__ == "__main__":
    unittest.main()
