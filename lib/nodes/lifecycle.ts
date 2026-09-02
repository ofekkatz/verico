import { randomId } from "../crypto";
import { rawDb } from "../db";

export type NodeDesiredState = "RUNNING" | "PAUSED" | "STOPPED";
export type NodeObservedState = "REGISTERING" | "READY" | "BUSY" | "PAUSED" | "DRAINING" | "STOPPED" | "OFFLINE";
export type NodeCredentialState = "ACTIVE" | "CONTROL_ONLY" | "REVOKED";
export type NodeWorkState = "IDLE" | "LEASED" | "DRAINING" | "STOPPED";

export type NodeLifecycle = {
  node_id: string;
  desired_state: NodeDesiredState;
  observed_state: NodeObservedState;
  credential_state: NodeCredentialState;
  work_state: NodeWorkState;
  revocation_command_id: string | null;
  revocation_reason: string | null;
  revocation_requested_at: string | null;
  revocation_acknowledged_at: string | null;
  revoked_at: string | null;
  control_credential_expires_at: string | null;
};

export type NodeLifecycleAudit = {
  actorType: string;
  actorId: string;
  action: "vista.node.revocation.requested" | "node.revocation.acknowledged" | "node.self_revoked";
  requestId: string;
  metadata?: Record<string, unknown>;
};

/**
 * Make a node immediately ineligible and revoke its sole active lease.
 *
 * The bearer remains usable only by the narrow status/acknowledgement channel
 * until the outbound-only node observes STOP_AND_UNLINK. No requester work API
 * accepts CONTROL_ONLY credentials.
 */
export async function requestNodeRevocation(
  nodeId: string, reason: string, audit?: NodeLifecycleAudit,
): Promise<NodeLifecycle | null> {
  const existing = await nodeLifecycle(nodeId);
  if (!existing) return null;

  const commandId = existing.revocation_command_id ?? randomId("node_command");
  const db = rawDb();
  const statements: D1PreparedStatement[] = [
    db.prepare(`UPDATE vista_node_preferences SET available = 0,
      updated_at = CURRENT_TIMESTAMP WHERE node_id = ?`).bind(nodeId),
    db.prepare(`UPDATE vista_node_profiles SET availability = 'UNAVAILABLE',
      readiness_status = 'OFFLINE', updated_at = CURRENT_TIMESTAMP WHERE node_id = ?`).bind(nodeId),
    db.prepare(`UPDATE node_pairing_sessions SET onboarding_state = 'OFFLINE',
      updated_at = CURRENT_TIMESTAMP WHERE node_id = ?`).bind(nodeId),
    // These set-based statements execute in the same D1 transaction as the
    // lifecycle transition below. If a claim commits first they see and revoke
    // that lease; if this transaction commits first the claim's node predicate fails.
    db.prepare(`UPDATE vista_vwu_attempts SET status = 'CANCELLED', completed_at = CURRENT_TIMESTAMP,
      failure_reason = 'Provider node was unlinked; attempt cancelled by the coordinator'
      WHERE status IN ('LEASED','RUNNING') AND lease_id IN
        (SELECT id FROM vista_leases WHERE node_id = ? AND status = 'ACTIVE')`).bind(nodeId),
    db.prepare(`UPDATE vista_vwus SET status = 'RETRYING', active_lease_id = NULL,
      max_attempts = MAX(max_attempts, attempt_count + 1),
      failure_reason = 'Provider node was unlinked; work safely requeued', updated_at = CURRENT_TIMESTAMP
      WHERE accepted_receipt_id IS NULL AND active_lease_id IN
        (SELECT id FROM vista_leases WHERE node_id = ? AND status = 'ACTIVE' AND role = 'PRIMARY')`).bind(nodeId),
    db.prepare(`UPDATE vista_vwus SET audit_status = 'QUEUED', active_lease_id = NULL,
      max_attempts = MAX(max_attempts, COALESCE((SELECT attempt_number + 1 FROM vista_leases
        WHERE vwu_id = vista_vwus.id AND node_id = ? AND status = 'ACTIVE' AND role = 'AUDIT'), max_attempts)),
      failure_reason = 'Audit node was unlinked; independent audit safely requeued', updated_at = CURRENT_TIMESTAMP
      WHERE accepted_receipt_id IS NULL AND active_lease_id IN
        (SELECT id FROM vista_leases WHERE node_id = ? AND status = 'ACTIVE' AND role = 'AUDIT')`).bind(nodeId, nodeId),
    db.prepare(`UPDATE vista_leases SET status = 'REVOKED', completed_at = CURRENT_TIMESTAMP
      WHERE node_id = ? AND status = 'ACTIVE'`).bind(nodeId),
    // The original POMC lease path remains available for compatibility. It
    // receives the same transactional cancellation semantics and database race
    // boundary as VISTA so unlinking never leaves executable work behind.
    db.prepare(`UPDATE nodes SET unsettled_exposure_micros = MAX(0,
      unsettled_exposure_micros - COALESCE((SELECT SUM(CASE t.role
        WHEN 'primary' THEN j.estimated_cost_micros ELSE CAST((j.estimated_cost_micros + 9) / 10 AS INTEGER) END)
        FROM leases l JOIN tasks t ON t.id = l.task_id JOIN jobs j ON j.id = l.job_id
        JOIN proof_commitments pc ON pc.lease_id = l.id
        WHERE l.node_id = ? AND l.status = 'active' AND pc.status = 'challenged'), 0)),
      updated_at = CURRENT_TIMESTAMP WHERE id = ?`).bind(nodeId, nodeId),
    db.prepare(`UPDATE proof_commitments SET status = 'rejected', opened_at = CURRENT_TIMESTAMP
      WHERE status = 'challenged' AND lease_id IN
        (SELECT id FROM leases WHERE node_id = ? AND status = 'active')`).bind(nodeId),
    db.prepare(`UPDATE tasks SET status = 'queued', active_lease_id = NULL,
      attempt = MAX(0, attempt - 1), updated_at = CURRENT_TIMESTAMP
      WHERE status = 'leased' AND active_lease_id IN
        (SELECT id FROM leases WHERE node_id = ? AND status = 'active')`).bind(nodeId),
    db.prepare(`UPDATE leases SET status = 'revoked', completed_at = CURRENT_TIMESTAMP
      WHERE node_id = ? AND status = 'active'`).bind(nodeId),
    db.prepare(`UPDATE nodes SET status = 'disabled', desired_state = 'STOPPED',
      observed_state = 'DRAINING', credential_state = 'CONTROL_ONLY', work_state = 'DRAINING',
      revocation_command_id = COALESCE(revocation_command_id, ?), revocation_reason = ?,
      revocation_requested_at = COALESCE(revocation_requested_at, CURRENT_TIMESTAMP),
      control_credential_expires_at = NULL, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND desired_state <> 'STOPPED'`).bind(commandId, reason, nodeId),
  ];
  if (audit) statements.push(lifecycleAuditStatement(db, audit, nodeId, commandId, false, { reason }));
  await db.batch(statements);
  return nodeLifecycle(nodeId);
}

