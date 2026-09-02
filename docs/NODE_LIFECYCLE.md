# Provider node lifecycle

The coordinator is authoritative for provider-node eligibility. Local UI state
is never used to decide whether a node may claim work.

## State model

Each node records four independent state dimensions:

- `desired_state`: `RUNNING`, `PAUSED`, or terminal `STOPPED`.
- `observed_state`: the last state actually reported or inferred by the
  coordinator (`REGISTERING`, `READY`, `BUSY`, `PAUSED`, `DRAINING`, `STOPPED`,
  or `OFFLINE`).
- `credential_state`: `ACTIVE`, acknowledgement-only `CONTROL_ONLY`, or
  `REVOKED`.
- `work_state`: `IDLE`, `LEASED`, `DRAINING`, or `STOPPED`.

Only a node with active status, `desired_state=RUNNING`, and
`credential_state=ACTIVE` can receive a new VISTA lease. Database triggers
also enforce this at the active-lease boundary.

## Account-owner removal

An authenticated provider owner requests removal with:

```http
POST /api/v1/vista/nodes/{node_id}/revoke
Content-Type: application/json

{
  "schema_version": 1,
  "confirm_node_id": "node_...",
  "reason": "Optional audit reason"
}
```

The coordinator transaction first cancels and requeues any active assignment,
revokes its execution lease, and only then transitions the node to
`STOPPED/DRAINING/CONTROL_ONLY/DRAINING`. The workload reservation remains in
place because the logical work is still queued. A claim racing this transaction
either commits first and is revoked by it, or fails the node-state predicate;
it cannot survive on a stopped node.

The same transaction covers both current `vista_leases` and the retained local
development POMC `leases` table. Database triggers reject a new active lease on
a stopped node in either scheduler. Any challenged legacy commitment is marked
rejected, its provider exposure is released, and its logical task is requeued
without charging the requester a retry attempt.

The outbound agent receives only this fixed data command:

```json
{
  "command": "STOP_AND_UNLINK",
  "command_id": "node_command_...",
  "requested_at": "...",
  "acknowledged": false
}
```

No shell command, URL, or executable payload is accepted. The command is
available through the ordinary node heartbeat, and a lease claim returns the
same command in a typed `410 node_revoked` problem if revocation raced a
heartbeat. The agent cancels supported container/subprocess runners, refuses
stale output, acknowledges the command, destroys protected local credentials,
and exits. Acknowledgement transitions the tombstone to
`STOPPED/STOPPED/REVOKED/STOPPED`.

The acknowledgement-only bearer grace period exists so a lost HTTP response
can be retried. Work endpoints never accept that bearer; the control channel
also expires after acknowledgement.

## Local uninstall

`verico-node uninstall` stops/removes any legacy opt-in supervisor, attempts the
authenticated self-revocation endpoint, and always removes protected local
credentials plus Verico-owned runtime/cache/config state. It is idempotent.
A non-secret, node-scoped shutdown marker also makes an already-running
foreground agent cancel supported sandbox work and exit; the marker contains
no bearer token, signing key, requester data, or executable instruction.

An offline machine cannot synchronously change remote state. When the
coordinator is unreachable, uninstall still fails closed locally and reports
that the now-offline dashboard record must be removed by the provider owner.
No user-managed Docker installation, Python installation, driver, or unrelated
filesystem data is removed.

## Retention and compatibility

Acknowledged nodes disappear from normal provider node lists, but their row and
audit events remain as a financial/security tombstone. Offline nodes are marked
`OFFLINE` after heartbeat expiry; ordinary offline nodes are not silently
revoked because laptops may legitimately be disconnected for long periods.

New pairing requires agent `0.2.0` or later. Older agents do not understand the
terminal command. The coordinator still makes such a previously registered
agent ineligible and invalidates its leases, but process termination requires a
compatible agent update; this is an unavoidable client-version boundary.

Pairing is limited to the released targets: Windows x86_64 and
Debian-compatible Linux x86_64. Unsupported platform/architecture requests
fail with the stable `unsupported_platform` problem code before a node
credential can be issued.

Migration `0007` terminally retires historical account-linked nodes that never
created a VISTA profile. Their active work is requeued, credentials are revoked,
and an audit tombstone is retained; the owner must reconnect them through the
machine-key-bound VISTA pairing flow. The legacy `/nodes/register` endpoint is
disabled in production and accepts only an explicitly configured secret when
`ENVIRONMENT` is exactly `development` or `test`.

The older `/provider/invitations` manual pass endpoint is subject to the same
explicit development/test gate. Production `/vista/nodes/register` accepts only
an invitation created by an approved pairing session, preserving the pairing
key, minimum agent version, supported platform, and explicit compute-consent
checks. An unset or misspelled environment binding fails closed.

The matching legacy `/leases/*` worker protocol is likewise disabled outside
explicit development/test environments. This prevents old or organization-less
compatibility credentials from continuing to reach an obsolete production
scheduler after the lifecycle migration.

For the same reason, production also returns `legacy_job_api_disabled` from the
old `POST /jobs` producer. Otherwise a requester could reserve funds for work
that no production worker is allowed to claim. Historical job reads remain
available; new work uses the typed `/vista/workloads` SDK path.
