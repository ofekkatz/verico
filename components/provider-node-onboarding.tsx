"use client";
/* eslint-disable @next/next/no-html-link-for-pages */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AUTH_SYNC_CHANNEL, AUTH_SYNC_STORAGE_KEY, LatestRequestGuard, isAuthSyncMessage } from "./auth-session";

type Account = { id: string; account_type: "buyer" | "provider"; display_name: string; role: "owner" | "operator" | "viewer" };
type Release = {
  metadata_version: 2; release_sequence: number; channel: "stable"; version: string; agent_version: string;
  protocol_version: 1; platform: "windows"; architecture: "x86_64";
  artifact_type: "windows_installer"; url: string; artifact_size_bytes: number; sha256: string;
  sbom_url: string; sbom_sha256: string; provenance_url: string; provenance_sha256: string;
  signatures: Array<{ key_id: string; signature: string }>; minimum_os_version: string;
  published_at: string; metadata_expires_at: string; source_commit: string; worker_source_commit: string;
  automatic_update: false;
};
type Pairing = {
  id: string; user_code: string; platform: string; architecture: string; agent_version: string; status: string;
  onboarding_state: string; error_code: string | null; expires_at: string; node_id: string | null;
};

export function ProviderNodeOnboarding() {
  const [account, setAccount] = useState<Account | null | undefined>(undefined);
  const [releases, setReleases] = useState<Release[]>([]);
  const [unsupportedHost, setUnsupportedHost] = useState(false);
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [code, setCode] = useState(() => typeof window === "undefined" ? "" : (new URLSearchParams(window.location.search).get("code") ?? "").toUpperCase());
  const [connectConsent, setConnectConsent] = useState(false);
  const [computeConsent, setComputeConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const authRequests = useRef(new LatestRequestGuard());
  const actionRequests = useRef(new LatestRequestGuard());
  const releaseRequests = useRef(new LatestRequestGuard());
  const selected = useMemo(() => releases.find((item) => item.platform === "windows" && item.architecture === "x86_64"), [releases]);
  const canPair = account?.account_type === "provider" && account.role === "owner";

  const lookup = useCallback(async (input: string) => {
    const normalized = input.trim().toUpperCase();
    if (!normalized || !canPair || !account) return;
    const request = actionRequests.current.begin();
    setBusy(true); setError(null);
    try {
      const result = await apiJson<{ pairing: Pairing }>(`/api/v1/onboarding/pairing-sessions/code/${encodeURIComponent(normalized)}`, {
        headers: { "X-Verico-Expected-Account": account.id }, signal: request.signal,
      });
      if (!actionRequests.current.isCurrent(request.generation)) return;
      setPairing(result.pairing); setCode(result.pairing.user_code);
    } catch (reason) { if (!isAbortError(reason) && actionRequests.current.isCurrent(request.generation)) setError(message(reason)); }
    finally { if (actionRequests.current.isCurrent(request.generation)) setBusy(false); }
  }, [account, canPair]);

  const resolveAccount = useCallback(async () => {
    const request = authRequests.current.begin();
    actionRequests.current.cancel();
    setAccount(undefined); setPairing(null); setConnectConsent(false); setComputeConsent(false); setBusy(false); setError(null);
    try {
      const value = await apiJson<{ account: Account | null }>("/api/v1/auth/me", { signal: request.signal });
      if (authRequests.current.isCurrent(request.generation)) setAccount(value.account);
    } catch (reason) {
      if (!isAbortError(reason) && authRequests.current.isCurrent(request.generation)) setError(message(reason));
    }
  }, []);

  const resolveReleases = useCallback(async () => {
    const request = releaseRequests.current.begin();
    setReleases([]);
    try {
      const value = await apiJson<{ releases: Release[] }>("/api/v1/onboarding/releases", { signal: request.signal });
      if (releaseRequests.current.isCurrent(request.generation)) setReleases(value.releases);
    } catch (reason) {
      if (!isAbortError(reason) && releaseRequests.current.isCurrent(request.generation)) setError(message(reason));
    }
  }, []);

  useEffect(() => {
    const authGuard = authRequests.current;
    const actionGuard = actionRequests.current;
    const kickoff = window.setTimeout(() => { void resolveAccount(); }, 0);
    return () => { window.clearTimeout(kickoff); authGuard.cancel(); actionGuard.cancel(); };
  }, [resolveAccount]);

  useEffect(() => {
    const revalidate = () => { void resolveAccount(); };
    const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(AUTH_SYNC_CHANNEL);
    if (channel) channel.onmessage = (event: MessageEvent<unknown>) => { if (isAuthSyncMessage(event.data)) revalidate(); };
    const onStorage = (event: StorageEvent) => { if (event.key === AUTH_SYNC_STORAGE_KEY && event.newValue) revalidate(); };
    window.addEventListener("storage", onStorage);
    return () => { window.removeEventListener("storage", onStorage); channel?.close(); };
  }, [resolveAccount]);

  useEffect(() => {
    const releaseGuard = releaseRequests.current;
    const kickoff = window.setTimeout(() => { void resolveReleases(); }, 0);
    return () => { window.clearTimeout(kickoff); releaseGuard.cancel(); };
  }, [resolveReleases]);

  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      void resolveAccount();
      void resolveReleases();
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, [resolveAccount, resolveReleases]);

  useEffect(() => {
    if (releases.length === 0) return;
    const nextExpiry = Math.min(...releases.map((release) => Date.parse(release.metadata_expires_at)));
    const delay = Math.min(Math.max(0, nextExpiry - Date.now()), 2_147_000_000);
    const timer = window.setTimeout(() => {
      setReleases((current) => current.filter((release) => Date.parse(release.metadata_expires_at) > Date.now()));
    }, delay);
    return () => window.clearTimeout(timer);
  }, [releases]);

  useEffect(() => {
    let active = true;
    const kickoff = window.setTimeout(() => {
      void detectedHostPlatform().then((platform) => {
        if (active) setUnsupportedHost(platform === "unsupported");
      });
    }, 0);
    return () => { active = false; window.clearTimeout(kickoff); };
  }, []);

  useEffect(() => {
    if (!canPair) return;
    const queryCode = new URLSearchParams(window.location.search).get("code") ?? "";
    const kickoff = queryCode ? window.setTimeout(() => void lookup(queryCode), 0) : undefined;
    return () => { if (kickoff !== undefined) window.clearTimeout(kickoff); };
  }, [canPair, lookup]);

  async function approve() {
    if (!canPair || !account || !pairing || !connectConsent || !computeConsent) return;
    const request = actionRequests.current.begin();
    setBusy(true); setError(null);
    try {
      await apiJson(`/api/v1/onboarding/pairing-sessions/${encodeURIComponent(pairing.id)}/approve`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-Verico-Expected-Account": account.id },
        body: JSON.stringify({ schema_version: 1, connect_machine: true, compute_consent_acknowledged: true }),
        signal: request.signal,
      });
      if (!actionRequests.current.isCurrent(request.generation)) return;
      setPairing({ ...pairing, status: "APPROVED" });
    } catch (reason) { if (!isAbortError(reason) && actionRequests.current.isCurrent(request.generation)) setError(message(reason)); }
    finally { if (actionRequests.current.isCurrent(request.generation)) setBusy(false); }
  }

  if (account === undefined) return <main className="site-shell onboarding-page"><header className="topbar"><a className="brand" href="/"><Logo /><span>verico</span></a><nav className="public-nav" /><div className="header-actions"><span className="auth-status">Checking session…</span></div></header><div className="page-loader" role="status" aria-live="polite"><Logo /><span>{error ? "We could not verify the browser session." : "Checking your provider account…"}</span>{error && <button className="secondary-button" type="button" onClick={() => void resolveAccount()}>Try again</button>}</div></main>;

  return <main className="site-shell onboarding-page">
    <header className="topbar"><a className="brand" href="/account"><Logo /><span>verico</span></a><nav className="public-nav"><a href="/account">Overview</a><a className="active" href="/provider">My computers</a><a href="/proof">Verified work</a></nav><div className="header-actions"><a className="text-button" href="/provider">Back to computers</a></div></header>
    <section className="onboarding-shell">
      <div className="onboarding-heading"><span>VERICO NODE</span><h1>Connect a computer without the command line.</h1><p>Download the signed installer, approve this machine in your browser, and let the existing VISTA runtime verify it before compute can be enabled.</p></div>
      {account === null && <div className="onboarding-alert"><b>Sign in required</b><p>Use a compute-host account to approve a machine.</p><a className="primary-button" href="/signin">Sign in</a></div>}
      {account?.account_type === "buyer" && <div className="onboarding-alert"><b>Provider account required</b><p>This account requests compute. Sign into an account configured to share computers.</p></div>}
      {account?.account_type === "provider" && account.role !== "owner" && <div className="onboarding-alert"><b>Account owner approval required</b><p>Only the provider workspace owner can connect a new computer.</p></div>}
      <div className="onboarding-columns">
        <section className="onboarding-card"><span>1 · DOWNLOAD</span><h2>Verico Node installer</h2><p>Only stable Windows x86-64 artifacts that pass Verico’s independent release-signing threshold are listed. Updates remain a deliberate, manual install until rollback-safe automatic updates ship.</p><div className="release-selectors"><div className="release-architecture"><span>Operating system</span><b>Windows</b></div><div className="release-architecture"><span>Architecture</span><b>x86-64 only</b></div></div>{unsupportedHost && <div className="release-unavailable"><b>This computer is not currently supported.</b><p>The public installer currently supports Windows x86-64 only. Linux remains unavailable until Verico can distribute it through a signed APT repository.</p></div>}{selected ? <><div className="release-verified" role="status"><b>Release metadata verified</b><span>Trusted threshold signatures passed on the server. Metadata expires {formatDate(selected.metadata_expires_at)}.</span></div><dl className="release-details"><div><dt>Version</dt><dd>{selected.version}</dd></div><div><dt>Node agent</dt><dd>{selected.agent_version}</dd></div><div><dt>Minimum OS</dt><dd>{selected.minimum_os_version}</dd></div><div><dt>Download size</dt><dd>{formatBytes(selected.artifact_size_bytes)}</dd></div><div className="release-hash"><dt>SHA-256</dt><dd><code>{selected.sha256}</code></dd></div></dl><div className="release-evidence"><a href={selected.sbom_url} rel="noreferrer">Software bill of materials</a><a href={selected.provenance_url} rel="noreferrer">Build provenance</a></div><p className="release-trust-note">Windows must show a valid Verico Authenticode publisher before you continue. Cancel installation if the publisher is missing or untrusted.</p><a className="primary-button" href={selected.url} rel="noreferrer">Download Verico Node {selected.version}</a></> : <div className="release-unavailable"><b>No verified Windows build is currently published.</b><p>Release CI must publish a current artifact, SBOM, provenance record, and enough trusted signatures before a download appears. No unverified fallback is offered.</p></div>}</section>
        <section className="onboarding-card"><span>2 · CONNECT</span><h2>Approve this machine</h2><p>The installer opens this page with a short-lived code. The permanent node credential is returned only to that installer and never embedded in the download.</p><div className="pairing-code"><input value={code} onChange={(event) => setCode(event.target.value.toUpperCase())} maxLength={9} placeholder="ABCD-1234" disabled={!canPair} /><button className="secondary-button" disabled={busy || !code || !canPair} onClick={() => void lookup(code)}>Find machine</button></div>{pairing && canPair && <div className="pairing-review"><dl><div><dt>System</dt><dd>{pairing.platform} · {pairing.architecture}</dd></div><div><dt>Agent</dt><dd>{pairing.agent_version}</dd></div><div><dt>Status</dt><dd>{friendly(pairing.status)}</dd></div></dl>{pairing.status === "PENDING" && <><label><input type="checkbox" checked={connectConsent} onChange={(event) => setConnectConsent(event.target.checked)} /> Connect this machine to my provider account.</label><label><input type="checkbox" checked={computeConsent} onChange={(event) => setComputeConsent(event.target.checked)} /> I understand that, after I separately enable sharing, workloads may use CPU/GPU, electricity, bandwidth, heat, and temporary storage.</label><button className="primary-button" disabled={busy || !connectConsent || !computeConsent || !canPair} onClick={() => void approve()}>{busy ? "Approving…" : "Approve machine"}</button></>}{pairing.status === "APPROVED" && <div className="pairing-success"><b>Approved</b><p>Return to the installer. Compute is still disabled until diagnostics and the real VISTA self-test pass.</p></div>}</div>}{error && <div className="vista-error"><b>Couldn’t continue</b><span>{error}</span></div>}</section>
      </div>
      <section className="onboarding-boundary"><h2>What the node can—and cannot—do</h2><div><article><b>Outbound only</b><p>No router setup, inbound port, or public IP is required.</p></article><article><b>Typed operations</b><p>The server can assign existing signed VISTA leases. It cannot send privileged shell commands.</p></article><article><b>Separate consent</b><p>Installing the application and enabling marketplace compute are separate decisions.</p></article><article><b>Revocable link</b><p>Removal blocks new work immediately. An online node erases its credential and exits after acknowledging the stop command.</p></article></div></section>
    </section>
  </main>;
}

