"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  AccountSurfaceRequestCoordinator, AUTH_SYNC_CHANNEL, AUTH_SYNC_STORAGE_KEY,
  isAuthSyncMessage, type AuthAccount,
} from "./auth-session";

type JobDetail = {
  id: string; display_name: string; description: string; model_id: string; status: string;
  prompt_count: number; estimated_cost_micros: number; actual_cost_micros: number | null;
  progress_percent: number; elapsed_seconds: number; estimated_remaining_seconds: number;
  vwu_counts: Record<string, number>; output_available: boolean; output_sha256: string | null;
  manifest_hash: string; manifest: Record<string, unknown>; deadline_at: string;
  verification: { label: string; strategy: string; claim: string; audits: Record<string, number> };
};
type WorkUnit = { id: string; sequence_index: number; status: string; audit_status: string; attempt_count: number; max_attempts: number; estimated_runtime_reference_seconds: number; failure_reason: string | null; updated_at: string };
type Attempt = { id: string; vwu_id: string; attempt_number: number; role: string; status: string; started_at: string | null; completed_at: string | null; failure_reason: string | null; predicted_runtime_seconds: number; actual_runtime_ms: number | null };
type ExecutionPlan = { optimization: string; logical_input_count: number; physical_vwu_count: number; target_vwu_seconds: number; status: string };

