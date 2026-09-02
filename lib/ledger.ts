import { rawDb } from "./db";
import { randomId } from "./crypto";
import { runtimeEnv } from "./runtime";

export type ReservableJob = {
  id: string;
  organizationId: string;
  createdBy: string;
  idempotencyKey: string;
  workloadKind: string;
  modelId: string;
  runtimeDigest: string;
  manifestJson: string;
  manifestHash: string;
  challengeCommitment: string;
  challengeSecret: string;
  requestedAssurance: "standard" | "exact" | "attested";
  verificationMode: string;
  requiredVramMb: number;
  inputObjectKey: string;
  inputSha256: string;
  inputBytes: number;
  promptCount: number;
  maxOutputTokens: number;
  deadlineAt: string;
  estimatedCostMicros: number;
  createLegacyTask?: boolean;
};

export async function reserveAndCreateJob(job: ReservableJob): Promise<boolean> {
  assertMicros(job.estimatedCostMicros);
  const db = rawDb();
  const available = await customerAccount(job.organizationId, "customer_available");
  const reserved = await customerAccount(job.organizationId, "customer_reserved");
  if (!available || !reserved) throw new Error("Customer ledger accounts are unavailable");

  const transactionId = `ltx_reserve_${job.id}`;
  const debitId = `le_reserve_debit_${job.id}`;
  const creditId = `le_reserve_credit_${job.id}`;
  const taskId = randomId("task");
  const eventId = randomId("evt");

  await db.batch([
    db.prepare(`
      INSERT INTO ledger_transactions (id, reference_type, reference_id, idempotency_key, description)
      SELECT ?, 'job_reservation', ?, ?, 'Reserve maximum job cost'
      WHERE (SELECT COALESCE(SUM(amount_micros), 0) FROM ledger_entries WHERE account_id = ?) >= ?
      ON CONFLICT(idempotency_key) DO NOTHING
    `).bind(transactionId, job.id, `reserve:${job.organizationId}:${job.idempotencyKey}`, available.id, job.estimatedCostMicros),
    db.prepare(`INSERT OR IGNORE INTO ledger_entries (id, transaction_id, account_id, amount_micros)
      SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM ledger_transactions WHERE id = ?)`)
      .bind(debitId, transactionId, available.id, -job.estimatedCostMicros, transactionId),
    db.prepare(`INSERT OR IGNORE INTO ledger_entries (id, transaction_id, account_id, amount_micros)
      SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM ledger_entries WHERE id = ?)`)
      .bind(creditId, transactionId, reserved.id, job.estimatedCostMicros, debitId),
    db.prepare(`
      INSERT OR IGNORE INTO jobs
        (id, organization_id, created_by, idempotency_key, workload_kind, model_id,
         runtime_digest, manifest_json, manifest_hash, challenge_commitment, challenge_secret,
         requested_assurance, verification_mode, required_vram_mb, input_object_key, input_sha256,
         input_bytes, prompt_count, max_output_tokens, deadline_at, estimated_cost_micros)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM ledger_entries WHERE id = ?)
    `).bind(
      job.id, job.organizationId, job.createdBy, job.idempotencyKey, job.workloadKind,
      job.modelId, job.runtimeDigest, job.manifestJson, job.manifestHash, job.challengeCommitment,
      job.challengeSecret, job.requestedAssurance, job.verificationMode, job.requiredVramMb,
      job.inputObjectKey, job.inputSha256, job.inputBytes, job.promptCount, job.maxOutputTokens, job.deadlineAt,
      job.estimatedCostMicros, creditId,
    ),
    ...(job.createLegacyTask === false ? [] : [db.prepare(`INSERT OR IGNORE INTO tasks (id, job_id, role)
      SELECT ?, ?, 'primary' WHERE EXISTS (SELECT 1 FROM jobs WHERE id = ?)`)
      .bind(taskId, job.id, job.id)]),
    db.prepare(`INSERT OR IGNORE INTO outbox_events (id, type, aggregate_id, payload_json)
      SELECT ?, 'job.queued', ?, ? WHERE EXISTS (SELECT 1 FROM jobs WHERE id = ?)`)
      .bind(eventId, job.id, JSON.stringify({ job_id: job.id }), job.id),
  ]);

  return Boolean(await db.prepare("SELECT id FROM jobs WHERE id = ?").bind(job.id).first());
}

