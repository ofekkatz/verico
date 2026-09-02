import { rawDb } from "./db";
import { constantTimeStringEqual, randomId, randomSecret, sha256Hex } from "./crypto";

export type AccountType = "buyer" | "provider";
export type CustomerPrincipal = {
  type: "customer"; actorId: string; organizationId: string;
  role: "owner" | "operator" | "viewer" | "api_key";
  accountType: AccountType | "api_key"; displayName: string; email: string | null;
  scopes: Set<string>;
};
export type NodePrincipal = {
  type: "node"; nodeId: string; organizationId: string | null;
  status: "probation" | "active" | "quarantined" | "disabled";
  desiredState: "RUNNING" | "PAUSED" | "STOPPED";
  observedState: "REGISTERING" | "READY" | "BUSY" | "PAUSED" | "DRAINING" | "STOPPED" | "OFFLINE";
  credentialState: "ACTIVE" | "CONTROL_ONLY" | "REVOKED";
  workState: "IDLE" | "LEASED" | "DRAINING" | "STOPPED";
  auditRateBps: number; vramMb: number; trustTier: "commodity" | "attested" | "referee";
};
export type PublicAccount = {
  id: string; email: string; display_name: string; account_type: AccountType;
  role: "owner" | "operator" | "viewer"; organization_id: string; created_at: string;
};
export type BrowserSessionPrincipal = CustomerPrincipal & {
  sessionId: string;
  tokenHash: string;
};

const SESSION_COOKIE = "verico_session";
const SESSION_DAYS = 14;
const PASSWORD_ITERATIONS = 210_000;
const BUYER_SCOPES = ["jobs:read", "jobs:write", "keys:write", "ledger:read", "certificates:read"];
const PROVIDER_SCOPES = ["ledger:read", "nodes:read", "certificates:read", "providers:write"];
const API_SCOPES = ["jobs:read", "jobs:write", "ledger:read", "nodes:read", "certificates:read"];

export async function authenticateCustomer(request: Request): Promise<CustomerPrincipal | null> {
  const bearer = readBearer(request);
  if (bearer?.startsWith("vc_live_") || bearer?.startsWith("pl_live_")) {
    const keyHash = await sha256Hex(bearer);
    const row = await rawDb().prepare(`SELECT id, organization_id, name, scopes FROM api_keys WHERE key_hash = ? AND status = 'active'`)
      .bind(keyHash).first<{ id: string; organization_id: string; name: string; scopes: string }>();
    if (!row) return null;
    await rawDb().prepare("UPDATE api_keys SET last_used_at = CURRENT_TIMESTAMP WHERE id = ?").bind(row.id).run();
    return { type: "customer", actorId: row.id, organizationId: row.organization_id, role: "api_key", accountType: "api_key", displayName: row.name, email: null, scopes: new Set(JSON.parse(row.scopes) as string[]) };
  }
  const browser = await authenticateBrowserSession(request);
  if (!browser) return null;
  const expectedAccount = request.headers.get("x-verico-expected-account");
  if (expectedAccount && (!/^[A-Za-z0-9_-]{8,128}$/.test(expectedAccount) || expectedAccount !== browser.actorId)) {
    throw new AuthInputError("The active browser account changed. Refresh before continuing.", 409, "account_context_changed");
  }
  const { sessionId: _sessionId, tokenHash: _tokenHash, ...principal } = browser;
  void _sessionId; void _tokenHash;
  return principal;
}

