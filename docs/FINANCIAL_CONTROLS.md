# Financial controls

Verico’s MVP accounting is a **non-cash sandbox**. It cannot accept deposits, custody funds, withdraw, pay providers, place investments, promise returns, or trade a financial instrument.

## Enforced journal controls

- Amounts are signed safe integers in USD micros; journal code uses no floating-point currency arithmetic.
- Reservation atomically debits `customer_available` and credits `customer_reserved` before a job exists.
- Accepted work debits the full reserve, returns the unused amount, credits provider payable, and credits platform revenue.
- Every application-generated transaction is checked to sum to zero before a database batch.
- Reservation, release and settlement have unique deterministic idempotency keys.
- Settlement caps measured cost at the reserved maximum and requires accepted receipt IDs plus a persisted output object.
- A disagreement does not settle. Deadline release returns the full sandbox reserve through an explicit reversing transaction.
- Provider bond, reputation and unsettled exposure are separate risk controls; a lease commitment cannot exceed the configured exposure cap.
- Outbox records form the future at-least-once integration boundary. There is currently no external event consumer.

## Capital layer

`lib/capital.ts` declares `CAPITAL_MARKET_ENABLED = false`. The dashboard exposes guaranteed, hybrid and speculative structures only as research vocabulary. POMC proves the stated execution evidence; it does not prove profitability, investment suitability, asset value, or legal classification.

## P0 gates before real money

1. Written jurisdiction-by-jurisdiction analysis covering marketplace payments, money transmission, lending, commodities, securities, custody, tax, escheatment and insolvency treatment.
2. Regulated/managed identity, sanctions, KYB/KYC, custody and payment partners where required; Verico must not collect identity documents in this application.
3. Signed raw-body webhooks, immutable event inbox, asynchronous idempotent processing and replay controls.
4. Daily three-way reconciliation among the Verico subledger, processor balance transactions, and bank/treasury statements.
5. Four-eyes approval for payout exceptions, account-destination changes, trust-tier promotion and every manual adjustment; adjustments post reversals, never mutate journal history.
6. Chargeback, fraud, proof-failure, dispute and operational reserves; payout delay beyond the challenge window.
7. Suitability/accreditation policy and offering disclosures if any financing structure is legally permitted; explicit maximum loss, conflicts, concentration and circuit-breaker controls.
8. Market surveillance for self-dealing, beneficial-owner overlap, wash demand, collusive providers, rapid enrollment-to-withdrawal and anomalous settlement.
9. Tested wind-down, bankruptcy-remoteness, customer-asset segregation and incident-notification plans.

## Temporary pricing

The mock path reserves a conservative ceiling from prompt count/input/output limits and measures accepted cost with a bounded output-size proxy. This is test instrumentation, not a price schedule. Production requires a centrally controlled tokenizer/meter, audit and retry allocation, calibrated GPU cohorts, fraud loss, processor costs, tax and published customer terms.