export type NodeRevocationAcknowledgement = {
  lifecycle: NodeLifecycle;
  newlyAcknowledged: boolean;
};

/** Finalize a terminal command. Safe to replay with the same command id. */
export async function acknowledgeNodeRevocation(
  nodeId: string, commandId: string, audit?: NodeLifecycleAudit,
): Promise<NodeRevocationAcknowledgement | null> {
  const current = await nodeLifecycle(nodeId);
  if (!current || current.desired_state !== "STOPPED" || current.revocation_command_id !== commandId) return null;
  if (current.revocation_acknowledged_at) return { lifecycle: current, newlyAcknowledged: false };
  const graceExpiry = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
  const db = rawDb();
  const statements = [db.prepare(`UPDATE nodes SET observed_state = 'STOPPED', credential_state = 'REVOKED',
    work_state = 'STOPPED', revocation_acknowledged_at = CURRENT_TIMESTAMP,
    revoked_at = COALESCE(revoked_at, CURRENT_TIMESTAMP), control_credential_expires_at = ?,
    updated_at = CURRENT_TIMESTAMP WHERE id = ? AND desired_state = 'STOPPED'
      AND revocation_command_id = ? AND revocation_acknowledged_at IS NULL`)
    .bind(graceExpiry, nodeId, commandId)];
  if (audit) statements.push(lifecycleAuditStatement(db, audit, nodeId, commandId, true));
  const results = await db.batch(statements);
  const lifecycle = await nodeLifecycle(nodeId);
  return lifecycle ? { lifecycle, newlyAcknowledged: Number(results[0]?.meta.changes ?? 0) === 1 } : null;
}

export async function nodeLifecycle(nodeId: string): Promise<NodeLifecycle | null> {
  return rawDb().prepare(`SELECT id AS node_id, desired_state, observed_state, credential_state,
    work_state, revocation_command_id, revocation_reason, revocation_requested_at,
    revocation_acknowledged_at, revoked_at, control_credential_expires_at
    FROM nodes WHERE id = ?`).bind(nodeId).first<NodeLifecycle>();
}

export function publicNodeLifecycle(value: NodeLifecycle): Record<string, unknown> {
  return {
    desired_state: value.desired_state,
    observed_state: value.observed_state,
    credential_state: value.credential_state,
    work_state: value.work_state,
    revocation_requested_at: value.revocation_requested_at,
    revocation_acknowledged_at: value.revocation_acknowledged_at,
    revoked_at: value.revoked_at,
  };
}

export function terminalNodeControl(value: NodeLifecycle): Record<string, unknown> | null {
  if (value.desired_state !== "STOPPED" || !value.revocation_command_id) return null;
  return {
    command: "STOP_AND_UNLINK",
    command_id: value.revocation_command_id,
    requested_at: value.revocation_requested_at,
    acknowledged: value.revocation_acknowledged_at !== null,
  };
}

function lifecycleAuditStatement(
  db: D1Database, audit: NodeLifecycleAudit, nodeId: string, commandId: string,
  requireAcknowledgement: boolean, metadata: Record<string, unknown> = {},
): D1PreparedStatement {
  // One command/action pair has exactly one durable audit identity. INSERT OR
  // IGNORE makes HTTP retries harmless, while SELECT binds the event to the
  // actual command that won a concurrent terminal transition.
  const actionId = audit.action.replace(/[^A-Za-z0-9]+/g, "_").slice(0, 48);
  const acknowledgementPredicate = requireAcknowledgement
    ? "AND revocation_acknowledged_at IS NOT NULL"
    : "";
  return db.prepare(`INSERT OR IGNORE INTO audit_events
    (id, actor_type, actor_id, action, object_type, object_id, request_id, metadata_json)
    SELECT ?, ?, ?, ?, 'node', ?, ?, ? FROM nodes
    WHERE id = ? AND desired_state = 'STOPPED' AND revocation_command_id = ? ${acknowledgementPredicate}`)
    .bind(
      `audit_${actionId}_${commandId}`, audit.actorType, audit.actorId, audit.action,
      nodeId, audit.requestId,
      JSON.stringify({ ...(audit.metadata ?? {}), ...metadata, command_id: commandId }),
      nodeId, commandId,
    );
}