/** Authenticate only the HttpOnly browser cookie, ignoring API-key bearers. */
export async function authenticateBrowserSession(request: Request): Promise<BrowserSessionPrincipal | null> {
  const token = readCookie(request, SESSION_COOKIE);
  if (!token?.startsWith("vc_session_")) return null;
  const tokenHash = await sha256Hex(token);
  const row = await rawDb().prepare(`SELECT s.id AS session_id, u.id, u.organization_id, u.email, u.display_name, u.account_type, u.role, u.created_at
    FROM auth_sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND datetime(s.expires_at) > CURRENT_TIMESTAMP`)
    .bind(tokenHash).first<PublicAccount & { session_id: string }>();
  if (!row) return null;
  await rawDb().prepare("UPDATE auth_sessions SET last_seen_at = CURRENT_TIMESTAMP WHERE id = ?").bind(row.session_id).run();
  return {
    type: "customer", actorId: row.id, organizationId: row.organization_id,
    role: row.role, accountType: row.account_type, displayName: row.display_name,
    email: row.email, scopes: new Set(row.account_type === "buyer" ? BUYER_SCOPES : PROVIDER_SCOPES),
    sessionId: row.session_id, tokenHash,
  };
}

export async function authenticateNode(request: Request): Promise<NodePrincipal | null> {
  const node = await authenticateNodeControl(request);
  if (!node || node.credentialState !== "ACTIVE" || node.status === "disabled" || node.desiredState === "STOPPED") return null;
  return node;
}

/**
 * Authenticate the narrow node-control channel. A revoked bearer is accepted
 * only during its bounded acknowledgement grace period and is never accepted
 * by work, lease, artifact, or completion endpoints.
 */
export async function authenticateNodeControl(request: Request): Promise<NodePrincipal | null> {
  const bearer = readBearer(request);
  if (!bearer?.startsWith("vc_node_") && !bearer?.startsWith("pl_node_")) return null;
  const tokenHash = await sha256Hex(bearer);
  const row = await rawDb().prepare(`SELECT id, organization_id, status, desired_state, observed_state,
      credential_state, work_state, audit_rate_bps, vram_mb, trust_tier FROM nodes
    WHERE token_hash = ? AND (credential_state <> 'REVOKED'
      OR (control_credential_expires_at IS NOT NULL AND datetime(control_credential_expires_at) > CURRENT_TIMESTAMP))`)
    .bind(tokenHash).first<{
      id: string; organization_id: string | null; status: NodePrincipal["status"];
      desired_state: NodePrincipal["desiredState"]; observed_state: NodePrincipal["observedState"];
      credential_state: NodePrincipal["credentialState"]; work_state: NodePrincipal["workState"];
      audit_rate_bps: number; vram_mb: number; trust_tier: NodePrincipal["trustTier"];
    }>();
  if (!row) return null;
  return {
    type: "node", nodeId: row.id, organizationId: row.organization_id, status: row.status,
    desiredState: row.desired_state, observedState: row.observed_state,
    credentialState: row.credential_state, workState: row.work_state,
    auditRateBps: row.audit_rate_bps, vramMb: row.vram_mb, trustTier: row.trust_tier,
  };
}

export function requireScope(principal: CustomerPrincipal, scope: string): boolean { return principal.scopes.has(scope); }

