"use client";
/* eslint-disable @next/next/no-html-link-for-pages */

import { FormEvent, ReactNode, useCallback, useEffect, useReducer, useRef, useState } from "react";
import {
  AUTH_SYNC_CHANNEL, AUTH_SYNC_STORAGE_KEY, LatestRequestGuard, initialAuthState,
  isAuthSyncMessage, maySubmitCredentials, reduceAuthState, type AuthAccount,
} from "./auth-session";
import { VistaProviderOnboarding } from "./vista-provider-onboarding";

export type Area = "home" | "buyer" | "provider" | "proof" | "account" | "signin" | "signup" | "risk" | "capital";
type Account = AuthAccount;
type Job = { id: string; model_id: string; workload_kind?: string; status: string; verification_status: string; requested_assurance: string; execution_assurance: string; certificate_id: string | null; prompt_count: number; estimated_cost_micros: number; actual_cost_micros: number | null; created_at: string };
type Computer = { id: string; name: string; status: string; gpu_model: string; vram_mb: number; region: string; reputation_milli: number; proof_successes: number; proof_failures: number; accepted_tasks: number; last_seen_at: string | null; vista_managed?: boolean | number; lifecycle?: { desired_state: "RUNNING" | "PAUSED" | "STOPPED"; observed_state: string; credential_state: string; work_state: string; revocation_requested_at: string | null; revocation_acknowledged_at: string | null; revoked_at: string | null } };
type Certificate = { id: string; job_id: string; demand_status: string; execution_status: string; device_status: string; quality_status: string; certificate_hash: string; created_at: string };
type Ledger = { balances: Record<string, number>; entries: Array<Record<string, unknown>> };
type Summary = { jobs: { total: number; active: number; verified: number; spend_micros: number } | null; nodes: { total: number; eligible: number; vram_mb: number } | null; certificates: { total: number } | null };
type ApiKeySummary = { id: string; name: string; prefix: string; scopes: string[]; status: "active" | "revoked"; last_used_at: string | null; created_at: string };

