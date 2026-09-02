# Browser authentication lifecycle

Verico browser authentication is authoritative only after `GET /api/v1/auth/me`
completes successfully. The browser never reads or stores the session token;
the token remains in the `HttpOnly`, `SameSite=Lax` session cookie.

## Client state machine

```text
UNKNOWN -> ANONYMOUS
UNKNOWN -> AUTHENTICATED
AUTHENTICATED -> SWITCHING_ACCOUNT -> AUTHENTICATED
AUTHENTICATED -> SIGNING_OUT -> ANONYMOUS
SIGNING_OUT -> AUTHENTICATED        (request failure)
any known state -> UNKNOWN          (cross-tab/BFCache revalidation)
```

- Credential forms and authenticated mutations are unavailable in `UNKNOWN`.
- A failed `/auth/me` request remains `UNKNOWN`; failure is not treated as proof
  that the browser has no saved cookie.
- Every request is issued with `credentials: same-origin` and `cache: no-store`.
- Request generations and `AbortController` prevent late session or dashboard
  responses from replacing newer account state.
- A `BroadcastChannel` notification, with a storage-event fallback, tells other
  tabs to re-read `/auth/me`. Notifications contain a nonce only—never an
  account record or credential.
- Account-scoped jobs, nodes, certificates, ledger data, API keys, one-time
  secrets, and open account modals are cleared before revalidation, switching,
  or sign-out.
- Browser requests for account-scoped data/actions carry
  `X-Verico-Expected-Account`. The server returns `account_context_changed`
  rather than applying a stale tab's action to a newly active cookie account.

## Account switching

The account dashboard links to `/signin?switch=1`. After `/auth/me` verifies the
current session, the sign-in request must include both:

```http
X-Verico-Auth-Intent: switch-account
Content-Type: application/json

{"email":"...","password":"...","switch_account":true}
```

The server rejects:

- ordinary sign-in or signup while a valid browser session exists;
- a switch marker present in only the header or body;
- a switch request without the session it intends to replace.

After validating the target credentials, the server rotates the existing
session with a compare-and-swap over its session id and token hash. Rotation and
its audit event are a single D1 batch, so concurrent switch requests have one
winner and cannot create two replacement sessions. Invalid target credentials
leave the current account active.

Signup, normal sign-in, switch, and sign-out write the session change and its
security audit transactionally. Sign-out rotates the server-side token to an
expired value before clearing the browser cookie.

## Response cache contract

API responses include `Cache-Control: private, no-store` where JSON helpers are
used, and auth responses also include `Pragma: no-cache` and `Expires: 0`.
Security headers include:

```http
Vary: Cookie, Authorization
```

The CDN and any upstream deployment configuration must preserve these headers
and must not override them for `/api/v1/auth/*` or authenticated API routes.

## Regression tests

`tests/auth-state.test.ts` covers locked hydration, legal state transitions,
stale-response suppression, and cross-tab message validation.

`tests/auth-api.test.ts` covers active-session rejection, explicit switch
intent, missing switch sessions, cache headers, and concurrent compare-and-swap
behavior.

Before promoting a deployment, a staging browser job must exercise the wiring
that a Node-only suite cannot reproduce. Run Playwright Chromium against the
real staging Worker and D1 database, create two unique disposable accounts,
delay the real `/auth/me` response, and verify:

- credential inputs stay locked during delayed hydration;
- sign-out and account switching propagate across two tabs;
- a BFCache restore revalidates before restoring account-scoped controls; and
- a stale tab's mutation is rejected with `account_context_changed`.

The promotion job must delete its test tenants afterward. A mocked auth server
is not acceptable evidence for cookie, cache, BroadcastChannel, storage-event,
or BFCache behavior.
