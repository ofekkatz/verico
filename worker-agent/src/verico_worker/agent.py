from __future__ import annotations

import datetime as dt
import hashlib
import random
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable

from .api import NodeRemovalRequested, VericoNodeApi
from .cache import ArtifactCache
from .config import WorkerConfig, write_private
from .executor import execute
from .hardware import current_runtime_capabilities, inspect_hardware, run_compatibility_suite
from .keys import canonical_json, load_or_create_key, public_jwk, sign_receipt, verify_coordinator_lease
from .models import SignedVistaLease, VistaLease
from .proof import merkle_openings, merkle_root
from .process import ExecutionCancelled
from .vista_executor import execute_vista


LEASE_HEARTBEAT_SECONDS = 10


def enroll(config: WorkerConfig, enrollment_token: str) -> dict[str, Any]:
    config.prepare_state()
    if config.token_path.exists():
        raise RuntimeError("Node is already enrolled; remove its token only after revoking it server-side")
    key = load_or_create_key(config.key_path)
    report = run_compatibility_suite(config.gpu_index, check_network=True)
    hardware = report["hardware"]
    api = VericoNodeApi(config.api_url)
    registration = {
        "name": config.node_name,
        "public_key_jwk": public_jwk(key),
        "region": config.region,
        "hardware": hardware,
        "benchmark_profile": report["benchmark_profile"],
        "health_report": report["health_report"],
        "runtime_capabilities": report["runtime_capabilities"],
        "verification_capabilities": report["verification_capabilities"],
        "preferences": config.preferences_payload(hardware["vram_total_mb"]),
    }
    try:
        result = api.register_vista(enrollment_token, registration)
    finally:
        api.close()
    write_private(config.token_path, result["token"] + "\n")
    write_private(config.node_id_path, result["node"]["id"] + "\n")
    return result["node"]


def run_forever(
    config: WorkerConfig,
    *,
    node_token: str | None = None,
    node_id: str | None = None,
    signing_key: Any | None = None,
    availability_provider: Callable[[], bool] | None = None,
    terminal_handler: Callable[[str], None] | None = None,
    shutdown_provider: Callable[[], bool] | None = None,
) -> None:
    """Run the provider loop with optional externally protected credentials.

    The optional values are a narrow integration seam for the one-click node
    service. The existing CLI keeps its file-based behavior unchanged.
    """
    config.prepare_state()
    key = signing_key or load_or_create_key(config.key_path)
    api = VericoNodeApi(config.api_url, node_token or config.read_node_token())
    cache = ArtifactCache(config.cache_dir, config.cache_limit_bytes, config.maximum_download_bytes)
    resolved_node_id = node_id or config.read_node_id()
    is_available = availability_provider or config.is_available_now
    should_shutdown = shutdown_provider or (lambda: False)
    next_status_report = 0.0
    try:
        while True:
            try:
                if should_shutdown():
                    return
                if time.monotonic() >= next_status_report:
                    status = _report_status(
                        api, config, cache, resolved_node_id, is_available(), availability_provider is not None,
                    )
                    command = _terminal_command(status)
                    if command:
                        _handle_terminal_command(
                            api, config, resolved_node_id, command, terminal_handler=terminal_handler,
                        )
                        return
                    next_status_report = time.monotonic() + 30
                if not is_available():
                    time.sleep(config.poll_seconds)
                    continue
                if should_shutdown():
                    return
                envelope = api.claim_vista()
                if envelope is None:
                    time.sleep(config.poll_seconds + random.random())
                    continue
                signed = SignedVistaLease.model_validate(envelope)
                verify_coordinator_lease(
                    signed.lease.model_dump(mode="json"), signed.coordinator_key_id,
                    signed.coordinator_public_key_jwk, signed.coordinator_signature_base64,
                    config.coordinator_keys_path,
                )
                _verify_vista_lease(signed.lease, resolved_node_id)
                _execute_vista_lease(
                    api, key, signed.lease, config, cache, shutdown_provider=should_shutdown,
                )
                next_status_report = 0.0
            except NodeRemovalRequested as removal:
                command = _terminal_command({"control_command": removal.control_command})
                if not command:
                    raise RuntimeError("Coordinator sent a malformed terminal node command") from removal
                _handle_terminal_command(
                    api, config, resolved_node_id, command, terminal_handler=terminal_handler,
                )
                return
            except LeaseLost:
                # Reconcile node control immediately. This path is intentionally
                # outside the broad retry handler so revocation cannot be delayed.
                if should_shutdown():
                    return
                next_status_report = 0.0
                continue
            except KeyboardInterrupt:
                return
            except Exception as error:
                print(f"worker error: {error}", flush=True)
                time.sleep(min(30.0, config.poll_seconds * 2 + random.random()))
    finally:
        api.close()


