import assert from "node:assert/strict";
import test from "node:test";

import {
  AccountSurfaceRequestCoordinator, LatestRequestGuard, initialAuthState, isAuthSyncMessage,
  maySubmitCredentials, reduceAuthState, type AuthAccount,
} from "../components/auth-session";

const firstAccount: AuthAccount = {
  id: "usr_first0001",
  email: "first@example.com",
  display_name: "First User",
  account_type: "buyer",
  role: "owner",
  organization_id: "org_first0001",
};

const secondAccount: AuthAccount = {
  ...firstAccount,
  id: "usr_second001",
  email: "second@example.com",
  display_name: "Second User",
  organization_id: "org_second001",
};

test("credential submission remains locked until session resolution proves anonymity", () => {
  assert.equal(maySubmitCredentials(initialAuthState, "signin"), false);
  assert.equal(maySubmitCredentials(initialAuthState, "signup"), false);

  const anonymous = reduceAuthState(initialAuthState, { type: "RESOLVED", account: null });
  assert.equal(anonymous.phase, "ANONYMOUS");
  assert.equal(maySubmitCredentials(anonymous, "signin"), true);
  assert.equal(maySubmitCredentials(anonymous, "signup"), true);
});

test("account switching is an explicit authenticated transition", () => {
  const authenticated = reduceAuthState(initialAuthState, { type: "RESOLVED", account: firstAccount });
  assert.equal(authenticated.phase, "AUTHENTICATED");
  assert.equal(maySubmitCredentials(authenticated, "signin"), false);

  const switching = reduceAuthState(authenticated, { type: "BEGIN_ACCOUNT_SWITCH" });
  assert.equal(switching.phase, "SWITCHING_ACCOUNT");
  assert.equal(switching.account.id, firstAccount.id);
  assert.equal(maySubmitCredentials(switching, "signin"), true);
  assert.equal(maySubmitCredentials(switching, "signup"), false);

  const completed = reduceAuthState(switching, { type: "SESSION_ESTABLISHED", account: secondAccount });
  assert.equal(completed.phase, "AUTHENTICATED");
  assert.equal(completed.account.id, secondAccount.id);
});

test("sign-out failure restores the known account and success removes it", () => {
  const authenticated = reduceAuthState(initialAuthState, { type: "RESOLVED", account: firstAccount });
  const signingOut = reduceAuthState(authenticated, { type: "BEGIN_SIGN_OUT" });
  assert.equal(signingOut.phase, "SIGNING_OUT");
  assert.equal(maySubmitCredentials(signingOut, "signin"), false);

  const restored = reduceAuthState(signingOut, { type: "SIGN_OUT_FAILED" });
  assert.equal(restored.phase, "AUTHENTICATED");
  assert.equal(restored.account.id, firstAccount.id);

  const signedOut = reduceAuthState(signingOut, { type: "SIGNED_OUT" });
  assert.deepEqual(signedOut, { phase: "ANONYMOUS", account: null });
});

test("a revalidation starts from UNKNOWN instead of assuming a stale account", () => {
  const authenticated = reduceAuthState(initialAuthState, { type: "RESOLVED", account: firstAccount });
  assert.deepEqual(reduceAuthState(authenticated, { type: "RESOLUTION_STARTED" }), initialAuthState);
});

test("latest-request guard aborts and rejects delayed stale responses", () => {
  const guard = new LatestRequestGuard();
  const first = guard.begin();
  const second = guard.begin();
  assert.equal(first.signal.aborted, true);
  assert.equal(second.signal.aborted, false);
  assert.equal(guard.isCurrent(first.generation), false);
  assert.equal(guard.isCurrent(second.generation), true);
  guard.cancel();
  assert.equal(second.signal.aborted, true);
  assert.equal(guard.isCurrent(second.generation), false);
});

test("cross-tab notifications are validated and carry no account or token data", () => {
  assert.equal(isAuthSyncMessage({ type: "SESSION_CHANGED", nonce: "12345678" }), true);
  assert.equal(isAuthSyncMessage({ type: "SESSION_CHANGED", nonce: "short" }), false);
  assert.equal(isAuthSyncMessage({ type: "SESSION_CHANGED", nonce: "12345678", token: "secret" }), false);
  assert.equal(isAuthSyncMessage(null), false);
});

test("an account action invalidates pre-action reads and blocks polling until completion", () => {
  const requests = new AccountSurfaceRequestCoordinator();
  requests.beginSession();
  const preRevocationRead = requests.beginRead();
  assert.ok(preRevocationRead);

  const revocation = requests.beginAction();
  assert.equal(preRevocationRead.signal.aborted, true);
  assert.equal(requests.isCurrentRead(preRevocationRead.generation), false);
  assert.equal(requests.beginRead(), null);
  assert.equal(requests.isCurrentAction(revocation.generation), true);

  requests.finishAction(revocation.generation);
  assert.equal(requests.isCurrentRead(preRevocationRead.generation), false);
  const postRevocationRead = requests.beginRead();
  assert.ok(postRevocationRead);
  assert.equal(requests.isCurrentRead(postRevocationRead.generation), true);
});

test("an older concurrent action cannot unlock polling while the latest action is active", () => {
  const requests = new AccountSurfaceRequestCoordinator();
  requests.beginSession();
  const firstAction = requests.beginAction();
  const latestAction = requests.beginAction();

  assert.equal(firstAction.signal.aborted, true);
  assert.equal(requests.isCurrentAction(firstAction.generation), false);
  assert.equal(requests.isCurrentAction(latestAction.generation), true);

  requests.finishAction(firstAction.generation);
  assert.equal(requests.beginRead(), null);

  requests.finishAction(latestAction.generation);
  assert.ok(requests.beginRead());
});

test("session revalidation cancels both detail reads and mutations", () => {
  const requests = new AccountSurfaceRequestCoordinator();
  const firstSession = requests.beginSession();
  const read = requests.beginRead();
  assert.ok(read);
  const action = requests.beginAction();

  const secondSession = requests.beginSession();
  assert.equal(firstSession.signal.aborted, true);
  assert.equal(read.signal.aborted, true);
  assert.equal(action.signal.aborted, true);
  assert.equal(requests.isCurrentAction(action.generation), false);
  assert.equal(requests.isCurrentSession(secondSession.generation), true);
});
