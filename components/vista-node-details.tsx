"use client";

import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  AccountSurfaceRequestCoordinator, AUTH_SYNC_CHANNEL, AUTH_SYNC_STORAGE_KEY,
  isAuthSyncMessage, type AuthAccount,
} from "./auth-session";

type NodeDetail = {
  id: string; name: string; status: string; availability: string; completed_work: number; failed_work: number;
  sandbox_earnings_micros: number;
  last_seen_at: string | null; current_work_unit: string | null;
  hardware: Record<string, string | number | null>;
  health: { overall_status?: string; checked_at?: string; checks?: Array<{ code: string; status: string; message: string; remediation: string | null }> };
  benchmark: { benchmark_score?: number; fp16_matmul_tflops?: number | null; bf16_supported?: boolean; int8_supported?: boolean; tensor_sanity_passed?: boolean };
  performance: { successful_leases: number; failed_leases: number; timed_out_leases: number; verification_failures: number; recent_uptime: number };
  cache: { entries: number; size_bytes: number };
  lifecycle: {
    desired_state: "RUNNING" | "PAUSED" | "STOPPED";
    observed_state: "REGISTERING" | "READY" | "BUSY" | "PAUSED" | "DRAINING" | "STOPPED" | "OFFLINE";
    credential_state: "ACTIVE" | "CONTROL_ONLY" | "REVOKED";
    work_state: "IDLE" | "LEASED" | "DRAINING" | "STOPPED";
    revocation_requested_at: string | null;
    revocation_acknowledged_at: string | null;
    revoked_at: string | null;
  };
  preferences: { available: boolean; maximum_vram_mb: number; schedule: { timezone?: string; windows?: Array<{ days: number[]; start: string; end: string }> }; minimum_rate_micros_per_hour: number; maximum_download_bytes: number; cache_limit_bytes: number };
};
type Recent = { id: string; role: string; status: string; started_at: string | null; completed_at: string | null; predicted_runtime_seconds: number; actual_runtime_ms: number | null; failure_reason: string | null };
type CacheItem = { content_hash: string; size_bytes: number; artifact_type: string; source: string; last_access_at: string };

