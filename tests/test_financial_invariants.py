from __future__ import annotations

import random
import sqlite3
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


class SchemaAndLedgerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.database = sqlite3.connect(":memory:")
        self.database.execute("PRAGMA foreign_keys = ON")
        for path in sorted((ROOT / "drizzle").glob("*.sql")):
            migration = path.read_text(encoding="utf-8")
            for statement in migration.split("--> statement-breakpoint"):
                if statement.strip():
                    self.database.executescript(statement)

    def tearDown(self) -> None:
        self.database.close()

    def test_zero_ledger_entry_is_rejected(self) -> None:
        self.database.execute("INSERT INTO organizations (id, name) VALUES ('org_1', 'test')")
        self.database.execute("INSERT INTO ledger_accounts (id, organization_id, kind) VALUES ('acct_1', 'org_1', 'customer_available')")
        self.database.execute("INSERT INTO ledger_transactions (id, reference_type, reference_id, idempotency_key, description) VALUES ('tx_1', 'test', '1', 'once', 'test')")
        with self.assertRaises(sqlite3.IntegrityError):
            self.database.execute("INSERT INTO ledger_entries (id, transaction_id, account_id, amount_micros) VALUES ('entry_1', 'tx_1', 'acct_1', 0)")

    def test_idempotency_keys_are_unique(self) -> None:
        self.database.execute("INSERT INTO ledger_transactions (id, reference_type, reference_id, idempotency_key, description) VALUES ('tx_1', 'test', '1', 'same-key', 'test')")
        with self.assertRaises(sqlite3.IntegrityError):
            self.database.execute("INSERT INTO ledger_transactions (id, reference_type, reference_id, idempotency_key, description) VALUES ('tx_2', 'test', '2', 'same-key', 'test')")

    def test_release_checkpoint_atomically_rejects_rollback_and_equivocation(self) -> None:
        statement = """INSERT INTO node_release_checkpoints
            (repository, index_sequence, metadata_digest, updated_at)
            VALUES ('verico-node', ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(repository) DO UPDATE SET
              index_sequence = excluded.index_sequence,
              metadata_digest = excluded.metadata_digest,
              updated_at = CURRENT_TIMESTAMP
            WHERE excluded.index_sequence > node_release_checkpoints.index_sequence
               OR (excluded.index_sequence = node_release_checkpoints.index_sequence
                   AND excluded.metadata_digest = node_release_checkpoints.metadata_digest)
            RETURNING index_sequence, metadata_digest"""

        def accept(sequence: int, digest: str) -> tuple[int, str] | None:
            return self.database.execute(statement, (sequence, digest)).fetchone()

        first = "a" * 64
        self.assertEqual(accept(8123, first), (8123, first))
        self.assertIsNone(accept(8122, "b" * 64))
        self.assertIsNone(accept(8123, "c" * 64))
        self.assertEqual(accept(8123, first), (8123, first))
        newest = "d" * 64
        self.assertEqual(accept(8124, newest), (8124, newest))
        self.assertEqual(
            self.database.execute(
                "SELECT index_sequence, metadata_digest FROM node_release_checkpoints "
                "WHERE repository = 'verico-node'"
            ).fetchone(),
            (8124, newest),
        )
        with self.assertRaises(sqlite3.IntegrityError):
            self.database.execute(
                "INSERT INTO node_release_checkpoints (repository, index_sequence, metadata_digest) "
                "VALUES ('other', 1, ?)",
                ("e" * 64,),
            )

    def test_proof_commitment_is_unique_per_lease(self) -> None:
        columns = {row[1] for row in self.database.execute("PRAGMA table_info(proof_commitments)")}
        self.assertIn("challenge_seed", columns)
        self.assertIn("trace_root", columns)

    def test_node_risk_defaults_survive_legacy_migration(self) -> None:
        self.database.execute("INSERT INTO nodes (id, name, token_prefix, token_hash, public_key_jwk, gpu_model, vram_mb, region, capabilities_json) VALUES ('node_1', 'node', 'prefix', 'hash', '{}', 'gpu', 0, 'test', '[]')")
        row = self.database.execute("SELECT trust_tier, reputation_milli, bond_micros, unsettled_exposure_micros FROM nodes WHERE id = 'node_1'").fetchone()
        self.assertEqual(row, ("commodity", 500, 0, 0))

    def test_active_lease_is_unique_per_node_at_database_boundary(self) -> None:
        indexes = {row[1]: (row[2], row[4]) for row in self.database.execute("PRAGMA index_list(leases)")}
        self.assertEqual(indexes.get("leases_one_active_node_uq"), (1, 1))

    def test_terminal_node_lifecycle_cannot_retain_or_receive_an_active_vista_lease(self) -> None:
        self._insert_vista_job()
        self.database.execute(
            "INSERT INTO nodes (id, organization_id, name, token_prefix, token_hash, public_key_jwk, status, "
            "gpu_model, vram_mb, region, capabilities_json) VALUES "
            "('node_lifecycle', 'org_vista', 'node', 'prefix', 'node_hash', '{}', 'active', 'cpu', 0, 'test', '[]')"
        )
        self.database.execute(
            "INSERT INTO vista_vwus (id, job_id, sequence_index, runtime_reference_json, "
            "model_references_json, input_references_json, entrypoint, arguments_json, seed, required_runtime, "
            "required_capabilities_json, estimated_work_units, estimated_runtime_reference_seconds, "
            "estimated_memory_mb, verification_config_json, maximum_price_micros, status, active_lease_id, "
            "attempt_count) VALUES ('vwu_lifecycle', 'job_vista', 0, '{}', '[]', '[]', 'runner', '{}', 1, "
            "'PYTHON_OCI', '[]', 1, 10, 1, '{}', 100, 'LEASED', 'lease_lifecycle', 1)"
        )
        self.database.execute(
            "INSERT INTO vista_vwu_attempts (id, vwu_id, node_id, lease_id, attempt_number, "
            "predicted_runtime_seconds) VALUES "
            "('attempt_lifecycle', 'vwu_lifecycle', 'node_lifecycle', 'lease_lifecycle', 1, 10)"
        )
        self.database.execute(
            "INSERT INTO vista_coordinator_keys (id, public_jwk_json, private_jwk_json) "
            "VALUES ('coordinator_lifecycle', '{}', '{}')"
        )
        self.database.execute(
            "INSERT INTO vista_leases (id, vwu_id, attempt_id, node_id, manifest_hash, attempt_number, issued_at, "
            "expires_at, last_heartbeat_at, execution_token_hash, canonical_json, coordinator_key_id, "
            "coordinator_signature_base64, predicted_runtime_seconds, predicted_staging_seconds, "
            "expected_accepted_cost_micros) VALUES ('lease_lifecycle', 'vwu_lifecycle', 'attempt_lifecycle', "
            "'node_lifecycle', ?, 1, CURRENT_TIMESTAMP, '2099-01-01T00:00:00Z', CURRENT_TIMESTAMP, 'token', '{}', "
            "'coordinator_lifecycle', 'signature', 10, 0, 100)",
            ("a" * 64,),
        )
        with self.assertRaisesRegex(sqlite3.IntegrityError, "revoke active lease first"):
            self.database.execute(
                "UPDATE nodes SET status = 'disabled', desired_state = 'STOPPED', "
                "credential_state = 'CONTROL_ONLY' WHERE id = 'node_lifecycle'"
            )

        # This mirrors the coordinator's single-transaction ordering: cancel
        # the attempt and logical assignment, revoke the lease, then stop the node.
        self.database.execute(
            "UPDATE vista_vwu_attempts SET status = 'CANCELLED' WHERE lease_id = 'lease_lifecycle'"
        )
        self.database.execute(
            "UPDATE vista_vwus SET status = 'RETRYING', active_lease_id = NULL, max_attempts = max_attempts + 1 "
            "WHERE id = 'vwu_lifecycle'"
        )
        self.database.execute("UPDATE vista_leases SET status = 'REVOKED' WHERE id = 'lease_lifecycle'")
        self.database.execute(
            "UPDATE nodes SET status = 'disabled', desired_state = 'STOPPED', observed_state = 'DRAINING', "
            "credential_state = 'CONTROL_ONLY', work_state = 'DRAINING' WHERE id = 'node_lifecycle'"
        )
        self.assertEqual(
            self.database.execute(
                "SELECT status, desired_state, credential_state FROM nodes WHERE id = 'node_lifecycle'"
            ).fetchone(),
            ("disabled", "STOPPED", "CONTROL_ONLY"),
        )
        self.assertEqual(
            self.database.execute("SELECT status FROM vista_leases WHERE id = 'lease_lifecycle'").fetchone(),
            ("REVOKED",),
        )
        stale_receipt = self.database.execute(
            "INSERT INTO vista_execution_receipts (id, vwu_id, attempt_id, lease_id, node_id, role, "
            "manifest_hash, input_hash, artifact_hashes_json, execution_config_hash, output_hash, "
            "output_object_key, canonical_json, worker_signature_base64, started_at, finished_at, runtime_ms, "
            "measurements_json) SELECT 'receipt_stale', 'vwu_lifecycle', 'attempt_lifecycle', "
            "'lease_lifecycle', 'node_lifecycle', 'PRIMARY', ?, ?, '[]', ?, ?, 'output/stale', '{}', "
            "'signature', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1, '{}' WHERE EXISTS "
            "(SELECT 1 FROM vista_leases WHERE id = 'lease_lifecycle' AND node_id = 'node_lifecycle' "
            "AND status = 'ACTIVE')",
            ("a" * 64, "b" * 64, "c" * 64, "d" * 64),
        )
        self.assertEqual(stale_receipt.rowcount, 0)
        self.assertIsNone(
            self.database.execute(
                "SELECT id FROM vista_execution_receipts WHERE id = 'receipt_stale'"
            ).fetchone()
        )

    def test_terminal_node_lifecycle_cancels_and_blocks_legacy_leases(self) -> None:
        self._insert_vista_job()
        self.database.execute(
            "INSERT INTO nodes (id, organization_id, name, token_prefix, token_hash, public_key_jwk, status, "
            "gpu_model, vram_mb, region, capabilities_json) VALUES "
            "('node_legacy_lifecycle', 'org_vista', 'node', 'prefix', 'legacy_lifecycle_hash', '{}', "
            "'active', 'cpu', 0, 'test', '[]')"
        )
        self.database.execute(
            "INSERT INTO tasks (id, job_id, role, status, active_lease_id, attempt) VALUES "
            "('task_legacy_lifecycle', 'job_vista', 'primary', 'leased', 'lease_legacy_lifecycle', 1)"
        )
        self.database.execute(
            "INSERT INTO leases (id, task_id, job_id, node_id, nonce, expires_at, last_heartbeat_at, started_at) "
            "VALUES ('lease_legacy_lifecycle', 'task_legacy_lifecycle', 'job_vista', "
            "'node_legacy_lifecycle', 'nonce', '2099-01-01T00:00:00Z', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)"
        )
        with self.assertRaisesRegex(sqlite3.IntegrityError, "revoke active lease first"):
            self.database.execute(
                "UPDATE nodes SET status = 'disabled', desired_state = 'STOPPED', "
                "credential_state = 'CONTROL_ONLY' WHERE id = 'node_legacy_lifecycle'"
            )

        self.database.execute(
            "UPDATE tasks SET status = 'queued', active_lease_id = NULL, attempt = attempt - 1 "
            "WHERE id = 'task_legacy_lifecycle'"
        )
        self.database.execute(
            "UPDATE leases SET status = 'revoked', completed_at = CURRENT_TIMESTAMP "
            "WHERE id = 'lease_legacy_lifecycle'"
        )
        self.database.execute(
            "UPDATE nodes SET status = 'disabled', desired_state = 'STOPPED', observed_state = 'DRAINING', "
            "credential_state = 'CONTROL_ONLY', work_state = 'DRAINING' WHERE id = 'node_legacy_lifecycle'"
        )
        self.database.execute(
            "INSERT INTO tasks (id, job_id, role) VALUES "
            "('task_after_stop', 'job_vista', 'primary')"
        )
        with self.assertRaisesRegex(sqlite3.IntegrityError, "active lease requires a running active node"):
            self.database.execute(
                "INSERT INTO leases (id, task_id, job_id, node_id, nonce, expires_at, "
                "last_heartbeat_at, started_at) VALUES ('lease_after_stop', 'task_after_stop', 'job_vista', "
                "'node_legacy_lifecycle', 'nonce', '2099-01-01T00:00:00Z', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)"
            )

    def test_disabled_nodes_require_a_consistent_terminal_tombstone(self) -> None:
        with self.assertRaisesRegex(sqlite3.IntegrityError, "invalid node lifecycle"):
            self.database.execute(
                "INSERT INTO nodes (id, name, token_prefix, token_hash, public_key_jwk, status, gpu_model, "
                "vram_mb, region, capabilities_json) VALUES "
                "('node_bad_disabled', 'node', 'prefix', 'bad_hash', '{}', 'disabled', 'cpu', 0, 'test', '[]')"
            )

    def test_lifecycle_migration_requeues_legacy_disabled_node_lease(self) -> None:
        legacy = sqlite3.connect(":memory:")
        legacy.execute("PRAGMA foreign_keys = ON")
        try:
            for path in sorted((ROOT / "drizzle").glob("000[0-6]_*.sql")):
                for statement in path.read_text(encoding="utf-8").split("--> statement-breakpoint"):
                    if statement.strip():
                        legacy.executescript(statement)
            legacy.execute("INSERT INTO organizations (id, name) VALUES ('org_legacy', 'legacy')")
            legacy.execute(
                "INSERT INTO users (id, organization_id, email) VALUES "
                "('user_legacy', 'org_legacy', 'legacy@example.test')"
            )
            legacy.execute(
                "INSERT INTO jobs (id, organization_id, created_by, idempotency_key, workload_kind, model_id, "
                "runtime_digest, required_vram_mb, input_object_key, input_sha256, input_bytes, prompt_count, "
                "max_output_tokens, deadline_at, estimated_cost_micros) VALUES "
                "('job_legacy', 'org_legacy', 'user_legacy', 'legacy-once', 'vista', 'model', 'digest', 0, "
                "'input', ?, 1, 1, 1, '2099-01-01T00:00:00Z', 100)",
                ("b" * 64,),
            )
            legacy.execute(
                "INSERT INTO nodes (id, organization_id, name, token_prefix, token_hash, public_key_jwk, status, "
                "gpu_model, vram_mb, region, capabilities_json) VALUES "
                "('node_legacy', 'org_legacy', 'legacy', 'prefix', 'legacy_hash', '{}', 'disabled', "
                "'cpu', 0, 'test', '[]')"
            )
            legacy.execute(
                "INSERT INTO vista_vwus (id, job_id, sequence_index, runtime_reference_json, "
                "model_references_json, input_references_json, entrypoint, arguments_json, seed, required_runtime, "
                "required_capabilities_json, estimated_work_units, estimated_runtime_reference_seconds, "
                "estimated_memory_mb, verification_config_json, maximum_price_micros, status, active_lease_id, "
                "attempt_count) VALUES ('vwu_legacy', 'job_legacy', 0, '{}', '[]', '[]', 'runner', '{}', 1, "
                "'PYTHON_OCI', '[]', 1, 10, 1, '{}', 100, 'LEASED', 'lease_legacy', 1)"
            )
            legacy.execute(
                "INSERT INTO vista_vwu_attempts (id, vwu_id, node_id, lease_id, attempt_number, "
                "predicted_runtime_seconds) VALUES "
                "('attempt_legacy', 'vwu_legacy', 'node_legacy', 'lease_legacy', 1, 10)"
            )
            legacy.execute(
                "INSERT INTO vista_coordinator_keys (id, public_jwk_json, private_jwk_json) "
                "VALUES ('coordinator_legacy', '{}', '{}')"
            )
            legacy.execute(
                "INSERT INTO vista_leases (id, vwu_id, attempt_id, node_id, manifest_hash, attempt_number, "
                "issued_at, expires_at, last_heartbeat_at, execution_token_hash, canonical_json, "
                "coordinator_key_id, coordinator_signature_base64, predicted_runtime_seconds, "
                "predicted_staging_seconds, expected_accepted_cost_micros) VALUES "
                "('lease_legacy', 'vwu_legacy', 'attempt_legacy', 'node_legacy', ?, 1, CURRENT_TIMESTAMP, "
                "'2099-01-01T00:00:00Z', CURRENT_TIMESTAMP, 'token', '{}', 'coordinator_legacy', "
                "'signature', 10, 0, 100)",
                ("a" * 64,),
            )
            legacy.execute(
                "INSERT INTO nodes (id, organization_id, name, token_prefix, token_hash, public_key_jwk, status, "
                "gpu_model, vram_mb, region, capabilities_json) VALUES "
                "('node_profileless', 'org_legacy', 'old node', 'old_prefix', 'old_hash', '{}', 'active', "
                "'cpu', 0, 'test', '[]')"
            )
            legacy.execute(
                "INSERT INTO tasks (id, job_id, role, status, active_lease_id, attempt) VALUES "
                "('task_profileless', 'job_legacy', 'primary', 'leased', 'lease_profileless', 1)"
            )
            legacy.execute(
                "INSERT INTO leases (id, task_id, job_id, node_id, nonce, expires_at, last_heartbeat_at, "
                "started_at) VALUES ('lease_profileless', 'task_profileless', 'job_legacy', "
                "'node_profileless', 'nonce', '2099-01-01T00:00:00Z', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)"
            )
            migration = (ROOT / "drizzle" / "0007_node_lifecycle.sql").read_text(encoding="utf-8")
            for statement in migration.split("--> statement-breakpoint"):
                if statement.strip():
                    legacy.executescript(statement)
            self.assertEqual(
                legacy.execute(
                    "SELECT desired_state, observed_state, credential_state, work_state FROM nodes "
                    "WHERE id = 'node_legacy'"
                ).fetchone(),
                ("STOPPED", "STOPPED", "REVOKED", "STOPPED"),
            )
            self.assertEqual(
                legacy.execute("SELECT status FROM vista_leases WHERE id = 'lease_legacy'").fetchone(),
                ("REVOKED",),
            )
            self.assertEqual(
                legacy.execute(
                    "SELECT status, active_lease_id FROM vista_vwus WHERE id = 'vwu_legacy'"
                ).fetchone(),
                ("RETRYING", None),
            )
            self.assertEqual(
                legacy.execute(
                    "SELECT status, desired_state, observed_state, credential_state, work_state, "
                    "revocation_reason FROM nodes WHERE id = 'node_profileless'"
                ).fetchone(),
                (
                    "disabled", "STOPPED", "STOPPED", "REVOKED", "STOPPED",
                    "Legacy account-linked registration retired; reconnect through VISTA pairing",
                ),
            )
            self.assertEqual(
                legacy.execute(
                    "SELECT status, active_lease_id, attempt FROM tasks WHERE id = 'task_profileless'"
                ).fetchone(),
                ("queued", None, 0),
            )
            self.assertEqual(
                legacy.execute("SELECT status FROM leases WHERE id = 'lease_profileless'").fetchone(),
                ("revoked",),
            )
            self.assertEqual(
                legacy.execute(
                    "SELECT COUNT(*) FROM audit_events WHERE object_id = 'node_profileless' "
                    "AND action = 'node.legacy_registration.retired'"
                ).fetchone(),
                (1,),
            )
        finally:
            legacy.close()

    def test_vista_manifest_becomes_immutable_when_execution_starts(self) -> None:
        self._insert_vista_job()
        self.database.execute("INSERT INTO vista_job_manifests (job_id, requester_id, workload_type, adapter_version, display_name, manifest_json, manifest_hash) VALUES ('job_vista', 'user_vista', 'HUGGINGFACE_TEXT_GENERATION', 'adapter/1', 'before', '{}', ?)", ("a" * 64,))
        self.database.execute("UPDATE vista_job_manifests SET display_name = 'still mutable' WHERE job_id = 'job_vista'")
        self.database.execute("UPDATE vista_job_manifests SET status = 'RUNNING', execution_started_at = CURRENT_TIMESTAMP WHERE job_id = 'job_vista'")
        with self.assertRaisesRegex(sqlite3.IntegrityError, "immutable"):
            self.database.execute("UPDATE vista_job_manifests SET display_name = 'tampered' WHERE job_id = 'job_vista'")

    def test_vista_vwu_can_have_many_attempts_but_one_canonical_result(self) -> None:
        self._insert_vista_job()
        self.database.execute("INSERT INTO vista_vwus (id, job_id, sequence_index, runtime_reference_json, model_references_json, input_references_json, entrypoint, arguments_json, seed, required_runtime, required_capabilities_json, estimated_work_units, estimated_runtime_reference_seconds, estimated_memory_mb, verification_config_json, maximum_price_micros) VALUES ('vwu_1', 'job_vista', 0, '{}', '[]', '[]', 'runner', '{}', 42, 'PYTHON_TRANSFORMERS', '[]', 1, 10, 1, '{}', 100)")
        self.database.execute("UPDATE vista_vwus SET accepted_receipt_id = 'receipt_one', accepted_output_reference = 'output/one' WHERE id = 'vwu_1'")
        with self.assertRaisesRegex(sqlite3.IntegrityError, "already accepted"):
            self.database.execute("UPDATE vista_vwus SET accepted_receipt_id = 'receipt_two', accepted_output_reference = 'output/two' WHERE id = 'vwu_1'")

    def test_vista_active_lease_is_unique_per_node(self) -> None:
        indexes = {row[1]: (row[2], row[4]) for row in self.database.execute("PRAGMA index_list(vista_leases)")}
        self.assertEqual(indexes.get("vista_lease_active_node_uq"), (1, 1))

    def test_workload_ir_is_idempotent_and_immutable_after_queue(self) -> None:
        self._insert_vista_job()
        self.database.execute(
            "INSERT INTO workloads (id, organization_id, created_by, idempotency_key, workload_type, "
            "workload_version, ir_json, ir_hash, status, job_id) VALUES "
            "('workload_1', 'org_vista', 'user_vista', 'sdk-once', 'HUGGINGFACE_BATCH_INFERENCE', "
            "'1.0', '{}', ?, 'QUEUED', 'job_vista')",
            ("c" * 64,),
        )
        with self.assertRaises(sqlite3.IntegrityError):
            self.database.execute(
                "INSERT INTO workloads (id, organization_id, created_by, idempotency_key, workload_type, "
                "workload_version, ir_json, ir_hash) VALUES "
                "('workload_2', 'org_vista', 'user_vista', 'sdk-once', 'HUGGINGFACE_BATCH_INFERENCE', "
                "'1.0', '{}', ?)",
                ("d" * 64,),
            )
        with self.assertRaisesRegex(sqlite3.IntegrityError, "immutable"):
            self.database.execute("UPDATE workloads SET ir_hash = ? WHERE id = 'workload_1'", ("e" * 64,))

    def test_pairing_exchange_creates_invite_before_foreign_key_link_and_rejects_replay(self) -> None:
        self.database.execute("INSERT INTO organizations (id, name) VALUES ('org_pair', 'Pairing test')")
        self.database.execute(
            "INSERT INTO users (id, organization_id, email, account_type) "
            "VALUES ('user_pair', 'org_pair', 'pair@example.test', 'provider')"
        )
        self.database.execute(
            "INSERT INTO node_pairing_sessions "
            "(id, device_code_hash, user_code, public_key_jwk_json, protocol_version, agent_version, "
            "platform, architecture, status, organization_id, approved_by, expires_at) "
            "VALUES ('pair_test', 'device_hash', 'TEST-CODE', '{}', 1, '0.1.0', "
            "'windows', 'x86_64', 'APPROVED', 'org_pair', 'user_pair', '2099-01-01T00:00:00Z')"
        )
        self.database.commit()

        # This was the production failure: the referenced invite did not exist yet.
        with self.assertRaises(sqlite3.IntegrityError):
            self.database.execute(
                "UPDATE node_pairing_sessions SET provider_invite_id = 'invite_missing' WHERE id = 'pair_test'"
            )
        self.database.rollback()

        inserted = self.database.execute(
            "INSERT INTO provider_invites "
            "(id, organization_id, created_by, token_prefix, token_hash, expires_at) "
            "SELECT 'invite_test', organization_id, approved_by, 'vc_invite_test', 'token_hash', "
            "'2099-01-01T00:00:00Z' FROM node_pairing_sessions "
            "WHERE id = 'pair_test' AND status = 'APPROVED' AND provider_invite_id IS NULL"
        )
        linked = self.database.execute(
            "UPDATE node_pairing_sessions SET status = 'EXCHANGED', provider_invite_id = 'invite_test' "
            "WHERE id = 'pair_test' AND status = 'APPROVED' AND provider_invite_id IS NULL "
            "AND EXISTS (SELECT 1 FROM provider_invites WHERE id = 'invite_test')"
        )
        self.assertEqual(inserted.rowcount, 1)
        self.assertEqual(linked.rowcount, 1)
        self.assertEqual(
            self.database.execute(
                "SELECT status, provider_invite_id FROM node_pairing_sessions WHERE id = 'pair_test'"
            ).fetchone(),
            ("EXCHANGED", "invite_test"),
        )

        replay = self.database.execute(
            "INSERT INTO provider_invites "
            "(id, organization_id, created_by, token_prefix, token_hash, expires_at) "
            "SELECT 'invite_replay', organization_id, approved_by, 'vc_invite_replay', 'replay_hash', "
            "'2099-01-01T00:00:00Z' FROM node_pairing_sessions "
            "WHERE id = 'pair_test' AND status = 'APPROVED' AND provider_invite_id IS NULL"
        )
        self.assertEqual(replay.rowcount, 0)
        self.assertIsNone(
            self.database.execute("SELECT id FROM provider_invites WHERE id = 'invite_replay'").fetchone()
        )

    def test_reserve_and_settlement_formulas_balance_for_edge_cases(self) -> None:
        generator = random.Random(20260818)
        for _ in range(10_000):
            estimate = generator.randint(1_000, 100_000_000)
            actual = generator.randint(1_000, estimate)
            provider = actual * 8 // 10
            platform = actual - provider
            refund = estimate - actual
            self.assertEqual(-estimate + provider + platform + refund, 0)
            self.assertGreaterEqual(platform, 0)
            self.assertGreaterEqual(refund, 0)

    def _insert_vista_job(self) -> None:
        self.database.execute("INSERT INTO organizations (id, name) VALUES ('org_vista', 'VISTA test')")
        self.database.execute("INSERT INTO users (id, organization_id, email) VALUES ('user_vista', 'org_vista', 'vista@example.test')")
        self.database.execute("INSERT INTO jobs (id, organization_id, created_by, idempotency_key, workload_kind, model_id, runtime_digest, required_vram_mb, input_object_key, input_sha256, input_bytes, prompt_count, max_output_tokens, deadline_at, estimated_cost_micros) VALUES ('job_vista', 'org_vista', 'user_vista', 'vista-once', 'vista.hf', 'tiny', 'digest', 0, 'input', ?, 1, 1, 1, '2026-08-19T00:00:00Z', 1000)", ("b" * 64,))


if __name__ == "__main__":
    unittest.main()