export async function createAccount(input: { email: string; displayName: string; password: string; accountType: AccountType; userAgent: string; requestId: string }): Promise<{ account: PublicAccount; token: string; expiresAt: string }> {
  const email = normalizeEmail(input.email);
  const displayName = normalizeDisplayName(input.displayName);
  validatePassword(input.password);
  if (await rawDb().prepare("SELECT id FROM users WHERE email = ?").bind(email).first()) throw new AuthInputError("An account with that email already exists", 409, "account_exists");
  const salt = randomSecret("salt", 18);
  const passwordHash = await derivePasswordHash(input.password, salt, PASSWORD_ITERATIONS);
  const userId = randomId("usr");
  const organizationId = randomId("org");
  const availableAccountId = randomId("acct");
  const reservedAccountId = randomId("acct");
  const clearingAccountId = "acct_platform_external_clearing";
  const transactionId = randomId("ltx");
  const session = await newSession(input.userAgent);
  const db = rawDb();
  await db.batch([
    db.prepare("INSERT INTO organizations (id, name) VALUES (?, ?)").bind(organizationId, `${displayName}'s workspace`),
    db.prepare(`INSERT INTO users (id, organization_id, email, display_name, account_type, password_hash, password_salt, password_iterations, role) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'owner')`).bind(userId, organizationId, email, displayName, input.accountType, passwordHash, salt, PASSWORD_ITERATIONS),
    db.prepare("INSERT INTO ledger_accounts (id, organization_id, kind, currency) VALUES (?, ?, 'customer_available', 'USD')").bind(availableAccountId, organizationId),
    db.prepare("INSERT INTO ledger_accounts (id, organization_id, kind, currency) VALUES (?, ?, 'customer_reserved', 'USD')").bind(reservedAccountId, organizationId),
    db.prepare("INSERT OR IGNORE INTO ledger_accounts (id, kind, currency) VALUES (?, 'external_clearing', 'USD')").bind(clearingAccountId),
    db.prepare("INSERT INTO ledger_transactions (id, reference_type, reference_id, idempotency_key, description) VALUES (?, 'sandbox_credit', ?, ?, 'Non-cash sandbox credit')").bind(transactionId, organizationId, `sandbox-credit:${organizationId}`),
    db.prepare("INSERT INTO ledger_entries (id, transaction_id, account_id, amount_micros) VALUES (?, ?, ?, ?)").bind(randomId("le"), transactionId, availableAccountId, 25_000_000),
    db.prepare("INSERT INTO ledger_entries (id, transaction_id, account_id, amount_micros) VALUES (?, ?, ?, ?)").bind(randomId("le"), transactionId, clearingAccountId, -25_000_000),
    db.prepare("DELETE FROM auth_sessions WHERE datetime(expires_at) <= CURRENT_TIMESTAMP"),
    db.prepare("INSERT INTO auth_sessions (id, user_id, token_hash, expires_at, user_agent_hash) VALUES (?, ?, ?, ?, ?)").bind(session.id, userId, session.tokenHash, session.expiresAt, session.userAgentHash),
    authAuditStatement(db, { actorId: userId, action: "account.created", objectId: userId, requestId: input.requestId, metadata: { account_type: input.accountType } }),
  ]);
  const account = await accountById(userId);
  if (!account) throw new Error("New account could not be read");
  return { account, token: session.token, expiresAt: session.expiresAt };
}

export async function signInAccount(input: { email: string; password: string; userAgent: string; requestId: string }): Promise<{ account: PublicAccount; token: string; expiresAt: string } | null> {
  const account = await accountForCredentials(input.email, input.password);
  if (!account) return null;
  return { account, ...await createSession(account.id, input.userAgent, input.requestId) };
}

/**
 * Atomically replace the currently authenticated browser session after the
 * target account's credentials have been verified. The compare-and-swap on
 * both session id and token hash prevents concurrent switch requests from
 * creating multiple winning sessions.
 */
export async function switchBrowserSessionAccount(input: {
  email: string;
  password: string;
  userAgent: string;
  currentSessionId: string;
  currentTokenHash: string;
  previousUserId: string;
  requestId: string;
}): Promise<{ account: PublicAccount; token: string; expiresAt: string } | null> {
  const account = await accountForCredentials(input.email, input.password);
  if (!account) return null;
  const token = randomSecret("vc_session", 36);
  const tokenHash = await sha256Hex(token);
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 86_400_000).toISOString();
  const userAgentHash = input.userAgent ? await sha256Hex(input.userAgent.slice(0, 512)) : null;
  const db = rawDb();
  const results = await db.batch([
    db.prepare(`UPDATE auth_sessions
      SET user_id = ?, token_hash = ?, expires_at = ?, user_agent_hash = ?, last_seen_at = CURRENT_TIMESTAMP
      WHERE id = ? AND token_hash = ? AND datetime(expires_at) > CURRENT_TIMESTAMP
      RETURNING id`)
      .bind(account.id, tokenHash, expiresAt, userAgentHash, input.currentSessionId, input.currentTokenHash),
    db.prepare(`INSERT INTO audit_events
      (id, actor_type, actor_id, action, object_type, object_id, request_id, metadata_json)
      SELECT ?, 'user', ?, 'session.switched', 'user', ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM auth_sessions WHERE id = ? AND token_hash = ?)`)
      .bind(randomId("audit"), account.id, account.id, input.requestId, JSON.stringify({ previous_user_id: input.previousUserId }), input.currentSessionId, tokenHash),
  ]);
  const rotated = (results[0].results as Array<{ id: string }>)[0] ?? null;
  if (!rotated) throw new AuthInputError("The active session changed before the account switch completed. Please try again.", 409, "switch_session_changed");
  return { account, token, expiresAt };
}