export function VericoPlatform({ area }: { area: Area }) {
  const [auth, dispatchAuth] = useReducer(reduceAuthState, initialAuthState);
  const [authResolutionError, setAuthResolutionError] = useState<string | null>(null);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [computers, setComputers] = useState<Computer[]>([]);
  const [certificates, setCertificates] = useState<Certificate[]>([]);
  const [ledger, setLedger] = useState<Ledger | null>(null);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [modal, setModal] = useState<"computer" | "api" | "soon" | null>(null);
  const [soonTitle, setSoonTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [apiKey, setApiKey] = useState<string | null>(null);
  const [apiKeys, setApiKeys] = useState<ApiKeySummary[]>([]);
  const authRequests = useRef(new LatestRequestGuard());
  const dataRequests = useRef(new LatestRequestGuard());
  const accountMutations = useRef(new LatestRequestGuard());
  const authChannel = useRef<BroadcastChannel | null>(null);
  const account = auth.account;

  const clearAccountScopedData = useCallback(() => {
    dataRequests.current.cancel();
    accountMutations.current.cancel();
    setJobs([]); setComputers([]); setCertificates([]); setLedger(null); setSummary(null); setApiKeys([]);
    setApiKey(null); setModal(null);
    setBusy(false);
  }, []);

  const refresh = useCallback(async (current: Account | null) => {
    if (!current) return;
    const request = dataRequests.current.begin();
    try {
      if (current.account_type === "buyer") {
        const [jobData, summaryData, ledgerData, certificateData, keyData] = await Promise.all([
          apiJson<{ jobs: Job[] }>("/api/v1/jobs", { headers: expectedAccountHeader(current), signal: request.signal }),
          apiJson<Summary>("/api/v1/market/summary", { headers: expectedAccountHeader(current), signal: request.signal }),
          apiJson<Ledger>("/api/v1/ledger", { headers: expectedAccountHeader(current), signal: request.signal }),
          apiJson<{ certificates: Certificate[] }>("/api/v1/certificates", { headers: expectedAccountHeader(current), signal: request.signal }),
          apiJson<{ api_keys: ApiKeySummary[] }>("/api/v1/api-keys", { headers: expectedAccountHeader(current), signal: request.signal }),
        ]);
        if (!dataRequests.current.isCurrent(request.generation)) return;
        setJobs(jobData.jobs); setSummary(summaryData); setLedger(ledgerData); setCertificates(certificateData.certificates); setApiKeys(keyData.api_keys);
      } else {
        const [computerData, ledgerData, certificateData] = await Promise.all([
          apiJson<{ nodes: Computer[] }>("/api/v1/nodes", { headers: expectedAccountHeader(current), signal: request.signal }),
          apiJson<Ledger>("/api/v1/ledger", { headers: expectedAccountHeader(current), signal: request.signal }),
          apiJson<{ certificates: Certificate[] }>("/api/v1/certificates", { headers: expectedAccountHeader(current), signal: request.signal }),
        ]);
        if (!dataRequests.current.isCurrent(request.generation)) return;
        setComputers(computerData.nodes.filter((computer) => computer.vista_managed !== false && computer.vista_managed !== 0)); setLedger(ledgerData); setCertificates(certificateData.certificates);
      }
    } catch (error) {
      if (!isAbortError(error) && dataRequests.current.isCurrent(request.generation)) throw error;
    }
  }, []);

  const resolveSession = useCallback(async () => {
    const request = authRequests.current.begin();
    clearAccountScopedData();
    dispatchAuth({ type: "RESOLUTION_STARTED" });
    setAuthResolutionError(null);
    try {
      const { account: next } = await apiJson<{ account: Account | null }>("/api/v1/auth/me", { signal: request.signal });
      if (!authRequests.current.isCurrent(request.generation)) return;
      dispatchAuth({ type: "RESOLVED", account: next });
      if (next && (area === "signin" || area === "signup")) {
        const explicitSwitch = area === "signin" && new URLSearchParams(window.location.search).get("switch") === "1";
        if (explicitSwitch) dispatchAuth({ type: "BEGIN_ACCOUNT_SWITCH" });
        else window.location.replace("/account");
        return;
      }
      if (next) {
        void refresh(next).catch((error) => {
          if (!isAbortError(error)) setNotice(`Your session is active, but account data could not be loaded: ${errorMessage(error)}`);
        });
      }
    } catch (error) {
      if (isAbortError(error) || !authRequests.current.isCurrent(request.generation)) return;
      // Fail closed. A network/server failure is not evidence that no cookie exists.
      setAuthResolutionError(errorMessage(error));
    }
  }, [area, clearAccountScopedData, refresh]);

  useEffect(() => {
    const authGuard = authRequests.current;
    const dataGuard = dataRequests.current;
    const mutationGuard = accountMutations.current;
    const kickoff = window.setTimeout(() => { void resolveSession(); }, 0);
    return () => { window.clearTimeout(kickoff); authGuard.cancel(); dataGuard.cancel(); mutationGuard.cancel(); };
  }, [resolveSession]);

  useEffect(() => {
    const revalidate = () => { void resolveSession(); };
    const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(AUTH_SYNC_CHANNEL);
    authChannel.current = channel;
    if (channel) channel.onmessage = (event: MessageEvent<unknown>) => { if (isAuthSyncMessage(event.data)) revalidate(); };
    const onStorage = (event: StorageEvent) => { if (event.key === AUTH_SYNC_STORAGE_KEY && event.newValue) revalidate(); };
    const onPageShow = (event: PageTransitionEvent) => { if (event.persisted) revalidate(); };
    window.addEventListener("storage", onStorage);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("pageshow", onPageShow);
      channel?.close();
      if (authChannel.current === channel) authChannel.current = null;
    };
  }, [resolveSession]);

  const publishSessionChange = useCallback(() => {
    const nonce = typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
    const event = { type: "SESSION_CHANGED" as const, nonce };
    authChannel.current?.postMessage(event);
    try { window.localStorage.setItem(AUTH_SYNC_STORAGE_KEY, JSON.stringify(event)); } catch { /* storage can be disabled */ }
  }, []);

  const showSoon = (title: string) => { setSoonTitle(title); setModal("soon"); };
  const protectedArea = ["buyer", "provider", "proof", "account", "risk", "capital"].includes(area);
  let content: ReactNode;
  if (auth.phase === "UNKNOWN") content = <PageLoader error={authResolutionError} onRetry={() => void resolveSession()} />;
  else if (auth.phase === "SIGNING_OUT") content = <PageLoader label="Signing out securely…" />;
  else if (area === "home") content = <Landing account={account} />;
  else if (area === "signin" && (auth.phase === "ANONYMOUS" || auth.phase === "SWITCHING_ACCOUNT")) content = <AuthView mode="signin" switching={auth.phase === "SWITCHING_ACCOUNT"} busy={busy} onSubmit={authenticate} showSoon={showSoon} />;
  else if (area === "signup" && auth.phase === "ANONYMOUS") content = <AuthView mode="signup" switching={false} busy={busy} onSubmit={authenticate} showSoon={showSoon} />;
  else if ((area === "signin" || area === "signup") && auth.phase === "AUTHENTICATED") content = <PageLoader label="Opening your account…" />;
  else if (protectedArea && !account) content = <SignedOutGate />;
  else if (area === "account" && account) content = <AccountView account={account} jobs={jobs} computers={computers} ledger={ledger} summary={summary} onOpen={setModal} onSoon={showSoon} onProfile={updateProfile} onSignOut={signOut} onSwitch={() => window.location.assign("/signin?switch=1")} />;
  else if (area === "buyer" && account?.account_type === "buyer") content = <BuyerView jobs={jobs} ledger={ledger} summary={summary} apiKeys={apiKeys} onOpen={setModal} onRevoke={(id) => void revokeApiKey(id)} />;
  else if (area === "provider" && account?.account_type === "provider") content = <ProviderView computers={computers} ledger={ledger} onOpen={setModal} />;
  else if (area === "proof" && account) content = <ProofView certificates={certificates} />;
  else if (area === "risk" || area === "capital") content = <RestrictedFuture area={area} onSoon={showSoon} />;
  else if (account) content = <RoleMismatch account={account} />;
  else content = <Landing account={null} />;

  async function authenticate(event: FormEvent<HTMLFormElement>, mode: "signin" | "signup") {
    event.preventDefault();
    if (!maySubmitCredentials(auth, mode) || busy) return;
    const switching = mode === "signin" && auth.phase === "SWITCHING_ACCOUNT";
    const request = authRequests.current.begin();
    setBusy(true); setNotice(null);
    try {
      const form = new FormData(event.currentTarget);
      const payload = mode === "signup" ? {
        email: form.get("email"), password: form.get("password"), display_name: form.get("display_name"),
        account_type: form.get("account_type"), accept_terms: form.get("accept_terms") === "on",
      } : { email: form.get("email"), password: form.get("password"), ...(switching ? { switch_account: true } : {}) };
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (switching) headers["X-Verico-Auth-Intent"] = "switch-account";
      const result = await apiJson<{ account: Account }>(`/api/v1/auth/${mode}`, {
        method: "POST", headers, body: JSON.stringify(payload), signal: request.signal,
      });
      if (!authRequests.current.isCurrent(request.generation)) return;
      clearAccountScopedData();
      dispatchAuth({ type: "SESSION_ESTABLISHED", account: result.account });
      publishSessionChange();
      window.location.replace("/account");
    } catch (error) {
      if (!isAbortError(error) && authRequests.current.isCurrent(request.generation)) setNotice(errorMessage(error));
    } finally {
      if (authRequests.current.isCurrent(request.generation)) setBusy(false);
    }
  }

  async function signOut() {
    if ((auth.phase !== "AUTHENTICATED" && auth.phase !== "SWITCHING_ACCOUNT") || busy) return;
    const previous = auth.account;
    const request = authRequests.current.begin();
    dispatchAuth({ type: "BEGIN_SIGN_OUT" });
    clearAccountScopedData();
    setBusy(true); setNotice(null);
    try {
      await apiJson("/api/v1/auth/signout", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", signal: request.signal });
      if (!authRequests.current.isCurrent(request.generation)) return;
      dispatchAuth({ type: "SIGNED_OUT" });
      publishSessionChange();
      window.location.replace("/");
    } catch (error) {
      if (!isAbortError(error) && authRequests.current.isCurrent(request.generation)) {
        dispatchAuth({ type: "SIGN_OUT_FAILED" });
        setNotice(errorMessage(error));
        void refresh(previous).catch((refreshError) => setNotice(errorMessage(refreshError)));
      }
    } finally {
      if (authRequests.current.isCurrent(request.generation)) setBusy(false);
    }
  }

  async function updateProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (auth.phase !== "AUTHENTICATED" || busy) return;
    const request = accountMutations.current.begin();
    setBusy(true);
    try {
      const form = new FormData(event.currentTarget);
      const result = await apiJson<{ account: Account }>("/api/v1/auth/profile", { method: "POST", headers: { "Content-Type": "application/json", ...expectedAccountHeader(auth.account) }, body: JSON.stringify({ display_name: form.get("display_name") }), signal: request.signal });
      if (!accountMutations.current.isCurrent(request.generation)) return;
      dispatchAuth({ type: "SESSION_ESTABLISHED", account: result.account }); setNotice("Your profile has been updated.");
    } catch (error) { if (!isAbortError(error) && accountMutations.current.isCurrent(request.generation)) setNotice(errorMessage(error)); }
    finally { if (accountMutations.current.isCurrent(request.generation)) setBusy(false); }
  }

  async function createApiKey() {
    if (auth.phase !== "AUTHENTICATED" || busy) return;
    const request = accountMutations.current.begin();
    setBusy(true);
    try { const result = await apiJson<{ api_key: { token: string } }>("/api/v1/api-keys", { method: "POST", headers: { "Content-Type": "application/json", ...expectedAccountHeader(auth.account) }, body: JSON.stringify({ name: "verico-sdk-key", scopes: ["jobs:read", "jobs:write", "ledger:read", "certificates:read"] }), signal: request.signal }); if (!accountMutations.current.isCurrent(request.generation)) return; setApiKey(result.api_key.token); await refresh(account); }
    catch (error) { if (!isAbortError(error) && accountMutations.current.isCurrent(request.generation)) setNotice(errorMessage(error)); }
    finally { if (accountMutations.current.isCurrent(request.generation)) setBusy(false); }
  }

  async function revokeApiKey(id: string) {
    if (!window.confirm("Revoke this API key? Programs using it will immediately lose access.")) return;
    if (auth.phase !== "AUTHENTICATED" || busy) return;
    const request = accountMutations.current.begin();
    setBusy(true);
    try { await apiJson(`/api/v1/api-keys/${encodeURIComponent(id)}/revoke`, { method: "POST", headers: { "Content-Type": "application/json", ...expectedAccountHeader(auth.account) }, body: "{}", signal: request.signal }); if (!accountMutations.current.isCurrent(request.generation)) return; await refresh(account); }
    catch (error) { if (!isAbortError(error) && accountMutations.current.isCurrent(request.generation)) setNotice(errorMessage(error)); }
    finally { if (accountMutations.current.isCurrent(request.generation)) setBusy(false); }
  }

  return <main className="site-shell">
    <Header account={account} area={area} busy={busy || auth.phase === "UNKNOWN" || auth.phase === "SIGNING_OUT"} authPending={auth.phase === "UNKNOWN"} onSignOut={signOut} />
    {notice && <button className="toast" type="button" onClick={() => setNotice(null)}><span>{notice}</span><b>×</b></button>}
    {content}
    <Footer />
    {modal === "computer" && <Modal title="Share your computer" subtitle="Seven clear steps from compatibility check to ready state." onClose={() => setModal(null)}><VistaProviderOnboarding /></Modal>}
    {modal === "api" && <Modal title="Developer access" subtitle="Connect your own tools to Verico." onClose={() => { setModal(null); setApiKey(null); }}><ApiSetup busy={busy} apiKey={apiKey} onCreate={createApiKey} /></Modal>}
    {modal === "soon" && <Modal title={soonTitle} subtitle="This feature is planned, but is not enabled in this MVP yet." onClose={() => setModal(null)}><div className="soon-card"><Icon name="spark" /><p>We have saved this as part of the Verico roadmap. No payment, finance, or account-security change has been made.</p><button className="primary-button" onClick={() => setModal(null)}>Got it</button></div></Modal>}
  </main>;
}

