import { sha256Hex } from "../crypto";
import { rawDb } from "../db";
import { settleVistaJob } from "../ledger";
import { runtimeEnv } from "../runtime";
import { HuggingFaceInferenceAdapter } from "./adapter";

export async function aggregateVistaJob(jobId: string): Promise<{ completed: boolean; outputHash: string | null }> {
  const counts = await rawDb().prepare(`SELECT COUNT(*) AS total,
      SUM(CASE WHEN status = 'ACCEPTED' THEN 1 ELSE 0 END) AS accepted
    FROM vista_vwus WHERE job_id = ?`).bind(jobId).first<{ total: number; accepted: number }>();
  if (!counts || counts.total === 0 || counts.accepted !== counts.total) return { completed: false, outputHash: null };
  const existing = await rawDb().prepare("SELECT output_sha256 FROM jobs WHERE id = ? AND settled_at IS NOT NULL")
    .bind(jobId).first<{ output_sha256: string | null }>();
  if (existing?.output_sha256) return { completed: true, outputHash: existing.output_sha256 };
  const manifest = await rawDb().prepare("SELECT adapter_version FROM vista_job_manifests WHERE job_id = ?")
    .bind(jobId).first<{ adapter_version: string }>();
  if (!manifest) throw new Error("VISTA job manifest is missing");

  const rows = await rawDb().prepare(`SELECT v.sequence_index, r.output_object_key, r.output_hash
    FROM vista_vwus v JOIN vista_execution_receipts r ON r.id = v.accepted_receipt_id
    WHERE v.job_id = ? AND v.status = 'ACCEPTED' AND r.verification_result = 'ACCEPTED'
    ORDER BY v.sequence_index`).bind(jobId).all<{ sequence_index: number; output_object_key: string; output_hash: string }>();
  if (rows.results.length !== counts.total) throw new Error("Accepted VISTA output set is incomplete");
  const parts: Array<{ sequence_index: number; output_jsonl: string }> = [];
  for (const row of rows.results) {
    const object = await runtimeEnv().BUCKET.get(row.output_object_key);
    if (!object) throw new Error("An accepted VISTA output object is missing");
    const output = await object.text();
    if (await sha256Hex(output) !== row.output_hash) throw new Error("An accepted VISTA output object failed its stored hash check");
    parts.push({ sequence_index: row.sequence_index, output_jsonl: output });
  }
  const aggregate = new HuggingFaceInferenceAdapter().aggregate(parts);
  const outputHash = await sha256Hex(aggregate);
  const outputKey = `vista/outputs/${jobId}/result.jsonl`;
  await runtimeEnv().BUCKET.put(outputKey, aggregate, {
    httpMetadata: { contentType: "application/x-ndjson" },
    customMetadata: { sha256: outputHash, job_id: jobId, adapter: manifest.adapter_version },
  });
  await rawDb().batch([
    rawDb().prepare(`UPDATE jobs SET output_object_key = ?, output_sha256 = ?, output_root = ?,
      quality_assurance = 'predicate-passed', updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND output_object_key IS NULL`).bind(outputKey, outputHash, outputHash, jobId),
    rawDb().prepare("UPDATE vista_job_manifests SET status = 'VERIFYING' WHERE job_id = ? AND status <> 'COMPLETED'").bind(jobId),
  ]);
  await settleVistaJob(jobId);
  await rawDb().batch([
    rawDb().prepare("UPDATE workloads SET status = 'COMPLETED', updated_at = CURRENT_TIMESTAMP WHERE job_id = ?").bind(jobId),
    rawDb().prepare("UPDATE vista_execution_plans SET status = 'COMPLETED', updated_at = CURRENT_TIMESTAMP WHERE job_id = ?").bind(jobId),
  ]);
  return { completed: true, outputHash };
}