export function VistaNodeDetails({ nodeId }: { nodeId: string }) {
  const [account, setAccount] = useState<AuthAccount | null | undefined>(undefined);
  const [authError, setAuthError] = useState<string | null>(null);
  const [node, setNode] = useState<NodeDetail | null>(null);
  const [recent, setRecent] = useState<Recent[]>([]);
  const [cache, setCache] = useState<CacheItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [removeConfirmation, setRemoveConfirmation] = useState("");
  const [removing, setRemoving] = useState(false);
  const [removed, setRemoved] = useState(false);
  const loadedOnce = useRef(false);
  const requests = useRef(new AccountSurfaceRequestCoordinator());

  const clearAccountState = useCallback(() => {
    loadedOnce.current = false;
    setNode(null); setRecent([]); setCache([]); setError(null); setBusy(false); setSaved(false);
    setRemoveOpen(false); setRemoveConfirmation(""); setRemoving(false); setRemoved(false);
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
    if (account?.account_type !== "provider") return;
    const request = requests.current.beginRead();
    if (!request) return;
    try {
      const detail = await apiJson<{ node: NodeDetail; recent_work: Recent[]; cache: CacheItem[] }>(`/api/v1/vista/nodes/${encodeURIComponent(nodeId)}`, {
        headers: expectedAccountHeader(account), signal: request.signal,
      });
      if (!requests.current.isCurrentRead(request.generation)) return;
      loadedOnce.current = true;
      setNode(detail.node); setRecent(detail.recent_work); setCache(detail.cache); setError(null);
    } catch (reason) {
      if (isAbortError(reason) || !requests.current.isCurrentRead(request.generation)) return;
      if (reason instanceof ApiError && reason.status === 404 && loadedOnce.current) {
        setRemoved(true); setNode(null); setError(null);
      } else {
        setError(message(reason));
      }
    }
  }, [account, nodeId]);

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
    if (account?.account_type !== "provider" || removed || busy || removing) return;
    const kickoff = window.setTimeout(() => void load(), 0);
    const timer = window.setInterval(() => void load(), node?.lifecycle.desired_state === "STOPPED" ? 3_000 : 10_000);
    return () => { window.clearTimeout(kickoff); window.clearInterval(timer); };
  }, [account?.account_type, busy, load, node?.lifecycle.desired_state, removed, removing]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (account?.account_type !== "provider" || busy || removing || !node || node.lifecycle.desired_state === "STOPPED") return;
    const request = requests.current.beginAction();
    let reload = false;
    setBusy(true); setSaved(false); setError(null);
    const form = new FormData(event.currentTarget);
    const scheduled = form.get("scheduled") === "on";
    const payload = {
      available: form.get("available") === "on",
      maximum_vram_mb: Number(form.get("maximum_vram_mb")),
      schedule: {
        timezone: String(form.get("timezone") || "UTC"),
        windows: scheduled ? [{ days: [0, 1, 2, 3, 4, 5, 6], start: String(form.get("start")), end: String(form.get("end")) }] : [],
      },
      minimum_rate_micros_per_hour: Math.round(Number(form.get("minimum_rate")) * 1_000_000),
      maximum_download_bytes: Math.round(Number(form.get("maximum_download_gb")) * 1_073_741_824),
      cache_limit_bytes: Math.round(Number(form.get("cache_limit_gb")) * 1_073_741_824),
    };
    try {
      await apiJson(`/api/v1/vista/nodes/${encodeURIComponent(nodeId)}/preferences`, { method: "POST", headers: { "Content-Type": "application/json", ...expectedAccountHeader(account) }, body: JSON.stringify(payload), signal: request.signal });
      if (requests.current.isCurrentAction(request.generation)) { setSaved(true); reload = true; window.setTimeout(() => setSaved(false), 2500); }
    } catch (reason) { if (!isAbortError(reason) && requests.current.isCurrentAction(request.generation)) setError(message(reason)); }
    finally {
      const current = requests.current.isCurrentAction(request.generation);
      requests.current.finishAction(request.generation);
      if (current) setBusy(false);
    }
    if (reload) void load();
  }

  async function removeComputer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (account?.account_type !== "provider" || account.role !== "owner" || !node || removing || busy || removeConfirmation !== node.name) return;
    const request = requests.current.beginAction();
    setRemoving(true); setError(null);
    try {
      const result = await apiJson<{
        removal_status: "AWAITING_NODE_ACKNOWLEDGEMENT" | "ACKNOWLEDGED";
        lifecycle: NodeDetail["lifecycle"];
      }>(`/api/v1/vista/nodes/${encodeURIComponent(nodeId)}/revoke`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...expectedAccountHeader(account) },
        body: JSON.stringify({
          schema_version: 1,
          confirm_node_id: nodeId,
          reason: "Removed from the provider dashboard",
        }), signal: request.signal,
      });
      if (!requests.current.isCurrentAction(request.generation)) return;
      setRemoveOpen(false);
      setRemoveConfirmation("");
      if (result.removal_status === "ACKNOWLEDGED") {
        setRemoved(true); setNode(null);
      } else {
        setNode((current) => current ? {
          ...current,
          status: "OFFLINE",
          availability: "UNAVAILABLE",
          current_work_unit: null,
          lifecycle: result.lifecycle,
          preferences: { ...current.preferences, available: false },
        } : current);
      }
    } catch (reason) { if (!isAbortError(reason) && requests.current.isCurrentAction(request.generation)) setError(message(reason)); }
    finally {
      const current = requests.current.isCurrentAction(request.generation);
      requests.current.finishAction(request.generation);
      if (current) setRemoving(false);
    }
  }

  if (account === undefined) return <Frame><SessionLoader error={authError} onRetry={() => void resolveAccount()} /></Frame>;
  if (account === null) return <Frame><AccountGate title="Sign in to open this computer." destination="/signin" action="Sign in" /></Frame>;
  if (account.account_type !== "provider") return <Frame><AccountGate title="This computer belongs to a compute-host workspace." destination="/account" action="Open my account" /></Frame>;
  if (removed) return <Frame><div className="vista-page-error node-removed-confirmation"><span>✓</span><h1>Computer removed.</h1><p>Its authorization is no longer linked to this provider account, and it cannot receive Verico work. Pairing it again will create a new credential.</p><a className="primary-button" href="/provider">Back to my computers</a></div></Frame>;
  if (error && !node) return <Frame><div className="vista-page-error"><span>!</span><h1>We couldn’t open this computer.</h1><p>{error}</p><a className="primary-button" href="/provider">Back to my computers</a></div></Frame>;
  if (!node) return <Frame><div className="vista-detail-skeleton"><i /><i /><i /><i /></div></Frame>;
  const prefs = node.preferences;
  const scheduleWindow = prefs.schedule?.windows?.[0];
  const stopping = node.lifecycle.desired_state === "STOPPED";
  return <Frame><section className="vista-detail-page node-detail-page">
    <div className="detail-breadcrumb"><a href="/provider">← My computers</a><span>/</span><b>{node.name}</b></div>
    <header className="vista-job-hero node-hero"><div><span className="detail-kicker">SHARED COMPUTER</span><div className="detail-title-line"><h1>{node.name}</h1><Status value={stopping ? "REMOVING" : node.status} /></div><p>{String(node.hardware.gpu_model)} · {Math.round(Number(node.hardware.vram_total_mb) / 1024)} GB graphics memory · {String(node.hardware.operating_system)}</p><div className="manifest-chip"><i className={!stopping && online(node.last_seen_at) ? "online" : ""} /><span>{stopping ? "Terminal unlink command issued" : online(node.last_seen_at) ? "Secure check-ins active" : "Last seen " + relative(node.last_seen_at)}</span></div></div><div className="node-availability"><span>SHARING</span><b>{stopping ? "Stopped" : node.availability === "AVAILABLE" ? "Available" : node.availability === "SCHEDULED" ? "Outside schedule" : "Paused"}</b><small>{stopping ? "No new work can be assigned." : "The helper requests one suitable task at a time."}</small></div></header>
    {stopping && <section className="node-removal-pending" role="status" aria-live="polite"><span>REMOVAL IN PROGRESS</span><h2>Sharing stopped immediately.</h2><p>Verico is waiting for this computer’s outbound agent to erase its local credential and exit. It is already unschedulable, and any in-flight assignment was invalidated and returned to the queue.</p><dl><div><dt>Server authorization</dt><dd>Work access revoked</dd></div><div><dt>Computer acknowledgement</dt><dd>{node.lifecycle.observed_state === "STOPPED" ? "Received" : "Waiting for its next check-in"}</dd></div></dl></section>}
    <div className="metric-grid node-metrics"><Metric label="Current task" value={stopping ? "Stopped" : node.current_work_unit ? short(node.current_work_unit) : "Waiting"} note={stopping ? "Assignments disabled" : node.current_work_unit ? "Running independently" : "Ready for compatible work"} /><Metric label="Accepted work" value={String(node.completed_work)} note="Verified useful work units" /><Metric label="Reliability" value={`${Math.round(node.performance.recent_uptime * 100)}%`} note={`${node.performance.timed_out_leases} timed-out leases`} /><Metric label="Sandbox earnings" value={money(node.sandbox_earnings_micros)} note="No real payout is enabled" /></div>
    <div className="vista-detail-grid node-grid"><div><section className="detail-card health-card"><header><div><span>RUNTIME HEALTH</span><h2>{node.health.overall_status === "PASS" ? "Everything required is working" : "This computer needs attention"}</h2></div><strong className={node.health.overall_status === "PASS" ? "good" : "bad"}>{node.health.overall_status === "PASS" ? "Healthy" : "Review"}</strong></header><div className="node-health-list">{node.health.checks?.map((check) => <article key={check.code}><i className={check.status.toLowerCase()}>{check.status === "PASS" ? "✓" : check.status === "WARN" ? "!" : "×"}</i><div><b>{check.message}</b>{check.remediation && <span>{check.remediation}</span>}</div></article>)}</div></section><section className="detail-card"><header><div><span>RECENT WORK</span><h2>Tasks handled by this computer</h2></div></header>{recent.length ? <div className="attempt-list">{recent.map((item) => <article key={item.id}><span className={`attempt-dot ${item.status.toLowerCase()}`} /><div><b>{item.role === "AUDIT" ? "Independent verification" : "AI model task"}</b><small>{item.started_at ? new Date(item.started_at).toLocaleString() : "Lease issued"}</small></div><Status value={item.status} /><span><b>{item.actual_runtime_ms ? duration(Math.round(item.actual_runtime_ms / 1000)) : `≈ ${duration(item.predicted_runtime_seconds)}`}</b><small>{item.failure_reason ?? "Receipt-bound execution"}</small></span></article>)}</div> : <div className="empty-detail">Compatible work will appear here after the helper receives its first task.</div>}</section></div>
      <aside><section className="detail-card benchmark-card"><header><div><span>PERFORMANCE CHECK</span><h2>Lightweight benchmark</h2></div><i>↗</i></header><div className="score-ring" style={{ "--score": `${Math.min(100, Math.max(5, (node.benchmark.benchmark_score ?? 0) * 50))}%` } as React.CSSProperties}><b>{(node.benchmark.benchmark_score ?? 0).toFixed(2)}×</b><span>reference score</span></div><dl><div><dt>FP16 matrix work</dt><dd>{node.benchmark.fp16_matmul_tflops ? `${node.benchmark.fp16_matmul_tflops} TFLOPS` : "CPU mode"}</dd></div><div><dt>BF16 support</dt><dd>{node.benchmark.bf16_supported ? "Yes" : "No"}</dd></div><div><dt>INT8 support</dt><dd>{node.benchmark.int8_supported ? "Yes" : "No"}</dd></div><div><dt>Tensor sanity</dt><dd>{node.benchmark.tensor_sanity_passed ? "Passed" : "Needs attention"}</dd></div></dl></section><section className="detail-card model-cache-card"><header><div><span>MODEL CACHE</span><h2>{formatBytes(node.cache.size_bytes)} stored</h2></div><b>{node.cache.entries}</b></header><div className="cache-meter"><i style={{ width: `${Math.min(100, node.cache.size_bytes / Math.max(1, prefs.cache_limit_bytes) * 100)}%` }} /></div><p>Models are addressed by content hash. Least-recently used items are removed automatically at your limit.</p>{cache.slice(0, 4).map((item) => <div className="cache-item" key={item.content_hash}><span><b>{sourceName(item.source)}</b><small>{item.artifact_type} · {formatBytes(item.size_bytes)}</small></span><code>{item.content_hash.slice(0, 10)}…</code></div>)}</section></aside></div>
    {!stopping && <section className="detail-card preference-panel"><header><div><span>YOUR BOUNDARIES</span><h2>Availability, costs, and storage</h2></div>{saved && <strong className="saved-label">Saved ✓</strong>}</header><form onSubmit={(event) => void save(event)}><label className="toggle-row preference-toggle"><input type="checkbox" name="available" defaultChecked={prefs.available} /><span><b>Share this computer</b><small>Turn off to stop receiving new work. A currently running task may finish.</small></span></label><div className="preference-form-grid"><label><span>Maximum graphics memory</span><select name="maximum_vram_mb" defaultValue={prefs.maximum_vram_mb}><option value={Number(node.hardware.vram_total_mb)}>Use available memory · {Math.round(Number(node.hardware.vram_total_mb) / 1024)} GB</option>{[4, 6, 8, 10, 12, 16, 24].filter((value) => value * 1024 <= Number(node.hardware.vram_total_mb)).map((value) => <option key={value} value={value * 1024}>Up to {value} GB</option>)}</select></label><label><span>Minimum sandbox rate / hour</span><div className="money-input"><i>$</i><input name="minimum_rate" type="number" min="0" step="0.05" defaultValue={(prefs.minimum_rate_micros_per_hour / 1_000_000).toFixed(2)} /></div></label><label><span>Maximum single download</span><div className="unit-input"><input name="maximum_download_gb" type="number" min="0" step="1" defaultValue={Math.round(prefs.maximum_download_bytes / 1_073_741_824)} /><i>GB</i></div></label><label><span>Model cache limit</span><div className="unit-input"><input name="cache_limit_gb" type="number" min="0.5" step="1" defaultValue={Math.round(prefs.cache_limit_bytes / 1_073_741_824)} /><i>GB</i></div></label></div><div className="schedule-editor"><label className="toggle-row"><input type="checkbox" name="scheduled" defaultChecked={Boolean(scheduleWindow)} /><span><b>Use a daily sharing schedule</b><small>When enabled, the helper polls only inside this window.</small></span></label><div><label><span>Timezone</span><input name="timezone" defaultValue={prefs.schedule?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone} /></label><label><span>Start</span><input type="time" name="start" defaultValue={scheduleWindow?.start ?? "18:00"} /></label><label><span>End</span><input type="time" name="end" defaultValue={scheduleWindow?.end ?? "23:30"} /></label></div></div>{error && <div className="vista-error"><b>Couldn’t save</b><span>{error}</span></div>}<button className="primary-button" disabled={busy}>{busy ? "Saving…" : "Save preferences"} →</button></form></section>}
    <details className="advanced-diagnostics"><summary>Advanced diagnostics</summary><dl><div><dt>Processor</dt><dd>{String(node.hardware.cpu_model)} · {String(node.hardware.cpu_cores)} cores</dd></div><div><dt>System memory</dt><dd>{formatBytes(Number(node.hardware.system_ram_mb) * 1_048_576)}</dd></div><div><dt>Driver</dt><dd>{String(node.hardware.driver_version ?? "Not detected")}</dd></div><div><dt>Accelerator runtime</dt><dd>{String(node.hardware.accelerator_runtime_version ?? "CPU mode")}</dd></div><div><dt>Available disk</dt><dd>{formatBytes(Number(node.hardware.disk_available_bytes))}</dd></div><div><dt>Verification failures</dt><dd>{node.performance.verification_failures}</dd></div></dl></details>
    {!stopping && account.role === "owner" && <section className="node-danger-zone"><div><span>REMOVE COMPUTER</span><h2>Permanently unlink this machine</h2><p>Removal stops new work immediately, invalidates any active assignment, and tells the node to erase its credential and exit at its next outbound check-in.</p></div>{removeOpen ? <form onSubmit={(event) => void removeComputer(event)}><label htmlFor="remove-computer-confirmation">Type <strong>{node.name}</strong> to confirm</label><input id="remove-computer-confirmation" value={removeConfirmation} onChange={(event) => setRemoveConfirmation(event.target.value)} autoComplete="off" /><div><button type="button" className="secondary-button" disabled={removing} onClick={() => { setRemoveOpen(false); setRemoveConfirmation(""); }}>Cancel</button><button type="submit" className="danger-button" disabled={removing || removeConfirmation !== node.name}>{removing ? "Removing…" : "Remove computer"}</button></div>{error && <div className="vista-error"><b>Couldn’t remove this computer</b><span>{error}</span></div>}</form> : <button type="button" className="danger-button" onClick={() => { setError(null); setRemoveOpen(true); }}>Remove computer…</button>}</section>}
  </section></Frame>;
}