function Header({ account, area, busy, authPending, onSignOut }: { account: Account | null; area: Area; busy: boolean; authPending: boolean; onSignOut: () => void }) {
  const home = account ? "/account" : "/";
  return <header className="topbar"><a className="brand" href={home}><Logo /><span>verico</span></a><nav className="public-nav" aria-label="Main navigation">
    {!account && <><a href="/#how">How it works</a><a href="/#market">Marketplace</a><a href="/#trust">Trust</a></>}
    {account?.account_type === "buyer" && <><a className={area === "account" ? "active" : ""} href="/account">Overview</a><a className={area === "buyer" ? "active" : ""} href="/developer#jobs">Jobs</a><a href="/developer#artifacts">Artifacts</a><a href="/developer#usage">Usage</a><a href="/developer#api-keys">API keys</a></>}
    {account?.account_type === "provider" && <><a className={area === "account" ? "active" : ""} href="/account">Overview</a><a className={area === "provider" ? "active" : ""} href="/provider">My computers</a><a className={area === "proof" ? "active" : ""} href="/proof">Verified work</a></>}
  </nav><div className="header-actions">{account ? <><a className="account-chip" href="/account"><span>{initials(account.display_name)}</span><div><b>{account.display_name}</b><small>{account.account_type === "buyer" ? "Compute customer" : "Compute host"}</small></div></a><button className="header-signout" type="button" onClick={onSignOut} disabled={busy}>{busy ? "Please wait…" : "Sign out"}</button></> : authPending ? <span className="auth-status" role="status">Checking session…</span> : <><a className="text-button" href="/signin">Sign in</a><a className="small-button" href="/signup">Get started</a></>}</div></header>;
}

