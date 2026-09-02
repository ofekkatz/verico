import { canonicalJson, randomId } from "./crypto";
import { rawDb } from "./db";
import { settleVerifiedJob } from "./ledger";
import { auditMissProbability, certificateHash, type ExecutionAssurance } from "./pomc";

type ReceiptRow = {
  id: string;
  node_id: string;
  output_sha256: string;
  output_object_key: string;
  role: "primary" | "audit" | "arbiter";
  created_at: string;
};

export async function finalizeTraceEconomicJob(input: {
  jobId: string;
  receiptId: string;
  commitmentId: string;
  auditSamples: number;
  detectionFloor: number;
}): Promise<string> {
  const db = rawDb();
  const receipt = await db.prepare(`
    SELECT id, node_id, output_object_key, output_sha256, result_root, trace_root, commitment_hash,
      challenge_seed, verification_mode
    FROM receipts WHERE id = ? AND job_id = ?
  `).bind(input.receiptId, input.jobId).first<{
    id: string; node_id: string; output_object_key: string; output_sha256: string;
    result_root: string; trace_root: string; commitment_hash: string; challenge_seed: string;
    verification_mode: string;
  }>();
  const job = await db.prepare(`
    SELECT id, organization_id, manifest_hash, challenge_commitment, estimated_cost_micros,
      certificate_id, requested_assurance
    FROM jobs WHERE id = ?
  `).bind(input.jobId).first<{
    id: string; organization_id: string; manifest_hash: string; challenge_commitment: string;
    estimated_cost_micros: number; certificate_id: string | null; requested_assurance: string;
  }>();
  if (!receipt || !job) throw new Error("Proof finalization records are unavailable");
  if (job.certificate_id) return job.certificate_id;

  const existingCertificate = await db.prepare("SELECT id FROM certificates WHERE job_id = ?")
    .bind(input.jobId).first<{ id: string }>();

  const missProbability = auditMissProbability(input.auditSamples, input.detectionFloor);
  const evidence = {
    protocol: "pomc-v0.2",
    demand: {
      status: "sandbox-funded",
      escrow_reference: `reserve:${input.jobId}`,
      note: "Workspace authorization plus balanced non-cash sandbox reservation; production buyer signatures and processor finality are not yet enabled.",
    },
    execution: {
      status: "trace-economic",
      manifest_hash: job.manifest_hash,
      commitment_id: input.commitmentId,
      commitment_hash: receipt.commitment_hash,
      result_root: receipt.result_root,
      trace_root: receipt.trace_root,
      challenge_commitment: job.challenge_commitment,
      challenge_seed: receipt.challenge_seed,
      samples: input.auditSamples,
      detection_floor: input.detectionFloor,
      miss_probability: missProbability,
      claim: "Bounds skipped compute mass; it does not prove exact model integrity.",
    },
    device: { status: "unattributed", note: "No hardware-rooted device claim was made." },
    quality: { status: "predicate-passed", predicate: "row-schema-and-id-coverage" },
    settlement: { status: "proof-gated-sandbox", cash_movement_enabled: false },
  };
  const certificateId = existingCertificate?.id ?? randomId("cert");
  const body = {
    version: 1,
    certificate_id: certificateId,
    job_id: input.jobId,
    manifest_hash: job.manifest_hash,
    assurance: {
      demand: "sandbox-funded",
      execution: "trace-economic",
      device: "unattributed",
      quality: "predicate-passed",
    },
    evidence,
  };
  const hash = await certificateHash(body);

  await db.batch([
    db.prepare("UPDATE receipts SET verification_result = 'accepted' WHERE id = ? AND verification_result = 'pending'").bind(receipt.id),
    db.prepare(`UPDATE jobs SET output_object_key = ?, output_sha256 = ?, output_root = ?,
      execution_assurance = 'trace-economic', device_assurance = 'unattributed',
      quality_assurance = 'predicate-passed', miss_probability_ppm = ?,
      updated_at = CURRENT_TIMESTAMP WHERE id = ? AND settled_at IS NULL`)
      .bind(receipt.output_object_key, receipt.output_sha256, receipt.result_root,
        Math.round(auditMissProbability(input.auditSamples, input.detectionFloor) * 1_000_000), input.jobId),
    db.prepare("UPDATE proof_commitments SET status = 'accepted', opened_at = COALESCE(opened_at, CURRENT_TIMESTAMP) WHERE id = ?").bind(input.commitmentId),
    db.prepare(`INSERT OR IGNORE INTO certificates
      (id, job_id, organization_id, manifest_hash, demand_status, execution_status,
       device_status, quality_status, evidence_json, error_bound_json, certificate_hash,
       status)
      VALUES (?, ?, ?, ?, 'sandbox-funded', 'trace-economic', 'unattributed',
        'predicate-passed', ?, ?, ?, 'provisional')`)
      .bind(certificateId, input.jobId, job.organization_id, job.manifest_hash,
        canonicalJson(evidence), canonicalJson({ miss_probability: missProbability, detection_floor: input.detectionFloor, samples: input.auditSamples }), hash),
  ]);
  await settleVerifiedJob(input.jobId, [receipt.id]);
  await db.batch([
    db.prepare("UPDATE certificates SET status = 'final', finalized_at = COALESCE(finalized_at, CURRENT_TIMESTAMP) WHERE id = ? AND status = 'provisional'").bind(certificateId),
    db.prepare("UPDATE jobs SET certificate_id = ? WHERE id = ? AND certificate_id IS NULL").bind(certificateId, input.jobId),
    db.prepare(`UPDATE nodes SET proof_successes = proof_successes + 1,
      reputation_milli = MIN(1000, reputation_milli + 5),
      unsettled_exposure_micros = MAX(0, unsettled_exposure_micros - ?),
      updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .bind(job.estimated_cost_micros, receipt.node_id),
    db.prepare(`INSERT INTO node_reputation_events
      (id, node_id, job_id, delta_milli, reason, evidence_json)
      VALUES (?, ?, ?, 5, 'valid_proof', ?)`)
      .bind(randomId("rep"), receipt.node_id, input.jobId, JSON.stringify({ commitment_id: input.commitmentId })),
  ]);
  return certificateId;
}

export async function rejectProofAndEscalate(input: {
  jobId: string;
  nodeId: string;
  commitmentId?: string;
  code: string;
  detail: string;
}): Promise<void> {
  const db = rawDb();
  const riskId = randomId("risk");
  const taskId = randomId("task");
  await db.batch([
    ...(input.commitmentId ? [db.prepare("UPDATE proof_commitments SET status = 'rejected', opened_at = CURRENT_TIMESTAMP WHERE id = ?").bind(input.commitmentId)] : []),
    db.prepare(`UPDATE nodes SET proof_failures = proof_failures + 1,
      reputation_milli = MAX(0, reputation_milli - 75),
      status = CASE WHEN proof_failures >= 1 THEN 'quarantined' ELSE status END,
      updated_at = CURRENT_TIMESTAMP WHERE id = ?`).bind(input.nodeId),
    db.prepare(`UPDATE jobs SET status = 'arbitrating', verification_status = 'disputed',
      updated_at = CURRENT_TIMESTAMP WHERE id = ? AND settled_at IS NULL`).bind(input.jobId),
    db.prepare("INSERT OR IGNORE INTO tasks (id, job_id, role, exclude_node_id) VALUES (?, ?, 'arbiter', ?)")
      .bind(taskId, input.jobId, input.nodeId),
    db.prepare(`INSERT INTO risk_cases
      (id, job_id, node_id, severity, category, summary, evidence_json)
      VALUES (?, ?, ?, 'high', 'proof_failure', ?, ?)`)
      .bind(riskId, input.jobId, input.nodeId, input.detail, JSON.stringify({ code: input.code, commitment_id: input.commitmentId ?? null })),
    db.prepare(`INSERT INTO node_reputation_events
      (id, node_id, job_id, delta_milli, reason, evidence_json)
      VALUES (?, ?, ?, -75, 'proof_failure', ?)`)
      .bind(randomId("rep"), input.nodeId, input.jobId, JSON.stringify({ code: input.code })),
  ]);
}

/**
 * Mode R fallback. Full duplicate execution is intentionally entered only for
 * exact assurance, verifier calibration, or escalation. The arbiter must be a
 * Verico-operated referee node; a three-provider majority is not accepted as a
 * substitute for a trusted first-disputed-operator decision.
 */
export async function advanceRefereedVerification(jobId: string): Promise<"auditing" | "arbitrating" | "verified" | "manual_review"> {
  const db = rawDb();
  const job = await db.prepare("SELECT settled_at, certificate_id, organization_id, manifest_hash, estimated_cost_micros FROM jobs WHERE id = ?")
    .bind(jobId).first<{ settled_at: string | null; certificate_id: string | null; organization_id: string; manifest_hash: string; estimated_cost_micros: number }>();
  if (!job) throw new Error("Job not found");
  if (job.settled_at) {
    if (job.certificate_id) return "verified";
    const certificate = await db.prepare("SELECT id, status FROM certificates WHERE job_id = ?")
      .bind(jobId).first<{ id: string; status: string }>();
    if (!certificate) throw new Error("Settled exact job is missing its provisional certificate");
    const completed = await db.prepare(`SELECT r.node_id, r.verification_result, t.role
      FROM receipts r JOIN tasks t ON t.id = r.task_id WHERE r.job_id = ?`)
      .bind(jobId).all<{ node_id: string; verification_result: string; role: "primary" | "audit" | "arbiter" }>();
    await finalizeRefereedState(certificate.id, jobId, job.estimated_cost_micros, completed.results,
      new Set(completed.results.filter((row) => row.verification_result === "accepted").map((row) => row.node_id)));
    return "verified";
  }

  const rows = await db.prepare(`
    SELECT r.id, r.node_id, r.output_sha256, r.output_object_key, t.role, r.created_at
    FROM receipts r JOIN tasks t ON t.id = r.task_id
    WHERE r.job_id = ? ORDER BY r.created_at ASC
  `).bind(jobId).all<ReceiptRow>();
  const receipts = rows.results;
  const primary = receipts.find((receipt) => receipt.role === "primary");
  if (!primary) throw new Error("Primary receipt is missing");
  const audit = receipts.find((receipt) => receipt.role === "audit");
  if (!audit) {
    const taskId = randomId("task");
    await db.batch([
      db.prepare("INSERT OR IGNORE INTO tasks (id, job_id, role, exclude_node_id) VALUES (?, ?, 'audit', ?)").bind(taskId, jobId, primary.node_id),
      db.prepare("UPDATE jobs SET status = 'auditing', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND settled_at IS NULL").bind(jobId),
    ]);
    return "auditing";
  }
  if (primary.output_sha256 === audit.output_sha256) {
    await acceptRefereed(jobId, job.organization_id, job.manifest_hash, primary, [primary, audit]);
    return "verified";
  }

  const arbiter = receipts.find((receipt) => receipt.role === "arbiter");
  if (!arbiter) {
    const taskId = randomId("task");
    await db.batch([
      db.prepare("UPDATE receipts SET verification_result = 'disputed' WHERE id IN (?, ?)").bind(primary.id, audit.id),
      db.prepare("INSERT OR IGNORE INTO tasks (id, job_id, role) VALUES (?, ?, 'arbiter')").bind(taskId, jobId),
      db.prepare("UPDATE jobs SET status = 'arbitrating', verification_status = 'disputed', updated_at = CURRENT_TIMESTAMP WHERE id = ?").bind(jobId),
    ]);
    return "arbitrating";
  }
  const arbiterNode = await db.prepare("SELECT trust_tier FROM nodes WHERE id = ?").bind(arbiter.node_id).first<{ trust_tier: string }>();
  if (arbiterNode?.trust_tier !== "referee") {
    await openManualReview(jobId, arbiter.node_id, "Arbiter receipt did not come from an approved referee node");
    return "manual_review";
  }
  const winner = [primary, audit].find((receipt) => receipt.output_sha256 === arbiter.output_sha256);
  if (!winner) {
    await openManualReview(jobId, arbiter.node_id, "Referee result disagreed with both provider commitments");
    return "manual_review";
  }
  await acceptRefereed(jobId, job.organization_id, job.manifest_hash, winner, [winner, arbiter]);
  const loser = winner.id === primary.id ? audit : primary;
  await db.batch([
    db.prepare("UPDATE receipts SET verification_result = 'rejected' WHERE id = ?").bind(loser.id),
    db.prepare("UPDATE nodes SET proof_failures = proof_failures + 1, reputation_milli = MAX(0, reputation_milli - 100) WHERE id = ?").bind(loser.node_id),
  ]);
  return "verified";
}

async function acceptRefereed(jobId: string, organizationId: string, manifestHash: string, selected: ReceiptRow, accepted: ReceiptRow[]): Promise<void> {
  const db = rawDb();
  const job = await db.prepare("SELECT estimated_cost_micros FROM jobs WHERE id = ?")
    .bind(jobId).first<{ estimated_cost_micros: number }>();
  if (!job) throw new Error("Job not found while releasing provider exposure");
  const allReceipts = await db.prepare(`SELECT r.node_id, t.role
    FROM receipts r JOIN tasks t ON t.id = r.task_id WHERE r.job_id = ?`)
    .bind(jobId).all<{ node_id: string; role: "primary" | "audit" | "arbiter" }>();
  const existingCertificate = await db.prepare("SELECT id FROM certificates WHERE job_id = ?")
    .bind(jobId).first<{ id: string }>();
  const certificateId = existingCertificate?.id ?? randomId("cert");
  const evidence = {
    protocol: "pomc-v0.2",
    execution: "refereed-exact",
    providers: accepted.map((receipt) => receipt.node_id),
    result_root: selected.output_sha256,
    assumption: "At least one independently selected provider and the Verico referee are honest.",
  };
  const hash = await certificateHash({ certificate_id: certificateId, job_id: jobId, manifest_hash: manifestHash, evidence });
  await db.batch([
    db.prepare(`UPDATE jobs SET output_object_key = ?, output_sha256 = ?, output_root = ?,
      execution_assurance = 'refereed-exact', device_assurance = 'unattributed',
      quality_assurance = 'predicate-passed', updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .bind(selected.output_object_key, selected.output_sha256, selected.output_sha256, jobId),
    ...accepted.map((receipt) => db.prepare("UPDATE receipts SET verification_result = 'accepted' WHERE id = ?").bind(receipt.id)),
    db.prepare(`INSERT OR IGNORE INTO certificates
      (id, job_id, organization_id, manifest_hash, demand_status, execution_status,
       device_status, quality_status, evidence_json, certificate_hash, status, finalized_at)
      VALUES (?, ?, ?, ?, 'sandbox-funded', 'refereed-exact', 'unattributed',
        'predicate-passed', ?, ?, 'provisional', NULL)`)
      .bind(certificateId, jobId, organizationId, manifestHash, canonicalJson(evidence), hash),
  ]);
  await settleVerifiedJob(jobId, accepted.map((receipt) => receipt.id));
  await finalizeRefereedState(certificateId, jobId, job.estimated_cost_micros, allReceipts.results,
    new Set(accepted.map((receipt) => receipt.node_id)));
}

async function finalizeRefereedState(certificateId: string, jobId: string, estimatedCostMicros: number,
  receipts: Array<{ node_id: string; role: "primary" | "audit" | "arbiter" }>, acceptedNodeIds: Set<string>): Promise<void> {
  const db = rawDb();
  await db.batch([
    db.prepare("UPDATE certificates SET status = 'final', finalized_at = COALESCE(finalized_at, CURRENT_TIMESTAMP) WHERE id = ? AND status = 'provisional'").bind(certificateId),
    db.prepare("UPDATE jobs SET certificate_id = ? WHERE id = ? AND certificate_id IS NULL").bind(certificateId, jobId),
    ...receipts.map((receipt) => db.prepare(`UPDATE nodes SET
      unsettled_exposure_micros = MAX(0, unsettled_exposure_micros - ?),
      proof_successes = proof_successes + ?,
      reputation_milli = MIN(1000, reputation_milli + ?),
      updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .bind(receipt.role === "primary" ? estimatedCostMicros : Math.ceil(estimatedCostMicros * 0.1),
        acceptedNodeIds.has(receipt.node_id) ? 1 : 0,
        acceptedNodeIds.has(receipt.node_id) ? 5 : 0,
        receipt.node_id)),
    ...Array.from(acceptedNodeIds).map((nodeId) => db.prepare(`INSERT INTO node_reputation_events
      (id, node_id, job_id, delta_milli, reason, evidence_json)
      VALUES (?, ?, ?, 5, 'valid_refereed_execution', ?)`)
      .bind(randomId("rep"), nodeId, jobId, JSON.stringify({ certificate_id: certificateId }))),
  ]);
}

async function openManualReview(jobId: string, nodeId: string, summary: string): Promise<void> {
  await rawDb().batch([
    rawDb().prepare("UPDATE jobs SET status = 'failed', verification_status = 'disputed', updated_at = CURRENT_TIMESTAMP WHERE id = ?").bind(jobId),
    rawDb().prepare(`INSERT INTO risk_cases
      (id, job_id, node_id, severity, category, summary, evidence_json)
      VALUES (?, ?, ?, 'critical', 'referee_disagreement', ?, '{}')`)
      .bind(randomId("risk"), jobId, nodeId, summary),
  ]);
}

export function isExactExecutionAssurance(value: ExecutionAssurance): boolean {
  return value === "native-exact" || value === "attested-sketch-exact" || value === "refereed-exact" || value === "zk-exact";
}
