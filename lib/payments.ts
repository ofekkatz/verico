/**
 * External money is a deliberately absent trust domain in Verico v0.2.
 * Keeping this compile-time false prevents a processor credential from
 * accidentally turning sandbox payable into withdrawable value.
 */
export const REAL_MONEY_ENABLED = false as const;

export type ProcessorEventEnvelope = {
  provider: string;
  eventId: string;
  eventType: string;
  rawBodySha256: string;
  signatureTimestamp: string;
};

export function assertRealMoneyDisabled(): never {
  throw new Error("External deposits, payouts, withdrawals, and custody are disabled");
}

// TODO(P0 before any real-money pilot):
//
// export async function receiveProcessorWebhook(request: Request) {
//   const rawBody = await readBoundedRawBody(request);
//   const verified = await processor.verifyRawBodySignature(rawBody, request.headers);
//   if (!verified || !withinReplayWindow(verified.timestamp)) return reject();
//   await immutableEventInbox.insertOnce(verified.eventId, sha256(rawBody));
//   // A separate idempotent consumer posts journal entries. The HTTP handler
//   // never mutates balances directly and acknowledges duplicates safely.
// }
//
// Shipping requires: regulated partner selection, KYB/KYC and sanctions policy,
// signed-webhook replay tests, processor/bank/subledger reconciliation,
// destination-change cooling-off, payout reserves, four-eyes exceptions,
// reversals rather than journal edits, tax/escheatment workflows, and counsel.