function Landing({ account }: { account: Account | null }) {
  return <div className="landing"><section className="hero"><div className="hero-copy reveal"><div className="pill"><span /> The open market for AI computing power</div><h1>Put computing power<br />to <em>good work.</em></h1><p>Verico connects organizations that need AI computing power with people and businesses that have it to share. Every result is checked before payment.</p><div className="hero-buttons"><a className="primary-button" href={account ? "/account" : "/signup"}>{account ? "Open my dashboard" : "Join Verico"}<Icon name="arrow" /></a><a className="secondary-button" href="#how">See how it works</a></div><div className="hero-proof"><div className="avatar-stack"><span>AI</span><span>GPU</span><span>✓</span></div><p><b>Useful work. Clear pricing.</b><br />Built around verified results—not reported hours.</p></div></div><MarketOrb /></section>
    <section className="trust-bar"><span>One shared market</span><b>Individuals</b><i /><b>AI teams</b><i /><b>GPU farms</b><i /><b>Data centers</b></section>
    <section className="how-section" id="how"><div className="section-heading"><span>How Verico works</span><h2>Two sides. One trusted exchange.</h2><p>Choose the experience made for you. We keep the complexity in the background.</p></div><div className="role-cards"><a className="role-card buyer-card" href="/signup?role=buyer"><div className="role-icon"><Icon name="bolt" /></div><span>FOR AI TEAMS & BUILDERS</span><h3>I need computing power</h3><p>Send AI work to a flexible pool of available hardware. See the price upfront and pay only after the result is checked.</p><ul><li>Simple work requests</li><li>Automatic hardware matching</li><li>Verified results and clear records</li></ul><b>Start requesting <Icon name="arrow" /></b></a><a className="role-card provider-card" href="/signup?role=provider"><div className="role-icon"><Icon name="computer" /></div><span>FOR HARDWARE OWNERS</span><h3>I want to earn with my computer</h3><p>Share spare computing capacity on your schedule. Verico finds suitable work and keeps you in control.</p><ul><li>Guided computer setup</li><li>Work and earnings overview</li><li>Pause whenever you want</li></ul><b>Become a host <Icon name="arrow" /></b></a></div></section>
    <section className="market-section" id="market"><div><span className="overline">THE VERICO MARKET</span><h2>Compute becomes comparable.</h2><p>Different graphics cards perform differently. Verico measures useful, accepted output so buyers can compare capacity and hosts can compete fairly.</p><div className="market-points"><p><Icon name="pulse" /><span><b>Live matching</b>Price responds to capability, availability, demand, reliability, and energy cost.</span></p><p><Icon name="shield" /><span><b>Proof before settlement</b>Work is committed, checked, and recorded before sandbox funds move.</span></p><p><Icon name="layers" /><span><b>One common unit</b>Verified compute can eventually support credits redeemable for future work.</span></p></div></div><div className="price-board"><div className="board-head"><span>Market activity</span><small><i /> Prototype network</small></div><div className="price-line"><span>Batch AI work</span><b>Matched automatically</b></div><div className="chart-bars">{[42,58,49,72,67,85,76,92,80,96,88,100].map((h, i) => <i key={i} style={{ height: `${h}%` }} />)}</div><div className="board-foot"><span>Supply</span><span>Demand</span><span>Verified output</span></div></div></section>
    <section className="trust-section" id="trust"><span className="overline">WHY VERICO</span><h2>Trust the result,<br />not a timer.</h2><div className="trust-grid"><article><b>01</b><Icon name="check" /><h3>Real demand</h3><p>Every request has a defined buyer, budget, deadline, and success condition.</p></article><article><b>02</b><Icon name="scan" /><h3>Checked work</h3><p>The computer commits its result before Verico chooses what evidence to inspect.</p></article><article><b>03</b><Icon name="wallet" /><h3>Conditional settlement</h3><p>Sandbox credit is reserved upfront and settles only after acceptance.</p></article></div></section>
    <section className="cta-band"><div><span>Built for both sides of the market</span><h2>Ready to put compute to work?</h2></div><a className="light-button" href="/signup">Create your account <Icon name="arrow" /></a></section></div>;
}

function AuthView({ mode, switching, busy, onSubmit, showSoon }: { mode: "signin" | "signup"; switching: boolean; busy: boolean; onSubmit: (event: FormEvent<HTMLFormElement>, mode: "signin" | "signup") => void; showSoon: (title: string) => void }) {
  const [role, setRole] = useState<"buyer" | "provider">(() => typeof window !== "undefined" && new URLSearchParams(window.location.search).get("role") === "provider" ? "provider" : "buyer");
  const signup = mode === "signup";
  return <section className="auth-page"><div className="auth-story"><a className="brand light" href="/"><Logo /><span>verico</span></a><div><span className="overline">A BETTER COMPUTE MARKET</span><h1>{switching ? "Switch accounts safely." : signup ? "Choose your side of the market." : "Welcome back."}</h1><p>{switching ? "Your current session stays active until the other account is verified." : signup ? "One account, designed around what you came to do." : "Your work, computers, and verified results are waiting."}</p></div><blockquote>“Useful work should be easy to buy, easy to provide, and easy to trust.”</blockquote></div><div className="auth-panel"><form onSubmit={(event) => onSubmit(event, mode)}><div className="auth-title"><span>{switching ? "SWITCH ACCOUNT" : signup ? "CREATE YOUR ACCOUNT" : "SIGN IN"}</span><h2>{switching ? "Use another account" : signup ? "Start with Verico" : "Continue to Verico"}</h2><p>{switching ? "Enter the other account’s credentials. Nothing changes if verification fails." : signup ? "No payment method required for the sandbox MVP." : "Use the email and password you registered with."}</p></div>{signup && <><div className="role-choice"><button className={role === "buyer" ? "selected" : ""} type="button" onClick={() => setRole("buyer")}><Icon name="bolt" /><span><b>I need compute</b><small>Run AI workloads</small></span></button><button className={role === "provider" ? "selected" : ""} type="button" onClick={() => setRole("provider")}><Icon name="computer" /><span><b>I want to earn</b><small>Share a computer</small></span></button></div><input type="hidden" name="account_type" value={role} /><Field label="Your name"><input name="display_name" autoComplete="name" required minLength={2} placeholder="Alex Morgan" /></Field></>}<Field label="Email address"><input name="email" type="email" autoComplete="email" required placeholder="you@company.com" /></Field><Field label="Password" hint={signup ? "12+ characters, including a letter and number" : undefined}><input name="password" type="password" autoComplete={signup ? "new-password" : "current-password"} required minLength={signup ? 12 : 1} placeholder="••••••••••••" /></Field>{signup ? <label className="terms"><input type="checkbox" name="accept_terms" required /><span>I agree to the Terms and Privacy Policy. This MVP uses sandbox credit and does not move real money.</span></label> : <button className="forgot" type="button" onClick={() => showSoon("Password recovery")}>Forgot password?</button>}<button className="primary-button auth-submit" disabled={busy}>{busy ? "Please wait…" : switching ? "Switch account" : signup ? "Create account" : "Sign in"}<Icon name="arrow" /></button><p className="auth-switch">{switching ? <a href="/account">Cancel and keep this account</a> : <>{signup ? "Already have an account?" : "New to Verico?"} <a href={signup ? "/signin" : "/signup"}>{signup ? "Sign in" : "Create an account"}</a></>}</p></form></div></section>;
}