export async function settleVerifiedJob(jobId: string, acceptedReceiptIds: string[]): Promise<{ actualCostMicros: number; providerPayoutMicros: number } | null> {
  const db = rawDb();
  const job = await db.prepare(`
    SELECT id, organization_id, estimated_cost_micros, prompt_count, output_object_key, settled_at
    FROM jobs WHERE id = ?
  `).bind(jobId).first<{
    id: string; organization_id: string; estimated_cost_micros: number; prompt_count: number;
    output_object_key: string | null; settled_at: string | null;
  }>();
  if (!job) throw new Error("Job not found");

  const existing = await db.prepare("SELECT actual_cost_micros FROM jobs WHERE id = ? AND settled_at IS NOT NULL")
    .bind(jobId).first<{ actual_cost_micros: number }>();
  if (existing) {
    const providerTotal = await providerPayoutForReference(jobId);
    return { actualCostMicros: existing.actual_cost_micros, providerPayoutMicros: providerTotal };
  }
  if (!job.output_object_key || acceptedReceiptIds.length === 0) return null;

  const outputHead = await runtimeEnv().BUCKET.head(job.output_object_key);
  const outputBytes = outputHead?.size ?? 0;
  const measuredCost = Math.max(1_000, job.prompt_count * 50 + outputBytes * 4);
  const actualCostMicros = Math.min(job.estimated_cost_micros, measuredCost);
  assertMicros(actualCostMicros);
  const providerPayoutMicros = Math.floor(actualCostMicros * 0.8);
  const platformRevenueMicros = actualCostMicros - providerPayoutMicros;
  const refundMicros = job.estimated_cost_micros - actualCostMicros;

  const placeholders = acceptedReceiptIds.map(() => "?").join(",");
  const receiptRows = await db.prepare(`
    SELECT r.id, r.node_id, t.role
    FROM receipts r JOIN tasks t ON t.id = r.task_id
    WHERE r.id IN (${placeholders})
  `).bind(...acceptedReceiptIds).all<{ id: string; node_id: string; role: "primary" | "audit" | "arbiter" }>();
  if (receiptRows.results.length !== acceptedReceiptIds.length) throw new Error("Accepted receipt set is incomplete");

  const payouts = allocateProviderPayout(providerPayoutMicros, receiptRows.results);
  const available = await customerAccount(job.organization_id, "customer_available");
  const reserved = await customerAccount(job.organization_id, "customer_reserved");
  if (!available || !reserved) throw new Error("Customer ledger accounts are unavailable");

  const platformAccountId = "acct_platform_revenue";
  const transactionId = `ltx_settle_${jobId}`;
  const entries: Array<{ id: string; accountId: string; amount: number }> = [
    { id: `le_settle_reserved_${jobId}`, accountId: reserved.id, amount: -job.estimated_cost_micros },
    ...(refundMicros > 0 ? [{ id: `le_settle_refund_${jobId}`, accountId: available.id, amount: refundMicros }] : []),
    { id: `le_settle_platform_${jobId}`, accountId: platformAccountId, amount: platformRevenueMicros },
    ...payouts.map((payout) => ({ id: `le_settle_${jobId}_${payout.nodeId}`, accountId: `acct_node_${payout.nodeId}`, amount: payout.amount })),
  ];
  if (entries.reduce((sum, entry) => sum + entry.amount, 0) !== 0) throw new Error("Settlement is not balanced");

  const statements: D1PreparedStatement[] = [
    db.prepare("INSERT OR IGNORE INTO ledger_accounts (id, kind, currency) VALUES (?, 'platform_revenue', 'USD')").bind(platformAccountId),
    ...payouts.map((payout) => db.prepare("INSERT OR IGNORE INTO ledger_accounts (id, node_id, kind, currency) VALUES (?, ?, 'provider_payable', 'USD')").bind(`acct_node_${payout.nodeId}`, payout.nodeId)),
    db.prepare("INSERT OR IGNORE INTO ledger_transactions (id, reference_type, reference_id, idempotency_key, description) VALUES (?, 'job_settlement', ?, ?, 'Settle accepted job output')")
      .bind(transactionId, jobId, `settle:${jobId}`),
    ...entries.map((entry) => db.prepare(`INSERT OR IGNORE INTO ledger_entries (id, transaction_id, account_id, amount_micros)
      SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM ledger_transactions WHERE id = ?)`)
      .bind(entry.id, transactionId, entry.accountId, entry.amount, transactionId)),
    db.prepare("UPDATE jobs SET status = 'verified', verification_status = 'passed', actual_cost_micros = ?, settled_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND settled_at IS NULL")
      .bind(actualCostMicros, jobId),
    db.prepare("INSERT OR IGNORE INTO outbox_events (id, type, aggregate_id, payload_json) VALUES (?, 'job.settled', ?, ?)")
      .bind(`evt_settled_${jobId}`, jobId, JSON.stringify({ job_id: jobId, actual_cost_micros: actualCostMicros })),
  ];
  await db.batch(statements);
  return { actualCostMicros, providerPayoutMicros };
}