/** Atomically invalidate a browser cookie and record its security audit. */
export async function revokeBrowserSession(input: { session: BrowserSessionPrincipal; requestId: string }): Promise<void> {
  const db = rawDb();
  const revokedHash = await sha256Hex(randomSecret("vc_revoked_session", 36));
  const results = await db.batch([
    db.prepare(`UPDATE auth_sessions SET token_hash = ?, expires_at = '1970-01-01T00:00:00.000Z', last_seen_at = CURRENT_TIMESTAMP
      WHERE id = ? AND token_hash = ? AND datetime(expires_at) > CURRENT_TIMESTAMP RETURNING id`)
      .bind(revokedHash, input.session.sessionId, input.session.tokenHash),
    db.prepare(`INSERT INTO audit_events
      (id, actor_type, actor_id, action, object_type, object_id, request_id, metadata_json)
      SELECT ?, 'user', ?, 'session.revoked', 'user', ?, ?, '{}'
      WHERE EXISTS (SELECT 1 FROM auth_sessions WHERE id = ? AND token_hash = ?)`)
      .bind(randomId("audit"), input.session.actorId, input.session.actorId, input.requestId, input.session.sessionId, revokedHash),
  ]);
  if ((results[0].results as Array<{ id: string }>).length === 0) {
    throw new AuthInputError("The browser session changed before sign-out completed. Refresh and try again.", 409, "session_changed");
  }
}

async function accountForCredentials(emailInput: string, password: string): Promise<PublicAccount | null> {
  const email = normalizeEmail(emailInput);
  const row = await rawDb().prepare(`SELECT id, organization_id, email, display_name, account_type, role, password_hash, password_salt, password_iterations, created_at FROM users WHERE email = ?`)
    .bind(email).first<PublicAccount & { password_hash: string | null; password_salt: string | null; password_iterations: number | null }>();
  const salt = row?.password_salt ?? "salt_NGV2ZXJpY28tZHVtbXktc2FsdA";
  const calculated = await derivePasswordHash(password, salt, row?.password_iterations ?? PASSWORD_ITERATIONS);
  if (!row?.password_hash || !constantTimeStringEqual(calculated, row.password_hash)) return null;
  const { password_hash: _hash, password_salt: _salt, password_iterations: _iterations, ...account } = row;
  void _hash; void _salt; void _iterations;
  return account;
}

export async function updateAccount(userId: string, displayName: string): Promise<PublicAccount> {
  const normalized = normalizeDisplayName(displayName);
  await rawDb().prepare("UPDATE users SET display_name = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").bind(normalized, userId).run();
  const account = await accountById(userId);
  if (!account) throw new Error("Account not found");
  return account;
}

export async function createApiKey(organizationId: string, name: string, scopes: string[]): Promise<{ id: string; token: string; prefix: string }> {
  if (scopes.some((scope) => !API_SCOPES.includes(scope))) throw new AuthInputError("Unsupported API scope");
  const id = randomId("key");
  const token = randomSecret("vc_live");
  const prefix = token.slice(0, 16);
  await rawDb().prepare(`INSERT INTO api_keys (id, organization_id, name, prefix, key_hash, scopes) VALUES (?, ?, ?, ?, ?, ?)`).bind(id, organizationId, name, prefix, await sha256Hex(token), JSON.stringify(scopes)).run();
  return { id, token, prefix };
}