function friendly(value: string) { return value.toLowerCase().replace(/_/g, " ").replace(/^./, (letter) => letter.toUpperCase()); }
async function detectedHostPlatform(): Promise<"windows" | "unsupported" | null> {
  if (typeof navigator === "undefined") return null;
  type UserAgentData = {
    platform?: string;
    getHighEntropyValues?: (hints: string[]) => Promise<{ architecture?: string; bitness?: string; platform?: string }>;
  };
  const uaData = (navigator as Navigator & { userAgentData?: UserAgentData }).userAgentData;
  let highEntropy = "";
  try {
    const values = await uaData?.getHighEntropyValues?.(["architecture", "bitness", "platform"]);
    highEntropy = `${values?.platform ?? ""} ${values?.architecture ?? ""} ${values?.bitness ?? ""}`;
  } catch {
    // Older browsers omit or restrict UA Client Hints; the signed installer
    // remains the authoritative architecture boundary.
  }
  const value = `${highEntropy} ${uaData?.platform ?? navigator.platform} ${navigator.userAgent}`.toLowerCase();
  const isArm = /(?:arm64|aarch64|\barm\b)/.test(value);
  if (isArm) return "unsupported";
  return value.includes("win") ? "windows" : "unsupported";
}
function formatBytes(value: number): string { if (value < 1024 ** 2) return `${Math.ceil(value / 1024)} KB`; return `${(value / 1024 ** 2).toFixed(value < 10 * 1024 ** 2 ? 1 : 0)} MB`; }
function formatDate(value: string): string { return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(value)); }
function message(value: unknown) { return value instanceof Error ? value.message : "Something went wrong"; }
async function apiJson<T = Record<string, unknown>>(url: string, init?: RequestInit): Promise<T> { const response = await fetch(url, { ...init, credentials: "same-origin", cache: "no-store" }); const body = await response.json().catch(() => ({})) as Record<string, unknown>; if (!response.ok) throw new Error(typeof body.detail === "string" ? body.detail : "Something went wrong"); return body as T; }
function isAbortError(error: unknown): boolean { return error instanceof DOMException && error.name === "AbortError"; }
function Logo() { return <svg className="logo" viewBox="0 0 32 32" aria-hidden="true"><path d="M5 7.5 16 2l11 5.5v12L16 30 5 19.5v-12Z" fill="currentColor"/><path d="m10 15 4 4 8-9" fill="none" stroke="var(--logo-cut,#101614)" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"/></svg>; }