export async function settleVistaJob(jobId: string): Promise<{ actualCostMicros: number; providerPayoutMicros: number } | null> {
  const db = rawDb();
  const job = await db.prepare(`SELECT id, organization_id, estimated_cost_micros, settled_at, actual_cost_micros
    FROM jobs WHERE id = ?`).bind(jobId).first<{
      id: string; organization_id: string; estimated_cost_micros: number; settled_at: string | null; actual_cost_micros: number | null;
    }>();
  if (!job) throw new Error("Job not found");
  if (job.settled_at) {
    return { actualCostMicros: job.actual_cost_micros ?? 0, providerPayoutMicros: await providerPayoutForReference(jobId) };
  }
  const pending = await db.prepare("SELECT COUNT(*) AS count FROM vista_vwus WHERE job_id = ? AND status <> 'ACCEPTED'")
    .bind(jobId).first<{ count: number }>();
  if ((pending?.count ?? 1) !== 0) return null;
  const work = await db.prepare(`SELECT r.node_id, r.runtime_ms, v.maximum_price_micros,
      COALESCE(p.minimum_rate_micros_per_hour, 0) AS minimum_rate_micros_per_hour
    FROM vista_vwus v JOIN vista_execution_receipts r ON r.vwu_id = v.id
    LEFT JOIN vista_node_preferences p ON p.node_id = r.node_id
    WHERE v.job_id = ? AND v.status = 'ACCEPTED' AND r.verification_result = 'ACCEPTED'
    ORDER BY v.sequence_index, CASE r.role WHEN 'PRIMARY' THEN 0 ELSE 1 END`).bind(jobId).all<{
      node_id: string; runtime_ms: number; maximum_price_micros: number; minimum_rate_micros_per_hour: number;
    }>();
  if (work.results.length === 0) return null;
  const charges = work.results.map((row) => Math.min(
    row.maximum_price_micros,
    Math.max(250, Math.ceil(row.minimum_rate_micros_per_hour * row.runtime_ms / 3_600_000)),
  ));
  const measured = charges.reduce((sum, value) => sum + value, 0);
  const actualCostMicros = Math.min(job.estimated_cost_micros, Math.max(1_000, measured));
  const providerPayoutMicros = Math.floor(actualCostMicros * 0.8);
  const platformRevenueMicros = actualCostMicros - providerPayoutMicros;
  const refundMicros = job.estimated_cost_micros - actualCostMicros;
  const weights = new Map<string, number>();
  work.results.forEach((row, index) => weights.set(row.node_id, (weights.get(row.node_id) ?? 0) + charges[index]));
  const totalWeight = Array.from(weights.values()).reduce((sum, value) => sum + value, 0) || weights.size;
  const nodes = Array.from(weights.entries());
  let remainingPayout = providerPayoutMicros;
  const payouts = nodes.map(([nodeId, weight], index) => {
    const amount = index === nodes.length - 1 ? remainingPayout : Math.floor(providerPayoutMicros * (weight || 1) / totalWeight);
    remainingPayout -= amount;
    return { nodeId, amount };
  });
  const available = await customerAccount(job.organization_id, "customer_available");
  const reserved = await customerAccount(job.organization_id, "customer_reserved");
  if (!available || !reserved) throw new Error("Customer ledger accounts are unavailable");
  const platformAccountId = "acct_platform_revenue";
  const transactionId = `ltx_vista_settle_${jobId}`;
  const entries = [
    { id: `le_vista_reserved_${jobId}`, accountId: reserved.id, amount: -job.estimated_cost_micros },
    ...(refundMicros > 0 ? [{ id: `le_vista_refund_${jobId}`, accountId: available.id, amount: refundMicros }] : []),
    { id: `le_vista_platform_${jobId}`, accountId: platformAccountId, amount: platformRevenueMicros },
    ...payouts.map((payout) => ({ id: `le_vista_provider_${jobId}_${payout.nodeId}`, accountId: `acct_node_${payout.nodeId}`, amount: payout.amount })),
  ];
  if (entries.reduce((sum, entry) => sum + entry.amount, 0) !== 0) throw new Error("VISTA settlement is not balanced");
  await db.batch([
    db.prepare("INSERT OR IGNORE INTO ledger_accounts (id, kind, currency) VALUES (?, 'platform_revenue', 'USD')").bind(platformAccountId),
    ...payouts.map((payout) => db.prepare("INSERT OR IGNORE INTO ledger_accounts (id, node_id, kind, currency) VALUES (?, ?, 'provider_payable', 'USD')").bind(`acct_node_${payout.nodeId}`, payout.nodeId)),
    db.prepare("INSERT OR IGNORE INTO ledger_transactions (id, reference_type, reference_id, idempotency_key, description) VALUES (?, 'vista_job_settlement', ?, ?, 'Settle accepted VISTA work units')")
      .bind(transactionId, jobId, `vista-settle:${jobId}`),
    ...entries.map((entry) => db.prepare(`INSERT OR IGNORE INTO ledger_entries (id, transaction_id, account_id, amount_micros)
      SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM ledger_transactions WHERE id = ?)`)
      .bind(entry.id, transactionId, entry.accountId, entry.amount, transactionId)),
    db.prepare(`UPDATE jobs SET status = 'verified', verification_status = 'passed', actual_cost_micros = ?,
      settled_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND settled_at IS NULL`)
      .bind(actualCostMicros, jobId),
    db.prepare("UPDATE vista_job_manifests SET status = 'COMPLETED', completed_at = CURRENT_TIMESTAMP WHERE job_id = ? AND status <> 'COMPLETED'").bind(jobId),
    db.prepare("INSERT OR IGNORE INTO outbox_events (id, type, aggregate_id, payload_json) VALUES (?, 'vista.job.settled', ?, ?)")
      .bind(`evt_vista_settled_${jobId}`, jobId, JSON.stringify({ job_id: jobId, actual_cost_micros: actualCostMicros })),
  ]);
  return { actualCostMicros, providerPayoutMicros };
}