function AccountView({ account, jobs, computers, ledger, summary, onOpen, onSoon, onProfile, onSignOut, onSwitch }: { account: Account; jobs: Job[]; computers: Computer[]; ledger: Ledger | null; summary: Summary | null; onOpen: (value: "computer" | "api") => void; onSoon: (value: string) => void; onProfile: (event: FormEvent<HTMLFormElement>) => void; onSignOut: () => void; onSwitch: () => void }) {
  const buyer = account.account_type === "buyer";
  return <DashboardShell account={account} title={`Good ${dayPart()}, ${firstName(account.display_name)}.`} subtitle={buyer ? "Monitor the workloads submitted by your applications through the Verico SDK." : "Here is how your connected computers are doing."} action={<button className="primary-button" onClick={() => onOpen(buyer ? "api" : "computer")}>{buyer ? "Set up the SDK" : "Add a computer"}<Icon name={buyer ? "key" : "plus"} /></button>}>
    <div className="metric-grid"><Metric icon="pulse" label={buyer ? "Work in progress" : "Computers online"} value={buyer ? String(summary?.jobs?.active ?? 0) : String(computers.filter((item) => item.status === "active" || item.status === "probation").length)} note={buyer ? "Matched and processing" : `${computers.length} connected in total`} tone="mint" /><Metric icon="check" label={buyer ? "Verified results" : "Completed work"} value={buyer ? String(summary?.jobs?.verified ?? 0) : String(computers.reduce((sum, item) => sum + item.accepted_tasks, 0))} note={buyer ? "Ready with proof" : "Accepted by Verico"} tone="lavender" /><Metric icon="wallet" label={buyer ? "Available credit" : "Sandbox earnings"} value={formatMoney(ledger?.balances?.[buyer ? "customer_available" : "provider_payable"] ?? 0)} note="Sandbox balance" tone="peach" /><Metric icon="shield" label={buyer ? "Success rate" : "Trust score"} value={buyer ? completionRate(jobs) : hostTrust(computers)} note={buyer ? "Across finished work" : "Based on verified work"} tone="blue" /></div>
    <div className="dashboard-grid"><Panel title={buyer ? "Recent workloads" : "Your computers"} eyebrow={buyer ? "SDK ACTIVITY" : "HOST NETWORK"} action={<a href={buyer ? "/developer" : "/provider"}>View all</a>}>{buyer ? <JobList jobs={jobs.slice(0, 5)} /> : <ComputerList computers={computers.slice(0, 4)} />}</Panel><Panel title="Getting started" eyebrow="NEXT STEPS"><ProgressCard buyer={buyer} hasActivity={buyer ? jobs.length > 0 : computers.length > 0} onPrimary={() => onOpen(buyer ? "api" : "computer")} onSecondary={() => buyer ? onOpen("api") : onSoon("Automatic earnings payouts")} /></Panel></div>
    <section className="account-settings"><div className="section-heading compact"><span>My account</span><h2>Profile & preferences</h2></div><div className="settings-grid"><form className="settings-card" onSubmit={onProfile}><div className="settings-icon"><Icon name="user" /></div><h3>Personal details</h3><Field label="Display name"><input name="display_name" defaultValue={account.display_name} minLength={2} required /></Field><Field label="Email address"><input value={account.email} disabled /></Field><button className="secondary-button">Save changes</button></form><div className="settings-card"><div className="settings-icon"><Icon name="lock" /></div><h3>Security</h3><SettingRow label="Password" value="Last set when account was created" action="Change" onClick={() => onSoon("Change password")} /><SettingRow label="Two-step verification" value="Recommended for every account" action="Set up" onClick={() => onSoon("Two-step verification")} /><SettingRow label="Current account" value={account.email} action="Switch" onClick={onSwitch} /><button className="danger-link" onClick={onSignOut}>Sign out of Verico</button></div><div className="settings-card"><div className="settings-icon"><Icon name="sliders" /></div><h3>{buyer ? "Billing & usage" : "Earnings & availability"}</h3><SettingRow label={buyer ? "Payment method" : "Payout method"} value="Not connected in sandbox" action="Connect" onClick={() => onSoon(buyer ? "Payment methods" : "Payout methods")} /><SettingRow label="Notifications" value="Important account updates" action="Manage" onClick={() => onSoon("Notification preferences")} /><div className="account-type"><span>ACCOUNT TYPE</span><b>{buyer ? "Compute customer" : "Compute host"}</b></div></div></div></section>
  </DashboardShell>;
}