def _report_status(
    api: VericoNodeApi, config: WorkerConfig, cache: ArtifactCache, node_id: str,
    available: bool, external_availability: bool,
) -> dict[str, Any]:
    hardware = inspect_hardware(config.gpu_index)
    return api.node_heartbeat(node_id, {
        "availability": "AVAILABLE" if available else ("UNAVAILABLE" if external_availability or not config.available else "SCHEDULED"),
        "vram_available_mb": hardware["vram_available_mb"],
        "disk_available_bytes": hardware["disk_available_bytes"],
        "runtime_capabilities": current_runtime_capabilities(hardware),
        "cache_entries": cache.report(),
    })


class LeaseLost(RuntimeError):
    pass


def _terminal_command(payload: dict[str, Any]) -> dict[str, str] | None:
    command = payload.get("control_command")
    if command is None:
        return None
    if not isinstance(command, dict) or command.get("command") != "STOP_AND_UNLINK":
        raise RuntimeError("Coordinator returned an unsupported node control command")
    command_id = command.get("command_id")
    if not isinstance(command_id, str) or not command_id.startswith("node_command_") \
            or len(command_id) > 160 or not all(character.isalnum() or character in "_-" for character in command_id):
        raise RuntimeError("Coordinator returned a malformed terminal command id")
    return {"command": "STOP_AND_UNLINK", "command_id": command_id}


def _handle_terminal_command(
    api: VericoNodeApi, config: WorkerConfig, node_id: str, command: dict[str, str], *,
    terminal_handler: Callable[[str], None] | None,
) -> None:
    try:
        api.acknowledge_node_revocation(node_id, command["command_id"])
    except Exception as error:
        # Server-side scheduling and leases are already revoked. Never resume
        # compute merely because the acknowledgement response was lost.
        print(f"could not acknowledge terminal node command: {error}", flush=True)
    try:
        if terminal_handler:
            terminal_handler(command["command_id"])
        else:
            for path in (config.token_path, config.node_id_path, config.key_path):
                try:
                    path.unlink(missing_ok=True)
                except OSError as error:
                    print(f"could not remove protected node credential {path.name}: {error}", flush=True)
    except Exception as error:
        # Returning is terminal even when local cleanup needs a later repair.
        print(f"terminal node cleanup needs attention: {error}", flush=True)


def _verify_vista_lease(lease: VistaLease, node_id: str) -> None:
    if lease.node_id != node_id or lease.vwu.job_id != lease.job_id or lease.vwu.vwu_id != lease.vwu_id:
        raise RuntimeError("VISTA lease identity binding is invalid")
    expected_manifest_hash = hashlib.sha256(
        ("vista-manifest-v1\0" + canonical_json(lease.manifest.model_dump(mode="json"))).encode("utf-8")
    ).hexdigest()
    if expected_manifest_hash != lease.manifest_hash:
        raise RuntimeError("VISTA lease manifest hash is invalid")
    if dt.datetime.fromisoformat(lease.expires_at.replace("Z", "+00:00")) <= dt.datetime.now(dt.timezone.utc):
        raise RuntimeError("VISTA lease expired before execution")


def _execute_vista_lease(
    api: VericoNodeApi, key: Any, lease: VistaLease, config: WorkerConfig, cache: ArtifactCache,
    *, shutdown_provider: Callable[[], bool] | None = None,
) -> None:
    started_at = _utc_now()
    started_monotonic = time.monotonic()
    lease_lost = threading.Event()
    stop_heartbeat = threading.Event()

    def heartbeat() -> None:
        next_heartbeat = time.monotonic() + LEASE_HEARTBEAT_SECONDS
        while not stop_heartbeat.wait(0.25):
            if shutdown_provider is not None and shutdown_provider():
                lease_lost.set()
                return
            if time.monotonic() < next_heartbeat:
                continue
            try:
                api.heartbeat_vista(lease.lease_id, lease.execution_token)
            except Exception as error:
                print(f"VISTA lease heartbeat failed: {error}", flush=True)
                lease_lost.set()
                return
            next_heartbeat = time.monotonic() + LEASE_HEARTBEAT_SECONDS

    thread = threading.Thread(target=heartbeat, name=f"vista-heartbeat-{lease.lease_id}", daemon=True)
    thread.start()
    try:
        with ThreadPoolExecutor(max_workers=1, thread_name_prefix="vista-executor") as pool:
            result = pool.submit(execute_vista, lease, config, cache, lease_lost).result(
                timeout=config.max_job_seconds + 120,
            )
    except Exception as error:
        if lease_lost.is_set() or isinstance(error, ExecutionCancelled):
            raise LeaseLost("VISTA lease was revoked during execution") from error
        if not lease_lost.is_set():
            try:
                api.fail_vista(lease.lease_id, {
                    "execution_token": lease.execution_token,
                    "code": type(error).__name__[:80],
                    "reason": str(error)[:1000] or "Worker execution failed",
                })
            except Exception as report_error:
                print(f"could not report VISTA failure: {report_error}", flush=True)
        raise
    finally:
        stop_heartbeat.set()
        thread.join(timeout=5)
    if lease_lost.is_set():
        raise LeaseLost("VISTA lease was lost; stale output will not be submitted")
    finished_at = _utc_now()
    receipt_duration_ms = round((time.monotonic() - started_monotonic) * 1_000)
    output_hash = hashlib.sha256(result.output_jsonl.encode("utf-8")).hexdigest()
    configuration = {
        "runtime": lease.manifest.runtime.model_dump(mode="json"),
        "entrypoint": lease.vwu.entrypoint,
        "arguments": lease.vwu.arguments.model_dump(mode="json"),
        "seed": lease.vwu.seed,
        "numerical_policy": lease.manifest.numerical_policy,
    }
    configuration_hash = hashlib.sha256(canonical_json(configuration).encode("utf-8")).hexdigest()
    model_hashes = list(dict.fromkeys(artifact.content_hash for artifact in lease.vwu.model_references))
    receipt = {
        "version": 1,
        "protocol": "vista-receipt-v1",
        "job_manifest_hash": lease.manifest_hash,
        "vwu_id": lease.vwu_id,
        "lease_id": lease.lease_id,
        "node_id": lease.node_id,
        "attempt": lease.attempt,
        "role": lease.role,
        "input_hash": lease.vwu.input_references[0].content_hash,
        "model_artifact_hashes": model_hashes,
        "execution_configuration_hash": configuration_hash,
        "started_at": started_at,
        "finished_at": finished_at,
        "output_hash": output_hash,
        # Bind the measurement to the same full lease-execution interval as
        # the receipt timestamps, including verified artifact staging.
        "runtime_measurements": {**result.measurements, "duration_ms": receipt_duration_ms},
    }
    api.complete_vista(lease.lease_id, {
        "execution_token": lease.execution_token,
        "output_jsonl": result.output_jsonl,
        "receipt": receipt,
        "signature_base64": sign_receipt(key, receipt),
    })