export function sessionCookie(request: Request, token: string, expiresAt: string): string {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Expires=${new Date(expiresAt).toUTCString()}${secure}`;
}
export function clearSessionCookie(request: Request): string {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}
export class AuthInputError extends Error {
  constructor(message: string, public status = 400, public code = "invalid_account_input") { super(message); }
}

async function createSession(userId: string, userAgent: string, requestId: string): Promise<{ token: string; expiresAt: string }> {
  const session = await newSession(userAgent);
  const db = rawDb();
  await db.batch([
    db.prepare("DELETE FROM auth_sessions WHERE datetime(expires_at) <= CURRENT_TIMESTAMP"),
    db.prepare("INSERT INTO auth_sessions (id, user_id, token_hash, expires_at, user_agent_hash) VALUES (?, ?, ?, ?, ?)").bind(session.id, userId, session.tokenHash, session.expiresAt, session.userAgentHash),
    authAuditStatement(db, { actorId: userId, action: "session.created", objectId: userId, requestId }),
  ]);
  return { token: session.token, expiresAt: session.expiresAt };
}

async function newSession(userAgent: string): Promise<{ id: string; token: string; tokenHash: string; expiresAt: string; userAgentHash: string | null }> {
  const token = randomSecret("vc_session", 36);
  return {
    id: randomId("ses"), token, tokenHash: await sha256Hex(token),
    expiresAt: new Date(Date.now() + SESSION_DAYS * 86_400_000).toISOString(),
    userAgentHash: userAgent ? await sha256Hex(userAgent.slice(0, 512)) : null,
  };
}

function authAuditStatement(db: D1Database, input: { actorId: string; action: string; objectId: string; requestId: string; metadata?: Record<string, unknown> }): D1PreparedStatement {
  return db.prepare(`INSERT INTO audit_events
    (id, actor_type, actor_id, action, object_type, object_id, request_id, metadata_json)
    VALUES (?, 'user', ?, ?, 'user', ?, ?, ?)`)
    .bind(randomId("audit"), input.actorId, input.action, input.objectId, input.requestId, JSON.stringify(input.metadata ?? {}));
}

async function accountById(userId: string): Promise<PublicAccount | null> {
  return rawDb().prepare("SELECT id, organization_id, email, display_name, account_type, role, created_at FROM users WHERE id = ?").bind(userId).first<PublicAccount>();
}
async function derivePasswordHash(password: string, salt: string, iterations: number): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: encoder.encode(salt), iterations }, key, 256);
  return Array.from(new Uint8Array(bits), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
function normalizeEmail(value: string): string {
  const email = value.trim().toLowerCase();
  if (email.length < 5 || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AuthInputError("Enter a valid email address");
  return email;
}
function normalizeDisplayName(value: string): string {
  const name = value.trim().replace(/\s+/g, " ");
  if (name.length < 2 || name.length > 80) throw new AuthInputError("Name must be 2–80 characters");
  return name;
}
function validatePassword(password: string): void {
  if (password.length < 12 || password.length > 128) throw new AuthInputError("Use a password with at least 12 characters");
  if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) throw new AuthInputError("Password must include a letter and a number");
}
function readCookie(request: Request, name: string): string | null {
  for (const pair of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...parts] = pair.trim().split("=");
    if (key === name) {
      try { return decodeURIComponent(parts.join("=")); }
      catch { return null; }
    }
  }
  return null;
}
function readBearer(request: Request): string | null {
  const authorization = request.headers.get("authorization");
  if (!authorization || authorization.length > 512) return null;
  return authorization.match(/^Bearer ([A-Za-z0-9_-]{24,500})$/)?.[1] ?? null;
}