function BuyerView({ jobs, ledger, summary, apiKeys, onOpen, onRevoke }: { jobs: Job[]; ledger: Ledger | null; summary: Summary | null; apiKeys: ApiKeySummary[]; onOpen: (value: "api") => void; onRevoke: (id: string) => void }) {
  return <DashboardShell title="Developer control plane" subtitle="Declare computation with the Python SDK; monitor VISTA planning, execution, cost, artifacts, and verified outputs here." action={<button className="primary-button" onClick={() => onOpen("api")}>Create SDK key <Icon name="key" /></button>}>
    <div id="usage" className="metric-grid three"><Metric icon="pulse" label="Active jobs" value={String(summary?.jobs?.active ?? 0)} note="VISTA planned" tone="mint" /><Metric icon="check" label="Completed" value={String(summary?.jobs?.verified ?? 0)} note="With verified records" tone="lavender" /><Metric icon="wallet" label="Available credit" value={formatMoney(ledger?.balances?.customer_available ?? 0)} note="Sandbox billing" tone="peach" /></div>
    <div id="jobs"><Panel title="Workloads" eyebrow="SUBMITTED BY SDK"><JobList jobs={jobs} /></Panel></div>
    <div className="dashboard-grid"><div id="artifacts"><Panel title="Artifacts" eyebrow="CONTENT ADDRESSED"><Empty icon="layers" title="No standalone artifacts shown here yet" body="Code, datasets, models, and output references registered through the SDK will appear here without fabricated sample data." /></Panel></div><Panel title="Python SDK quickstart" eyebrow="PRIMARY DEVELOPER INTERFACE"><div className="api-setup"><div className="code-preview"><span>Terminal</span><code>pip install verico-sdk<br />$env:VERICO_API_KEY=&quot;vc_live_...&quot;</code></div><div className="code-preview"><span>Python</span><code>import verico<br />from verico import Dataset, Resources, VericoClient<br /><br />@verico.task(<br />&nbsp;&nbsp;resources=Resources(gpu=False),<br />&nbsp;&nbsp;output_schema=&#123;&quot;id&quot;: &quot;string&quot;, &quot;result&quot;: &quot;string&quot;&#125;,<br />)<br />def process(row): ...<br /><br />client = VericoClient()<br />job = client.map(process, Dataset(rows=rows))</code></div></div></Panel></div>
    <div id="api-keys"><Panel title="API keys" eyebrow="SCOPED ACCESS" action={<button className="panel-button" onClick={() => onOpen("api")}>Create key</button>}><div className="work-list">{apiKeys.length ? apiKeys.map((key) => <article key={key.id}><div className={`work-icon ${key.status}`}><Icon name="key" /></div><div className="work-main"><b>{key.name}</b><span>{key.prefix}… · {key.scopes.join(", ")} · {key.last_used_at ? `Last used ${formatDate(key.last_used_at)}` : "Never used"}</span></div><Status value={key.status} />{key.status === "active" && <button className="danger-link" onClick={() => onRevoke(key.id)}>Revoke</button>}</article>) : <Empty icon="key" title="No API keys" body="Create a scoped key for the Verico Python SDK. Its secret is shown only once." />}</div></Panel></div>
    <div className="explainer-banner"><Icon name="shield" /><div><b>Developers declare logical work; VISTA controls physical execution.</b><p>Partitioning, node selection, retries, pricing, and verification stay server-side.</p></div><a href="/proof">Verification records</a></div>
  </DashboardShell>;
}

function ProviderView({ computers, ledger, onOpen }: { computers: Computer[]; ledger: Ledger | null; onOpen: (value: "computer") => void }) {
  const completed = computers.reduce((sum, item) => sum + item.accepted_tasks, 0);
  return <DashboardShell title="Your computers" subtitle="Share spare capacity, stay in control, and see the work Verico accepts." action={<button className="primary-button" onClick={() => onOpen("computer")}>Add a computer <Icon name="plus" /></button>}><div className="metric-grid three"><Metric icon="computer" label="Ready to work" value={String(computers.filter((item) => item.status === "active" || item.status === "probation").length)} note={`${computers.length} connected`} tone="mint" /><Metric icon="check" label="Jobs completed" value={String(completed)} note="Accepted work" tone="lavender" /><Metric icon="wallet" label="Sandbox earnings" value={formatMoney(ledger?.balances?.provider_payable ?? 0)} note="Real payouts are not live" tone="peach" /></div><Panel title="Connected computers" eyebrow="YOUR HOSTS" action={<span className="status-key"><i /> Secure check-ins</span>}><ComputerList computers={computers} /></Panel><section className="host-comfort"><div><Icon name="hand" /><h3>You stay in control</h3><p>Pause the Verico helper at any time. Buyers cannot remotely control your computer.</p></div><div><Icon name="shield" /><h3>Only approved work</h3><p>The helper accepts only reviewed workloads that match a local allowlist.</p></div><div><Icon name="leaf" /><h3>Built around your costs</h3><p>Availability and estimated energy cost can inform which work is worthwhile.</p></div></section></DashboardShell>;
}

function ProofView({ certificates }: { certificates: Certificate[] }) {
  return <DashboardShell title="Verified work" subtitle="Plain-language records showing what Verico checked before accepting a result."><section className="proof-intro"><div><span className="overline">PROOF OF MEANINGFUL COMPUTE</span><h2>A receipt for useful work.</h2><p>Verico checks more than whether a computer was online. It records who requested the work, how execution was checked, whether the device was independently identified, and whether the result met its success condition.</p></div><div className="proof-wheel"><span><b>1</b>Requested</span><span><b>2</b>Completed</span><span><b>3</b>Checked</span><span><b>4</b>Accepted</span><i><Logo /></i></div></section><Panel title="Your verification records" eyebrow="RECENT RESULTS">{certificates.length ? <div className="certificate-list">{certificates.map((item) => <article key={item.id}><div className="certificate-check"><Icon name="check" /></div><div><span>VERIFIED RESULT</span><b>{shortId(item.job_id)}</b><small>{formatDate(item.created_at)}</small></div><div className="assurance-tags"><span>Demand: {friendlyProof(item.demand_status)}</span><span>Work: {friendlyProof(item.execution_status)}</span><span>Result: {friendlyProof(item.quality_status)}</span></div><code>{item.certificate_hash.slice(0, 18)}…</code></article>)}</div> : <Empty icon="shield" title="No verified work yet" body="Your completed jobs and accepted host work will appear here with a clear verification record." />}</Panel><div className="proof-caveat"><Icon name="info" /><p><b>What this MVP claims:</b> the result passed Verico’s configured execution and delivery checks. Commodity hardware remains unattributed unless a reviewed hardware-attestation service is enabled.</p></div></DashboardShell>;
}

function DashboardShell({ account, title, subtitle, action, children }: { account?: Account; title: string; subtitle: string; action?: ReactNode; children: ReactNode }) {
  return <div className="dashboard-page"><div className="dashboard-heading"><div>{account && <span className="welcome-tag">{account.account_type === "buyer" ? "COMPUTE CUSTOMER" : "COMPUTE HOST"}</span>}<h1>{title}</h1><p>{subtitle}</p></div>{action}</div>{children}</div>;
}

function JobList({ jobs }: { jobs: Job[] }) { return jobs.length ? <div className="work-list">{jobs.map((job) => <article key={job.id}><div className={`work-icon ${job.status}`}><Icon name={job.status === "verified" ? "check" : "pulse"} /></div><a className="work-main" href={job.workload_kind === "vista.hf.text-generation.v1" ? `/developer/jobs/${job.id}` : "/developer"}><b>{job.prompt_count} {job.prompt_count === 1 ? "input" : "inputs"} · SDK workload</b><span>{shortId(job.id)} · {formatDate(job.created_at)}{job.workload_kind === "vista.hf.text-generation.v1" ? " · Open details →" : ""}</span></a><Status value={job.status} /><div className="work-cost"><b>{formatMoney(job.actual_cost_micros ?? job.estimated_cost_micros)}</b><span>{job.actual_cost_micros ? "settled" : "reserved"}</span></div></article>)}</div> : <Empty icon="bolt" title="No workloads yet" body="Submit a workload with the Verico SDK and VISTA will plan it across eligible computers." />; }
function ComputerList({ computers }: { computers: Computer[] }) { return computers.length ? <div className="computer-list">{computers.map((computer) => { const removing = computer.lifecycle?.desired_state === "STOPPED"; const status = removing ? "removing" : computer.status === "probation" ? "setting up" : computer.status; return <a href={`/provider/computers/${encodeURIComponent(computer.id)}`} key={computer.id}><article><div className="computer-visual"><Icon name="computer" /><i className={status.replace(/\s/g, "-")} /></div><div><b>{computer.name}</b><span>{removing ? "Waiting for terminal unlink acknowledgement" : `${computer.gpu_model} · ${Math.round(computer.vram_mb / 1024)} GB memory`}</span></div><div><small>STATUS</small><Status value={status} /></div><div><small>TRUST</small><b>{(computer.reputation_milli / 10).toFixed(1)}%</b></div><div><small>COMPLETED</small><b>{computer.accepted_tasks}</b></div></article></a>; })}</div> : <Empty icon="computer" title="No computers connected" body="Add your first eligible computer with the guided setup." />; }

function ProgressCard({ buyer, hasActivity, onPrimary, onSecondary }: { buyer: boolean; hasActivity: boolean; onPrimary: () => void; onSecondary: () => void }) { return <div className="progress-card"><div className="progress-ring" style={{ "--progress": hasActivity ? "82%" : "34%" } as React.CSSProperties}><b>{hasActivity ? "2/3" : "1/3"}</b><span>complete</span></div><div className="checklist"><p className="done"><Icon name="check" /> Create your account</p><p className={hasActivity ? "done" : ""}><Icon name={hasActivity ? "check" : "circle"} /> {buyer ? "Submit your first SDK workload" : "Connect your first computer"}</p><p><Icon name="circle" /> {buyer ? "Create developer credentials" : "Choose a payout method"}</p></div><button className="secondary-button" onClick={hasActivity ? onSecondary : onPrimary}>{hasActivity ? (buyer ? "Manage SDK access" : "Set payout preferences") : (buyer ? "Create SDK key" : "Connect computer")}</button></div>; }

function ApiSetup({ busy, apiKey, onCreate }: { busy: boolean; apiKey: string | null; onCreate: () => void }) { return <div className="api-setup"><div className="code-preview"><span>Python SDK</span><code>from verico import VericoClient<br />client = VericoClient()<br />job = client.run(workload)</code></div>{apiKey ? <div className="secret-box"><small>YOUR KEY · SHOWN ONCE</small><code>{apiKey}</code><p>Set it as VERICO_API_KEY in a secret manager. Verico stores only its secure hash.</p></div> : <button className="primary-button modal-submit" disabled={busy} onClick={onCreate}>{busy ? "Creating…" : "Create scoped SDK key"}<Icon name="key" /></button>}</div>; }

function RestrictedFuture({ area, onSoon }: { area: "risk" | "capital"; onSoon: (title: string) => void }) { return <DashboardShell title={area === "risk" ? "Network operations" : "Compute finance"} subtitle="This area is separated from everyday customer and host accounts."><div className="restricted-card"><Icon name={area === "risk" ? "lock" : "layers"} /><span>{area === "risk" ? "INTERNAL OPERATIONS" : "RESEARCH STAGE"}</span><h2>{area === "risk" ? "Operator access is not part of a standard account." : "The future market layer is intentionally disabled."}</h2><p>{area === "risk" ? "Risk review, quarantines, and disputes require a separately provisioned internal role." : "Compute credits, forward contracts, infrastructure financing, payments, and trading require substantial engineering, market, and regulatory work before release."}</p><button className="secondary-button" onClick={() => onSoon(area === "risk" ? "Operator access requests" : "Compute finance waitlist")}>Learn about future access</button></div></DashboardShell>; }
function RoleMismatch({ account }: { account: Account }) { const destination = account.account_type === "buyer" ? "/developer" : "/provider"; return <div className="center-page"><div className="role-mismatch"><Icon name="compass" /><span>YOUR ACCOUNT HAS A DIFFERENT HOME</span><h1>{account.account_type === "buyer" ? "This area is for compute hosts." : "This area is for compute customers."}</h1><p>Verico keeps each experience focused and approachable. Your account data and actions live in your dedicated workspace.</p><a className="primary-button" href={destination}>Go to my workspace <Icon name="arrow" /></a></div></div>; }
function SignedOutGate() { return <div className="center-page"><div className="role-mismatch"><Icon name="lock" /><span>ACCOUNT REQUIRED</span><h1>Sign in to open your Verico workspace.</h1><p>Your dashboard, work, connected computers, and verification records are private to your account.</p><div className="hero-buttons"><a className="primary-button" href="/signin">Sign in</a><a className="secondary-button" href="/signup">Create account</a></div></div></div>; }
function PageLoader({ label = "Opening your Verico workspace…", error, onRetry }: { label?: string; error?: string | null; onRetry?: () => void }) { return <div className="page-loader" role="status" aria-live="polite"><Logo /><span>{error ? "We could not verify the browser session." : label}</span>{error && <><small>{error}</small><button className="secondary-button" type="button" onClick={onRetry}>Try again</button></>}</div>; }

function Panel({ title, eyebrow, action, children }: { title: string; eyebrow: string; action?: ReactNode; children: ReactNode }) { return <section className="panel"><header><div><span>{eyebrow}</span><h2>{title}</h2></div>{action}</header>{children}</section>; }
function Metric({ icon, label, value, note, tone }: { icon: IconName; label: string; value: string; note: string; tone: string }) { return <article className={`metric-card ${tone}`}><div className="metric-icon"><Icon name={icon} /></div><span>{label}</span><strong>{value}</strong><small>{note}</small></article>; }
function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) { return <label className="field"><span>{label}{hint && <small>{hint}</small>}</span>{children}</label>; }
function SettingRow({ label, value, action, onClick }: { label: string; value: string; action: string; onClick: () => void }) { return <div className="setting-row"><div><b>{label}</b><span>{value}</span></div><button type="button" onClick={onClick}>{action}</button></div>; }
function Status({ value }: { value: string }) { return <span className={`status status-${value.replace(/\s/g, "-")}`}><i />{friendlyStatus(value)}</span>; }
function Empty({ icon, title, body }: { icon: IconName; title: string; body: string }) { return <div className="empty-state"><Icon name={icon} /><b>{title}</b><p>{body}</p></div>; }
function Modal({ title, subtitle, onClose, children }: { title: string; subtitle: string; onClose: () => void; children: ReactNode }) { return <div className="modal-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && onClose()}><section className="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><button className="modal-close" onClick={onClose} aria-label="Close">×</button><header><span>VERICO</span><h2 id="modal-title">{title}</h2><p>{subtitle}</p></header>{children}</section></div>; }
function Footer() { return <footer className="footer"><a className="brand light" href="/"><Logo /><span>verico</span></a><p>Making verified AI computing power accessible, useful, and accountable.</p><div><a href="/proof">Verification</a><button onClick={() => alert("Legal documents are not yet implemented in this MVP.")}>Terms</button><button onClick={() => alert("Privacy documentation is not yet implemented in this MVP.")}>Privacy</button><span>© 2026 Verico</span></div></footer>; }
function Logo() { return <svg className="logo" viewBox="0 0 32 32" aria-hidden="true"><path d="M5 7.5 16 2l11 5.5v12L16 30 5 19.5v-12Z" fill="currentColor"/><path d="m10 15 4 4 8-9" fill="none" stroke="var(--logo-cut,#101614)" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"/></svg>; }
function MarketOrb() { return <div className="market-orb reveal delay"><div className="orb-glow"/><div className="orbit orbit-one"><span>GPU</span><i /></div><div className="orbit orbit-two"><span>AI</span><i /></div><div className="orb-center"><Logo /><b>VERIFIED<br />COMPUTE</b></div><div className="float-card card-supply"><Icon name="computer" /><span><b>Capacity ready</b><small>Matched automatically</small></span><i>LIVE</i></div><div className="float-card card-proof"><Icon name="shield" /><span><b>Work verified</b><small>Before settlement</small></span><i>✓</i></div><div className="float-card card-price"><span>MARKET RATE</span><b>Supply ↔ Demand</b><small>Capability · reliability · energy</small></div></div>; }

type IconName = "arrow" | "bolt" | "computer" | "pulse" | "shield" | "layers" | "check" | "scan" | "wallet" | "plus" | "user" | "lock" | "sliders" | "circle" | "key" | "hand" | "leaf" | "info" | "spark" | "compass";
function Icon({ name }: { name: IconName }) { const paths: Record<IconName, ReactNode> = { arrow:<><path d="M5 12h14M14 6l6 6-6 6"/></>, bolt:<path d="m13 2-8 11h6l-1 9 8-12h-6l1-8Z"/>, computer:<><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4"/></>, pulse:<path d="M3 12h4l2-6 4 12 2-6h6"/>, shield:<path d="M12 3 4 6v5c0 5 3.4 8.3 8 10 4.6-1.7 8-5 8-10V6l-8-3Z"/>, layers:<><path d="m12 3 9 5-9 5-9-5 9-5Z"/><path d="m3 12 9 5 9-5M3 16l9 5 9-5"/></>, check:<path d="m5 12 4 4L19 6"/>, scan:<><path d="M8 3H4v4M16 3h4v4M8 21H4v-4M16 21h4v-4"/><path d="M8 12h8M12 8v8"/></>, wallet:<><path d="M4 6h14a2 2 0 0 1 2 2v11H4a2 2 0 0 1-2-2V6a3 3 0 0 1 3-3h12"/><path d="M15 11h6v5h-6a2.5 2.5 0 0 1 0-5Z"/></>, plus:<path d="M12 5v14M5 12h14"/>, user:<><circle cx="12" cy="8" r="4"/><path d="M4 21c.7-4.2 3.3-6 8-6s7.3 1.8 8 6"/></>, lock:<><rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></>, sliders:<><path d="M4 6h16M4 12h16M4 18h16"/><circle cx="9" cy="6" r="2"/><circle cx="15" cy="12" r="2"/><circle cx="8" cy="18" r="2"/></>, circle:<circle cx="12" cy="12" r="7"/>, key:<><circle cx="8" cy="12" r="4"/><path d="M12 12h9M18 12v3M15 12v2"/></>, hand:<><path d="M7 12V7a2 2 0 0 1 4 0v4-6a2 2 0 0 1 4 0v6-4a2 2 0 0 1 4 0v7c0 5-3 8-8 8-3 0-5-2-7-5l-2-3a2 2 0 0 1 3-2l2 2"/></>, leaf:<path d="M20 4C11 4 5 8 5 15c0 3 2 5 5 5 7 0 10-7 10-16ZM5 21c3-5 7-8 12-11"/>, info:<><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7h.01"/></>, spark:<path d="m12 2 2.1 7.9L22 12l-7.9 2.1L12 22l-2.1-7.9L2 12l7.9-2.1L12 2Z"/>, compass:<><circle cx="12" cy="12" r="9"/><path d="m15.5 8.5-2 5-5 2 2-5 5-2Z"/></> }; return <svg className="icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">{paths[name]}</svg>; }

async function apiJson<T = Record<string, unknown>>(url: string, init?: RequestInit): Promise<T> { const response = await fetch(url, { ...init, credentials: "same-origin", cache: "no-store" }); const body = await response.json().catch(() => ({})) as Record<string, unknown>; if (!response.ok) throw new Error(typeof body.detail === "string" ? body.detail : "Something went wrong"); return body as T; }
function expectedAccountHeader(account: Account): Record<string, string> { return { "X-Verico-Expected-Account": account.id }; }
function isAbortError(error: unknown): boolean { return error instanceof DOMException && error.name === "AbortError"; }
function errorMessage(error: unknown) { return error instanceof Error ? error.message : "Something went wrong"; }
function formatMoney(micros: number) { return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2 }).format(micros / 1_000_000); }
function formatDate(value: string) { return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" }).format(new Date(value)); }
function shortId(value: string) { return value.replace(/^[^_]+_/, "").slice(0, 9).toUpperCase(); }
function initials(name: string) { return name.split(/\s+/).slice(0, 2).map((part) => part[0]).join("").toUpperCase(); }
function firstName(name: string) { return name.split(/\s+/)[0]; }
function dayPart() { const hour = new Date().getHours(); return hour < 12 ? "morning" : hour < 18 ? "afternoon" : "evening"; }
function completionRate(jobs: Job[]) { const finished = jobs.filter((job) => ["verified", "failed"].includes(job.status)); return finished.length ? `${Math.round(finished.filter((job) => job.status === "verified").length / finished.length * 100)}%` : "—"; }
function hostTrust(computers: Computer[]) { return computers.length ? `${(computers.reduce((sum, item) => sum + item.reputation_milli, 0) / computers.length / 10).toFixed(1)}%` : "—"; }
function friendlyStatus(value: string) { return ({ queued: "Waiting", running: "In progress", auditing: "Being checked", arbitrating: "Under review", verified: "Verified", failed: "Needs attention", cancelled: "Cancelled", active: "Online", probation: "Setting up", "setting up": "Setting up", quarantined: "Paused", disabled: "Offline", removing: "Removing" } as Record<string, string>)[value] ?? value; }
function friendlyProof(value: string) { return ({ "sandbox-funded": "Funded", funded: "Funded", "trace-economic": "Evidence checked", "predicate-passed": "Passed", unattributed: "Not device-attributed" } as Record<string, string>)[value] ?? value.replace(/-/g, " "); }