def _execute_lease(api: VericoNodeApi, key: Any, lease: Any, config: WorkerConfig) -> None:
    started_at = _utc_now()
    lease_lost = threading.Event()
    stop_heartbeat = threading.Event()

    def heartbeat() -> None:
        while not stop_heartbeat.wait(55):
            try:
                api.heartbeat(lease.lease_id, lease.generation)
            except Exception as error:
                print(f"lease heartbeat failed: {error}", flush=True)
                lease_lost.set()
                return

    thread = threading.Thread(target=heartbeat, name=f"heartbeat-{lease.lease_id}", daemon=True)
    thread.start()
    try:
        with ThreadPoolExecutor(max_workers=1, thread_name_prefix="verico-executor") as pool:
            result = pool.submit(execute, lease, config).result(timeout=config.max_job_seconds + 30)
    finally:
        stop_heartbeat.set()
        thread.join(timeout=5)
    if lease_lost.is_set():
        raise RuntimeError("Lease was lost during execution; refusing to submit stale output")
    finished_at = _utc_now()
    output_sha256 = hashlib.sha256(result.output_jsonl.encode("utf-8")).hexdigest()
    trace_root = merkle_root(result.trace_leaves)
    total_compute_weight = sum(leaf.weight for leaf in result.trace_leaves)
    receipt = {
        "version": 2,
        "protocol": "pomc-v0.2",
        "job_id": lease.job_id,
        "task_id": lease.task_id,
        "lease_id": lease.lease_id,
        "nonce": lease.nonce,
        "node_id": _node_id_from_token_response_not_available(lease),
        "manifest_hash": lease.manifest_hash,
        "input_sha256": lease.input_sha256,
        "runtime_digest": lease.runtime_digest,
        "result_root": output_sha256,
        "output_sha256": output_sha256,
        "trace_root": trace_root,
        "trace_leaf_count": len(result.trace_leaves),
        "total_compute_weight": total_compute_weight,
        "verification_mode": lease.verification_mode,
        "started_at": started_at,
        "finished_at": finished_at,
        "telemetry": result.telemetry,
    }
    commitment = api.commit(lease.lease_id, {"receipt": receipt, "signature_base64": sign_receipt(key, receipt)})
    challenge_indices = commitment["challenge"]["indices"]
    if not isinstance(challenge_indices, list) or not all(isinstance(index, int) for index in challenge_indices):
        raise RuntimeError("Control plane returned a malformed proof challenge")
    openings = merkle_openings(result.trace_leaves)
    selected = [openings[index].model_dump() for index in challenge_indices]
    api.complete(lease.lease_id, {"output_jsonl": result.output_jsonl, "openings": selected})


def _node_id_from_token_response_not_available(lease: Any) -> str:
    # The control plane binds node_id into each lease response. Older development
    # leases omitted it, so this explicit failure prevents signing an unbound receipt.
    node_id = getattr(lease, "node_id", None)
    if not isinstance(node_id, str):
        raise RuntimeError("Lease response does not include node_id")
    return node_id


def _utc_now() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