function SessionLoader({ error, onRetry }: { error: string | null; onRetry: () => void }) { return <div className="page-loader" role="status" aria-live="polite"><Logo /><span>{error ? "We could not verify the browser session." : "Checking your provider account…"}</span>{error && <><small>{error}</small><button type="button" className="secondary-button" onClick={onRetry}>Try again</button></>}</div>; }
function AccountGate({ title, destination, action }: { title: string; destination: string; action: string }) { return <div className="vista-page-error"><span>!</span><h1>{title}</h1><p>Verico verifies the active browser account before loading any computer data.</p><a className="primary-button" href={destination}>{action}</a></div>; }
function Frame({ children }: { children: React.ReactNode }) { return <main className="site-shell"><header className="topbar"><a className="brand" href="/account"><Logo /><span>verico</span></a><nav className="public-nav"><a href="/account">Overview</a><a className="active" href="/provider">My computers</a><a href="/proof">Verified work</a></nav><div className="header-actions"><a className="small-button" href="/provider">Add computer</a></div></header>{children}<footer className="footer"><Link className="brand light" href="/"><Logo /><span>verico</span></Link><p>Your computer. Your limits. Verified useful work.</p><div><a href="/proof">Verification</a><span>© 2026 Verico</span></div></footer></main>; }
function Metric({ label, value, note }: { label: string; value: string; note: string }) { return <article className="metric-card mint"><span>{label}</span><strong>{value}</strong><small>{note}</small></article>; }
function Status({ value }: { value: string }) { return <span className={`status status-${value.toLowerCase().replace(/_/g, "-")}`}><i />{({ READY: "Ready", BUSY: "Busy", NEEDS_ATTENTION: "Needs attention", OFFLINE: "Offline", REMOVING: "Removing", LEASED: "Assigned", RUNNING: "Running", COMMITTED: "Being checked", ACCEPTED: "Accepted", FAILED: "Failed", TIMED_OUT: "Timed out", REJECTED: "Rejected" } as Record<string, string>)[value] ?? value.toLowerCase()}</span>; }
function online(value: string | null) { return Boolean(value && Date.now() - new Date(value).getTime() < 180_000); }
function relative(value: string | null) { if (!value) return "never"; const minutes = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 60_000)); return minutes < 1 ? "just now" : `${minutes} min ago`; }
function sourceName(value: string) { return value.split("@")[0].split("/").slice(-2).join("/"); }
function formatBytes(value: number) { return value >= 1_073_741_824 ? `${(value / 1_073_741_824).toFixed(1)} GB` : `${Math.ceil(value / 1_048_576)} MB`; }
function duration(seconds: number) { return seconds < 60 ? `${seconds} sec` : seconds < 3600 ? `${Math.ceil(seconds / 60)} min` : `${(seconds / 3600).toFixed(1)} hr`; }
function money(micros: number) { return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(micros / 1_000_000); }
function short(value: string) { return value.replace(/^[^_]+_/, "").slice(0, 9).toUpperCase(); }
function message(value: unknown) { return value instanceof Error ? value.message : "Something went wrong"; }
class ApiError extends Error { constructor(message: string, readonly status: number, readonly code: string | null) { super(message); this.name = "ApiError"; } }
function expectedAccountHeader(account: AuthAccount): Record<string, string> { return { "X-Verico-Expected-Account": account.id }; }
function isAbortError(reason: unknown): boolean { return reason instanceof DOMException && reason.name === "AbortError"; }
async function apiJson<T = Record<string, unknown>>(url: string, init?: RequestInit): Promise<T> { const response = await fetch(url, { ...init, credentials: "same-origin", cache: "no-store" }); const body = await response.json().catch(() => ({})) as Record<string, unknown>; if (!response.ok) throw new ApiError(typeof body.detail === "string" ? body.detail : "Something went wrong", response.status, typeof body.code === "string" ? body.code : typeof body.title === "string" ? body.title : null); return body as T; }
function Logo() { return <svg className="logo" viewBox="0 0 32 32" aria-hidden="true"><path d="M5 7.5 16 2l11 5.5v12L16 30 5 19.5v-12Z" fill="currentColor"/><path d="m10 15 4 4 8-9" fill="none" stroke="var(--logo-cut,#101614)" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"/></svg>; }
