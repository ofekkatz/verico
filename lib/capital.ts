/**
 * Verico's financing layer is intentionally compiled off.
 *
 * The long-term concept includes guaranteed, hybrid, and speculative compute
 * financing. Enabling offers before a jurisdiction-by-jurisdiction securities,
 * lending, commodities, custody, AML/KYC, tax, and bankruptcy-remoteness review
 * would turn a product prototype into an uncontrolled financial-market launch.
 */
export const CAPITAL_MARKET_ENABLED = false as const;

export type CapitalStructure = "guaranteed" | "hybrid" | "speculative";

export type ComputeFinancingTermSheet = {
  structure: CapitalStructure;
  workloadManifestHash: string;
  principalMicros: number;
  maximumLossMicros: number;
  maturityAt: string;
  returnWaterfall: string[];
  riskDisclosures: string[];
};

export function assertCapitalMarketDisabled(): never {
  throw new Error("The Verico capital market is disabled pending legal, licensing, custody, and market-surveillance gates");
}

// TODO(P0 before any financing pilot):
// 1. Obtain written counsel analysis for every buyer, provider, and financier jurisdiction.
// 2. Use a regulated broker/processor/custodian where required; never custody investor funds in application code.
// 3. Add suitability/accreditation policy, offering documents, conflicts disclosures, and beneficial-owner screening.
// 4. Add signed processor webhooks, an immutable event inbox, four-eyes approval, daily cash reconciliation,
//    concentration limits, exposure limits, suspicious-activity escalation, and circuit breakers.
// 5. Keep compute-performance evidence separate from projected financial return; a valid POMC certificate
//    proves execution evidence, not profitability or investment suitability.