export async function ledgerSnapshot(organizationId: string) {
  const rows = await rawDb().prepare(`
    SELECT a.kind, COALESCE(SUM(e.amount_micros), 0) AS balance_micros
    FROM ledger_accounts a LEFT JOIN ledger_entries e ON e.account_id = a.id
    WHERE a.organization_id = ? OR a.node_id IN (SELECT id FROM nodes WHERE organization_id = ?)
    GROUP BY a.kind
  `).bind(organizationId, organizationId).all<{ kind: string; balance_micros: number }>();
  return Object.fromEntries(rows.results.map((row) => [row.kind, row.balance_micros]));
}

export async function releaseJobReservation(jobId: string, reason: "deadline" | "cancelled" | "verification_failed"): Promise<boolean> {
  const db = rawDb();
  const job = await db.prepare(`
    SELECT id, organization_id, estimated_cost_micros, settled_at
    FROM jobs WHERE id = ?
  `).bind(jobId).first<{ id: string; organization_id: string; estimated_cost_micros: number; settled_at: string | null }>();
  if (!job || job.settled_at) return false;
  const available = await customerAccount(job.organization_id, "customer_available");
  const reserved = await customerAccount(job.organization_id, "customer_reserved");
  if (!available || !reserved) throw new Error("Customer ledger accounts are unavailable");
  const transactionId = `ltx_release_${jobId}`;
  await db.batch([
    db.prepare(`INSERT OR IGNORE INTO ledger_transactions
      (id, reference_type, reference_id, idempotency_key, description)
      VALUES (?, 'job_release', ?, ?, ?)`)
      .bind(transactionId, jobId, `release:${jobId}`, `Release job reserve: ${reason}`),
    db.prepare(`INSERT OR IGNORE INTO ledger_entries (id, transaction_id, account_id, amount_micros)
      SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM ledger_transactions WHERE id = ?)`)
      .bind(`le_release_reserved_${jobId}`, transactionId, reserved.id, -job.estimated_cost_micros, transactionId),
    db.prepare(`INSERT OR IGNORE INTO ledger_entries (id, transaction_id, account_id, amount_micros)
      SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM ledger_entries WHERE id = ?)`)
      .bind(`le_release_available_${jobId}`, transactionId, available.id, job.estimated_cost_micros, `le_release_reserved_${jobId}`),
    db.prepare(`UPDATE jobs SET status = ?, verification_status = CASE WHEN ? = 'verification_failed' THEN 'failed' ELSE verification_status END,
      settled_at = CURRENT_TIMESTAMP, actual_cost_micros = 0, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND settled_at IS NULL`)
      .bind(reason === "cancelled" ? "cancelled" : "failed", reason, jobId),
  ]);
  return true;
}

