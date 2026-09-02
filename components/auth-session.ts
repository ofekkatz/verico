export type AuthAccount = {
  id: string;
  email: string;
  display_name: string;
  account_type: "buyer" | "provider";
  role: string;
  organization_id: string;
};

export type AuthPhase =
  | "UNKNOWN"
  | "ANONYMOUS"
  | "AUTHENTICATED"
  | "SWITCHING_ACCOUNT"
  | "SIGNING_OUT";

export type AuthState =
  | { phase: "UNKNOWN"; account: null }
  | { phase: "ANONYMOUS"; account: null }
  | { phase: "AUTHENTICATED" | "SWITCHING_ACCOUNT" | "SIGNING_OUT"; account: AuthAccount };

export type AuthAction =
  | { type: "RESOLUTION_STARTED" }
  | { type: "RESOLVED"; account: AuthAccount | null }
  | { type: "BEGIN_ACCOUNT_SWITCH" }
  | { type: "CANCEL_ACCOUNT_SWITCH" }
  | { type: "BEGIN_SIGN_OUT" }
  | { type: "SIGN_OUT_FAILED" }
  | { type: "SIGNED_OUT" }
  | { type: "SESSION_ESTABLISHED"; account: AuthAccount };

export const initialAuthState: AuthState = { phase: "UNKNOWN", account: null };

/**
 * The browser session state machine is deliberately closed: invalid or stale
 * events leave the current state untouched instead of manufacturing an
 * anonymous/authenticated state. In particular, a failed /auth/me request is
 * represented by remaining UNKNOWN; callers must never unlock credential
 * forms merely because session resolution failed.
 */
export function reduceAuthState(state: AuthState, action: AuthAction): AuthState {
  switch (action.type) {
    case "RESOLUTION_STARTED":
      return initialAuthState;
    case "RESOLVED":
      return action.account
        ? { phase: "AUTHENTICATED", account: action.account }
        : { phase: "ANONYMOUS", account: null };
    case "BEGIN_ACCOUNT_SWITCH":
      return state.phase === "AUTHENTICATED"
        ? { phase: "SWITCHING_ACCOUNT", account: state.account }
        : state;
    case "CANCEL_ACCOUNT_SWITCH":
      return state.phase === "SWITCHING_ACCOUNT"
        ? { phase: "AUTHENTICATED", account: state.account }
        : state;
    case "BEGIN_SIGN_OUT":
      return state.phase === "AUTHENTICATED" || state.phase === "SWITCHING_ACCOUNT"
        ? { phase: "SIGNING_OUT", account: state.account }
        : state;
    case "SIGN_OUT_FAILED":
      return state.phase === "SIGNING_OUT"
        ? { phase: "AUTHENTICATED", account: state.account }
        : state;
    case "SIGNED_OUT":
      return { phase: "ANONYMOUS", account: null };
    case "SESSION_ESTABLISHED":
      return { phase: "AUTHENTICATED", account: action.account };
  }
}

export function maySubmitCredentials(state: AuthState, mode: "signin" | "signup"): boolean {
  if (state.phase === "ANONYMOUS") return true;
  return mode === "signin" && state.phase === "SWITCHING_ACCOUNT";
}

/** Coordinates async session/data requests so late responses cannot win. */
export class LatestRequestGuard {
  #generation = 0;
  #controller: AbortController | null = null;

  begin(): { generation: number; signal: AbortSignal } {
    this.#controller?.abort();
    this.#controller = new AbortController();
    this.#generation += 1;
    return { generation: this.#generation, signal: this.#controller.signal };
  }

  isCurrent(generation: number): boolean {
    return generation === this.#generation && this.#controller?.signal.aborted === false;
  }

  cancel(): void {
    this.#controller?.abort();
    this.#controller = null;
    this.#generation += 1;
  }
}

/**
 * Coordinates one account-scoped screen. Session resolution invalidates every
 * account request; mutations invalidate reads and temporarily prevent polling
 * from starting. This is important for terminal actions such as node removal,
 * where a pre-mutation GET must never restore the old state afterward.
 */
export class AccountSurfaceRequestCoordinator {
  readonly #sessions = new LatestRequestGuard();
  readonly #reads = new LatestRequestGuard();
  readonly #actions = new LatestRequestGuard();
  #activeAction: number | null = null;

  beginSession(): { generation: number; signal: AbortSignal } {
    this.#reads.cancel();
    this.#actions.cancel();
    this.#activeAction = null;
    return this.#sessions.begin();
  }

  isCurrentSession(generation: number): boolean {
    return this.#sessions.isCurrent(generation);
  }

  beginRead(): { generation: number; signal: AbortSignal } | null {
    if (this.#activeAction !== null) return null;
    return this.#reads.begin();
  }

  isCurrentRead(generation: number): boolean {
    return this.#reads.isCurrent(generation) && this.#activeAction === null;
  }

  beginAction(): { generation: number; signal: AbortSignal } {
    this.#reads.cancel();
    const request = this.#actions.begin();
    this.#activeAction = request.generation;
    return request;
  }

  isCurrentAction(generation: number): boolean {
    return this.#activeAction === generation && this.#actions.isCurrent(generation);
  }

  finishAction(generation: number): void {
    if (this.#activeAction === generation) this.#activeAction = null;
  }

  cancelAll(): void {
    this.#sessions.cancel();
    this.#reads.cancel();
    this.#actions.cancel();
    this.#activeAction = null;
  }
}

export const AUTH_SYNC_CHANNEL = "verico-auth-session-v1";
export const AUTH_SYNC_STORAGE_KEY = "verico:auth-session-changed";

export function isAuthSyncMessage(value: unknown): value is { type: "SESSION_CHANGED"; nonce: string } {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return Object.keys(candidate).length === 2
    && candidate.type === "SESSION_CHANGED"
    && typeof candidate.nonce === "string"
    && candidate.nonce.length >= 8
    && candidate.nonce.length <= 128;
}