export function VistaJobDetails({ jobId }: { jobId: string }) {
  const [account, setAccount] = useState<AuthAccount | null | undefined>(undefined);
  const [authError, setAuthError] = useState<string | null>(null);
  const [job, setJob] = useState<JobDetail | null>(null);
  const [units, setUnits] = useState<WorkUnit[]>([]);
  const [attempts, setAttempts] = useState<Attempt[]>([]);
  const [plan, setPlan] = useState<ExecutionPlan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const requests = useRef(new AccountSurfaceRequestCoordinator());

  const clearAccountState = useCallback(() => {
    setJob(null); setUnits([]); setAttempts([]); setPlan(null); setError(null); setBusy(false); setDownloading(false);
  }, []);

  const resolveAccount = useCallback(async () => {
    const request = requests.current.beginSession();
    clearAccountState(); setAccount(undefined); setAuthError(null);
    try {
      const result = await apiJson<{ account: AuthAccount | null }>("/api/v1/auth/me", { signal: request.signal });
      if (requests.current.isCurrentSession(request.generation)) setAccount(result.account);
    } catch (reason) {
      if (!isAbortError(reason) && requests.current.isCurrentSession(request.generation)) setAuthError(message(reason));
    }
  }, [clearAccountState]);

  const load = useCallback(async () => {
    if (account?.account_type !== "buyer") return;
    const request = requests.current.beginRead();
    if (!request) return;
    try {
      const result = await apiJson<{ job: JobDetail; work_units: WorkUnit[]; attempts: Attempt[]; plan: ExecutionPlan | null }>(`/api/v1/vista/jobs/${encodeURIComponent(jobId)}`, {
        headers: expectedAccountHeader(account), signal: request.signal,
      });
      if (!requests.current.isCurrentRead(request.generation)) return;
      setJob(result.job); setUnits(result.work_units); setAttempts(result.attempts); setPlan(result.plan); setError(null);
    } catch (reason) {
      if (!isAbortError(reason) && requests.current.isCurrentRead(request.generation)) setError(message(reason));
    }
  }, [account, jobId]);

  useEffect(() => {
    const coordinator = requests.current;
    const kickoff = window.setTimeout(() => { void resolveAccount(); }, 0);
    return () => { window.clearTimeout(kickoff); coordinator.cancelAll(); };
  }, [resolveAccount]);

  useEffect(() => {
    const revalidate = () => { void resolveAccount(); };
    const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(AUTH_SYNC_CHANNEL);
    if (channel) channel.onmessage = (event: MessageEvent<unknown>) => { if (isAuthSyncMessage(event.data)) revalidate(); };
    const onStorage = (event: StorageEvent) => { if (event.key === AUTH_SYNC_STORAGE_KEY && event.newValue) revalidate(); };
    const onPageShow = (event: PageTransitionEvent) => { if (event.persisted) revalidate(); };
    window.addEventListener("storage", onStorage); window.addEventListener("pageshow", onPageShow);
    return () => { window.removeEventListener("storage", onStorage); window.removeEventListener("pageshow", onPageShow); channel?.close(); };
  }, [resolveAccount]);

  useEffect(() => {
    if (account?.account_type !== "buyer" || busy || downloading) return;
    const kickoff = window.setTimeout(() => void load(), 0);
    const timer = window.setInterval(() => void load(), 5_000);
    return () => { window.clearTimeout(kickoff); window.clearInterval(timer); };
  }, [account?.account_type, busy, downloading, load]);

  async function cancel() {
    if (account?.account_type !== "buyer" || busy || downloading || !window.confirm("Cancel the unfinished work units and release the remaining sandbox budget? Accepted work will remain in the audit record.")) return;
    const request = requests.current.beginAction();
    let reload = false;
    setBusy(true);
    try {
      await apiJson(`/api/v1/vista/jobs/${encodeURIComponent(jobId)}/cancel`, { method: "POST", headers: { "Content-Type": "application/json", ...expectedAccountHeader(account) }, body: "{}", signal: request.signal });
      if (requests.current.isCurrentAction(request.generation)) reload = true;
    } catch (reason) {
      if (!isAbortError(reason) && requests.current.isCurrentAction(request.generation)) setError(message(reason));
    } finally {
      const current = requests.current.isCurrentAction(request.generation);
      requests.current.finishAction(request.generation);
      if (current) setBusy(false);
    }
    if (reload) void load();
  }

  async function downloadOutput() {
    if (account?.account_type !== "buyer" || busy || downloading || !job?.output_available) return;
    const request = requests.current.beginAction();
    setDownloading(true); setError(null);
    try {
      const blob = await apiBlob(`/api/v1/vista/jobs/${encodeURIComponent(job.id)}/output`, {
        headers: expectedAccountHeader(account), signal: request.signal,
      });
      if (!requests.current.isCurrentAction(request.generation)) return;
      downloadBlob(blob, `${job.id}-results.jsonl`);
    } catch (reason) {
      if (!isAbortError(reason) && requests.current.isCurrentAction(request.generation)) setError(message(reason));
    } finally {
      const current = requests.current.isCurrentAction(request.generation);
      requests.current.finishAction(request.generation);
      if (current) setDownloading(false);
    }
  }

  if (account === undefined) return <VistaFrame><SessionLoader error={authError} onRetry={() => void resolveAccount()} /></VistaFrame>;
  if (account === null) return <VistaFrame><AccountGate title="Sign in to open this job." destination="/signin" action="Sign in" /></VistaFrame>;
  if (account.account_type !== "buyer") return <VistaFrame><AccountGate title="This job belongs to a compute-customer workspace." destination="/account" action="Open my account" /></VistaFrame>;
  if (error && !job) return <VistaFrame><div className="vista-page-error"><span>!</span><h1>We couldn’t open this job.</h1><p>{error}</p><a className="primary-button" href="/developer">Back to my work</a></div></VistaFrame>;
  if (!job) return <VistaFrame><div className="vista-detail-skeleton"><i /><i /><i /><i /></div></VistaFrame>;
  const active = !["verified", "failed", "cancelled"].includes(job.status);
  return <VistaFrame>
    <section className="vista-detail-page">
      <div className="detail-breadcrumb"><a href="/developer">← My work</a><span>/</span><b>{short(job.id)}</b></div>
      <header className="vista-job-hero"><div><span className="detail-kicker">VISTA · SDK WORKLOAD</span><div className="detail-title-line"><h1>{job.display_name}</h1><Status value={job.status} /></div><p>{job.description || "Independent Class-A computation, automatically planned, matched, and verified."}</p><div className="manifest-chip"><span>MANIFEST</span><code>{job.manifest_hash.slice(0, 18)}…</code><b>Immutable</b></div></div><div className="detail-actions">{job.output_available && <button type="button" className="primary-button" disabled={busy || downloading} onClick={() => void downloadOutput()}>{downloading ? "Downloading…" : "Download results ↓"}</button>}{active && <button type="button" className="secondary-button" disabled={busy || downloading} onClick={() => void cancel()}>{busy ? "Cancelling…" : "Cancel unfinished work"}</button>}</div></header>
      <ExecutionFlow status={job.status} plan={plan} />
      <div className="vista-progress-panel"><div className="progress-copy"><span>OVERALL PROGRESS</span><strong>{job.progress_percent}%</strong><p>{job.vwu_counts.accepted ?? 0} of {job.vwu_counts.total ?? 0} work units accepted</p></div><div className="wide-progress"><i style={{ width: `${job.progress_percent}%` }} /></div><div className="progress-estimates"><div><span>Elapsed</span><b>{duration(job.elapsed_seconds)}</b></div><div><span>Estimated remaining</span><b>{job.status === "verified" ? "Complete" : `≈ ${duration(job.estimated_remaining_seconds)}`}</b></div><div><span>Budget used</span><b>{money(job.actual_cost_micros ?? 0)} <small>/ {money(job.estimated_cost_micros)}</small></b></div></div></div>
      <div className="vwu-stat-grid">{[
        ["Waiting", job.vwu_counts.queued ?? 0, "queued"], ["Running", (job.vwu_counts.leased ?? 0) + (job.vwu_counts.running ?? 0), "running"],
        ["Being checked", job.vwu_counts.verifying ?? 0, "verifying"], ["Accepted", job.vwu_counts.accepted ?? 0, "accepted"],
        ["Retrying", job.vwu_counts.retrying ?? 0, "retrying"], ["Failed", job.vwu_counts.failed ?? 0, "failed"],
      ].map(([label, value, tone]) => <article key={String(label)} className={String(tone)}><i /><span>{label}</span><b>{value}</b></article>)}</div>
      <div className="vista-detail-grid"><section className="detail-card"><header><div><span>WORK UNITS</span><h2>Independent pieces of work</h2></div><small>No worker-to-worker communication</small></header><div className="vwu-table"><div className="vwu-table-head"><span>Unit</span><span>Status</span><span>Attempts</span><span>Reference time</span></div>{units.map((unit) => <div className="vwu-row" key={unit.id}><span><b>#{String(unit.sequence_index + 1).padStart(3, "0")}</b><small>{short(unit.id)}</small></span><Status value={unit.status} /><span><b>{unit.attempt_count}/{unit.max_attempts}</b>{unit.audit_status !== "NONE" && <small>Audit: {friendly(unit.audit_status)}</small>}</span><span><b>≈ {duration(unit.estimated_runtime_reference_seconds)}</b>{unit.failure_reason && <small className="failure-note">{unit.failure_reason}</small>}</span></div>)}</div></section>
        <aside><section className="detail-card verification-card"><header><div><span>VERIFICATION</span><h2>{job.verification.label}</h2></div><i>✓</i></header><p>{job.verification.strategy}</p><ol><li><b>Commit</b><span>Artifacts, inputs, runtime, and seed are hashed.</span></li><li><b>Execute</b><span>A specific computer signs the exact lease result.</span></li><li><b>Check</b><span>Schema predicates always run; audits are chosen after commit.</span></li><li><b>Accept</b><span>Only verified work can settle.</span></li></ol><div className="audit-summary"><span>Independent audits</span><b>{job.verification.audits.passed ?? 0} passed · {job.verification.audits.selected ?? 0} selected</b></div><small>{job.verification.claim}</small></section><section className="detail-card model-summary"><header><div><span>PINNED EXECUTION</span><h2>Execution contract</h2></div></header><dl><div><dt>Primary artifact</dt><dd>{String((job.manifest.model_source as Record<string, unknown>)?.source_location ?? job.model_id)}</dd></div><div><dt>Immutable revision</dt><dd><code>{String((job.manifest.model_source as Record<string, unknown>)?.revision ?? "")}</code></dd></div><div><dt>Logical inputs</dt><dd>{job.prompt_count.toLocaleString()}</dd></div><div><dt>Task output cap</dt><dd>{String((job.manifest.task_configuration as Record<string, unknown>)?.max_new_tokens ?? "—")}</dd></div><div><dt>Deadline</dt><dd>{new Date(job.deadline_at).toLocaleString()}</dd></div></dl></section></aside></div>
      <section className="detail-card attempt-card"><header><div><span>RECOVERY LOG</span><h2>Attempts and retries</h2></div><small>Each attempt has its own lease and receipt</small></header>{attempts.length ? <div className="attempt-list">{attempts.map((attempt) => <article key={attempt.id}><span className={`attempt-dot ${attempt.status.toLowerCase()}`} /><div><b>{attempt.role === "AUDIT" ? "Independent verification" : `Attempt ${attempt.attempt_number}`}</b><small>{short(attempt.vwu_id)} · {attempt.started_at ? new Date(attempt.started_at).toLocaleString() : "Lease issued"}</small></div><Status value={attempt.status} /><span><b>{attempt.actual_runtime_ms ? duration(Math.round(attempt.actual_runtime_ms / 1000)) : `≈ ${duration(attempt.predicted_runtime_seconds)}`}</b><small>{attempt.failure_reason ?? "Signed lease"}</small></span></article>)}</div> : <div className="empty-detail">No computer has claimed a work unit yet.</div>}</section>
      {job.output_available && <section className="completion-band"><span>✓</span><div><b>Your ordered results are ready.</b><p>All work units were accepted and aggregated in original input order.</p><code>SHA-256 {job.output_sha256}</code></div><button type="button" className="light-button" disabled={busy || downloading} onClick={() => void downloadOutput()}>{downloading ? "Downloading…" : "Download JSONL ↓"}</button></section>}
    </section>
  </VistaFrame>;
}

function ExecutionFlow({ status, plan }: { status: string; plan: ExecutionPlan | null }) {
  const stages = ["Submitted", "Planning", "Partitioned", "Executing", "Verifying", "Aggregating", "Completed"];
  const index = status === "verified" ? 6 : status === "auditing" || status === "arbitrating" ? 4 : status === "running" ? 3 : 2;
  return <section className="vista-execution-flow"><div className="execution-stages">{stages.map((stage, position) => <span className={position <= index ? "done" : ""} key={stage}><i>{position < index ? "✓" : position + 1}</i><b>{stage}</b></span>)}</div>{plan && <p><b>{plan.logical_input_count.toLocaleString()} logical inputs</b><em>→ VISTA ({plan.optimization.toLowerCase()}) →</em><b>{plan.physical_vwu_count} physical VWU{plan.physical_vwu_count === 1 ? "" : "s"}</b><small>target ≈ {plan.target_vwu_seconds}s each</small></p>}</section>;
}

function SessionLoader({ error, onRetry }: { error: string | null; onRetry: () => void }) { return <div className="page-loader" role="status" aria-live="polite"><Logo /><span>{error ? "We could not verify the browser session." : "Checking your account…"}</span>{error && <><small>{error}</small><button type="button" className="secondary-button" onClick={onRetry}>Try again</button></>}</div>; }
function AccountGate({ title, destination, action }: { title: string; destination: string; action: string }) { return <div className="vista-page-error"><span>!</span><h1>{title}</h1><p>Verico verifies the active browser account before loading any job data.</p><a className="primary-button" href={destination}>{action}</a></div>; }
function VistaFrame({ children }: { children: React.ReactNode }) { return <main className="site-shell"><header className="topbar"><a className="brand" href="/account"><Logo /><span>verico</span></a><nav className="public-nav"><a href="/account">Overview</a><a className="active" href="/developer">Workloads</a><a href="/proof">Verified results</a></nav><div className="header-actions"><a className="small-button" href="/developer#api-keys">SDK setup</a></div></header>{children}<footer className="footer"><Link className="brand light" href="/"><Logo /><span>verico</span></Link><p>Verified useful work, divided into safe independent units.</p><div><a href="/proof">Verification</a><span>© 2026 Verico</span></div></footer></main>; }
function Status({ value }: { value: string }) { return <span className={`status status-${value.toLowerCase().replace(/_/g, "-")}`}><i />{friendly(value)}</span>; }
function friendly(value: string) { return ({ QUEUED: "Waiting", LEASED: "Assigned", RUNNING: "Running", VERIFYING: "Being checked", ACCEPTED: "Accepted", RETRYING: "Retrying", FAILED: "Failed", CANCELLED: "Cancelled", COMMITTED: "Submitted", TIMED_OUT: "Timed out", REJECTED: "Rejected", NONE: "Not selected", PASSED: "Passed" } as Record<string, string>)[value] ?? value.toLowerCase().replace(/_/g, " "); }
function duration(seconds: number) { if (seconds < 60) return `${Math.max(0, seconds)} sec`; if (seconds < 3600) return `${Math.ceil(seconds / 60)} min`; return `${(seconds / 3600).toFixed(1)} hr`; }
function money(micros: number) { return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(micros / 1_000_000); }
function short(value: string) { return value.replace(/^[^_]+_/, "").slice(0, 10).toUpperCase(); }
function message(value: unknown) { return value instanceof Error ? value.message : "Something went wrong"; }
function expectedAccountHeader(account: AuthAccount): Record<string, string> { return { "X-Verico-Expected-Account": account.id }; }
function isAbortError(reason: unknown): boolean { return reason instanceof DOMException && reason.name === "AbortError"; }
class ApiError extends Error { constructor(message: string, readonly status: number, readonly code: string | null) { super(message); this.name = "ApiError"; } }
async function apiJson<T = Record<string, unknown>>(url: string, init?: RequestInit): Promise<T> { const response = await fetch(url, { ...init, credentials: "same-origin", cache: "no-store" }); const body = await response.json().catch(() => ({})) as Record<string, unknown>; if (!response.ok) throw new ApiError(typeof body.detail === "string" ? body.detail : "Something went wrong", response.status, typeof body.code === "string" ? body.code : typeof body.title === "string" ? body.title : null); return body as T; }
async function apiBlob(url: string, init?: RequestInit): Promise<Blob> { const response = await fetch(url, { ...init, credentials: "same-origin", cache: "no-store" }); if (!response.ok) { const body = await response.json().catch(() => ({})) as Record<string, unknown>; throw new ApiError(typeof body.detail === "string" ? body.detail : "Something went wrong", response.status, typeof body.code === "string" ? body.code : typeof body.title === "string" ? body.title : null); } return response.blob(); }
function downloadBlob(blob: Blob, filename: string): void { const url = URL.createObjectURL(blob); const link = document.createElement("a"); link.href = url; link.download = filename; link.rel = "noopener"; document.body.appendChild(link); link.click(); link.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 0); }
function Logo() { return <svg className="logo" viewBox="0 0 32 32" aria-hidden="true"><path d="M5 7.5 16 2l11 5.5v12L16 30 5 19.5v-12Z" fill="currentColor"/><path d="m10 15 4 4 8-9" fill="none" stroke="var(--logo-cut,#101614)" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"/></svg>; }