function allocateProviderPayout(total: number, receipts: Array<{ node_id: string; role: "primary" | "audit" | "arbiter" }>): Array<{ nodeId: string; amount: number }> {
  const unique = Array.from(new Map(receipts.map((receipt) => [receipt.node_id, receipt])).values());
  if (unique.length === 1) return [{ nodeId: unique[0].node_id, amount: total }];
  const primary = unique.find((receipt) => receipt.role === "primary") ?? unique[0];
  const reviewers = unique.filter((receipt) => receipt.node_id !== primary.node_id);
  const reviewerPool = Math.floor(total * 0.1);
  const primaryAmount = total - reviewerPool;
  const base = Math.floor(reviewerPool / reviewers.length);
  let remainder = reviewerPool - base * reviewers.length;
  return [
    { nodeId: primary.node_id, amount: primaryAmount },
    ...reviewers.map((receipt) => ({ nodeId: receipt.node_id, amount: base + (remainder-- > 0 ? 1 : 0) })),
  ];
}

async function customerAccount(organizationId: string, kind: "customer_available" | "customer_reserved") {
  return rawDb().prepare("SELECT id FROM ledger_accounts WHERE organization_id = ? AND kind = ? AND status = 'active'")
    .bind(organizationId, kind).first<{ id: string }>();
}

async function providerPayoutForReference(jobId: string): Promise<number> {
  const row = await rawDb().prepare(`
    SELECT COALESCE(SUM(e.amount_micros), 0) AS total
    FROM ledger_entries e
    JOIN ledger_transactions t ON t.id = e.transaction_id
    JOIN ledger_accounts a ON a.id = e.account_id
    WHERE t.reference_type IN ('job_settlement', 'vista_job_settlement') AND t.reference_id = ? AND a.kind = 'provider_payable'
  `).bind(jobId).first<{ total: number }>();
  return row?.total ?? 0;
}

function assertMicros(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid monetary amount");
}
