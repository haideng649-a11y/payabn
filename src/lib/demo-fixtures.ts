import { VerificationStatus } from "./solana-verifier";
import { SolanaNetwork, TokenSymbol } from "./tokens";

export interface DevnetProofFixture {
  id: "verified_paid" | "underpaid" | "wrong_recipient";
  badge: string;
  title: string;
  subtitle: string;
  expectedStatus: VerificationStatus;
  network: SolanaNetwork;
  signature: string;
  explorerUrl: string;
  solscanUrl: string;
  invoiceNo: string;
  supplierName: string;
  supplierAbn: string;
  gstRegistered: boolean;
  buyerName: string;
  description: string;
  totalAudCents: number;
  gstCents: number;
  subtotalExclGstCents: number;
  tokenSymbol: TokenSymbol;
  audToTokenRate: string;
  expectedBaseUnits: string;
  actualBaseUnitsSent: string;
  recipient: string;
  actualDestination: string;
  reference: string;
  expectedMemo: string;
  issuedAtIso: string;
  expiresAtIso: string;
}

/**
 * Generated from LIVE Solana Devnet transactions by `scripts/devnet_e2e_proof.mjs`.
 * Contains ONLY public read-only blockchain identifiers — zero secret keys.
 */
export const DEVNET_PROOF_FIXTURES: readonly DevnetProofFixture[] = [
  {
    id: "verified_paid",
    badge: "VERIFIED_PAID",
    title: "Verified Paid (Exact + SHA-256 Memo)",
    subtitle: "Exact 0.011 SOL + bound reference + invoice commitment hash",
    expectedStatus: "VERIFIED_PAID",
    network: "devnet",
    signature:
      "3R9S3JDhq1MYQtZktWQYdEkQ8wLCbaBQ14m26i5gcbNmt7zQyRvJakbf4YnhufaJAbpgNaxkVDwM5LPbZWVKNgVC",
    explorerUrl:
      "https://explorer.solana.com/tx/3R9S3JDhq1MYQtZktWQYdEkQ8wLCbaBQ14m26i5gcbNmt7zQyRvJakbf4YnhufaJAbpgNaxkVDwM5LPbZWVKNgVC?cluster=devnet",
    solscanUrl:
      "https://solscan.io/tx/3R9S3JDhq1MYQtZktWQYdEkQ8wLCbaBQ14m26i5gcbNmt7zQyRvJakbf4YnhufaJAbpgNaxkVDwM5LPbZWVKNgVC?cluster=devnet",
    invoiceNo: "INV-AU-DEV-101",
    supplierName: "Sydney Solana Studio Pty Ltd (Demo)",
    supplierAbn: "59 116 151 136",
    gstRegistered: true,
    buyerName: "Melbourne Coffee Roasters Pty Ltd (Demo)",
    description: "Solana Pay POS Integration Sprint",
    totalAudCents: 11000,
    gstCents: 1000,
    subtotalExclGstCents: 10000,
    tokenSymbol: "SOL",
    audToTokenRate: "0.0001",
    expectedBaseUnits: "11000000",
    actualBaseUnitsSent: "11000000",
    recipient: "G4u5Wz3LZANJaA3WcaWYTDTQAJbNf6FfHNLhkPxxQLpo",
    actualDestination: "G4u5Wz3LZANJaA3WcaWYTDTQAJbNf6FfHNLhkPxxQLpo",
    reference: "GdEi5q8NxjVubqDF4e6tBXQ2DLGYmVAiEaeX9wA7cdmY",
    expectedMemo: "PAYABN:v1:INV-AU-DEV-101:a04ad0b2585f74a6",
    issuedAtIso: "2026-12-29T11:48:39.166Z",
    expiresAtIso: "2026-12-29T12:03:39.166Z",
  },
  {
    id: "underpaid",
    badge: "UNDERPAID",
    title: "Underpaid Anomaly (-20% Shortfall)",
    subtitle: "Sent 0.0088 SOL instead of 0.011 SOL — caught by BigInt check",
    expectedStatus: "UNDERPAID",
    network: "devnet",
    signature:
      "4NPEgbVbHxh6Z8DjBcsUniBxP5N9Pow8yCcjBHqV2d26NAB6rjQzfBehxVPQmQMuzpa5LkQ8zC1J3xzyEEzHBpLv",
    explorerUrl:
      "https://explorer.solana.com/tx/4NPEgbVbHxh6Z8DjBcsUniBxP5N9Pow8yCcjBHqV2d26NAB6rjQzfBehxVPQmQMuzpa5LkQ8zC1J3xzyEEzHBpLv?cluster=devnet",
    solscanUrl:
      "https://solscan.io/tx/4NPEgbVbHxh6Z8DjBcsUniBxP5N9Pow8yCcjBHqV2d26NAB6rjQzfBehxVPQmQMuzpa5LkQ8zC1J3xzyEEzHBpLv?cluster=devnet",
    invoiceNo: "INV-AU-DEV-102",
    supplierName: "Sydney Solana Studio Pty Ltd (Demo)",
    supplierAbn: "59 116 151 136",
    gstRegistered: true,
    buyerName: "Melbourne Coffee Roasters Pty Ltd (Demo)",
    description: "Xero BAS Reconciliation Setup",
    totalAudCents: 11000,
    gstCents: 1000,
    subtotalExclGstCents: 10000,
    tokenSymbol: "SOL",
    audToTokenRate: "0.0001",
    expectedBaseUnits: "11000000",
    actualBaseUnitsSent: "8800000",
    recipient: "G4u5Wz3LZANJaA3WcaWYTDTQAJbNf6FfHNLhkPxxQLpo",
    actualDestination: "G4u5Wz3LZANJaA3WcaWYTDTQAJbNf6FfHNLhkPxxQLpo",
    reference: "AnjwmN2qFZwgWsY7q4SMKfpi2Tqi4rT4o2J1zT1LoNk4",
    expectedMemo: "PAYABN:v1:INV-AU-DEV-102:51f19a52e3986654",
    issuedAtIso: "2026-12-29T11:48:42.316Z",
    expiresAtIso: "2026-12-29T12:03:42.316Z",
  },
  {
    id: "wrong_recipient",
    badge: "WRONG_RECIPIENT",
    title: "Wrong Recipient Spoof Attempt",
    subtitle: "Valid reference & memo attached, but diverted to wrong wallet",
    expectedStatus: "WRONG_RECIPIENT",
    network: "devnet",
    signature:
      "4MHGyG939UuRGiAwsAnw7fK19B2Xr65Ko18esgj3rDh7WA8GKqyuvRAiKfejJR6fEtE5cs3MepYrxocCk9K6abcV",
    explorerUrl:
      "https://explorer.solana.com/tx/4MHGyG939UuRGiAwsAnw7fK19B2Xr65Ko18esgj3rDh7WA8GKqyuvRAiKfejJR6fEtE5cs3MepYrxocCk9K6abcV?cluster=devnet",
    solscanUrl:
      "https://solscan.io/tx/4MHGyG939UuRGiAwsAnw7fK19B2Xr65Ko18esgj3rDh7WA8GKqyuvRAiKfejJR6fEtE5cs3MepYrxocCk9K6abcV?cluster=devnet",
    invoiceNo: "INV-AU-DEV-103",
    supplierName: "Sydney Solana Studio Pty Ltd (Demo)",
    supplierAbn: "59 116 151 136",
    gstRegistered: true,
    buyerName: "Melbourne Coffee Roasters Pty Ltd (Demo)",
    description: "Token-2022 Checkout Audit",
    totalAudCents: 11000,
    gstCents: 1000,
    subtotalExclGstCents: 10000,
    tokenSymbol: "SOL",
    audToTokenRate: "0.0001",
    expectedBaseUnits: "11000000",
    actualBaseUnitsSent: "11000000",
    recipient: "G4u5Wz3LZANJaA3WcaWYTDTQAJbNf6FfHNLhkPxxQLpo",
    actualDestination: "252qqoWdJk6uBQJaaV19eajvw12U9FbN96LvbVWbBB3L",
    reference: "E5Kqv22hgBeCVaTUYrWubfG5wok1bJETx33aYGZLWn9",
    expectedMemo: "PAYABN:v1:INV-AU-DEV-103:dd877d87aac6add5",
    issuedAtIso: "2026-12-29T11:48:45.349Z",
    expiresAtIso: "2026-12-29T12:03:45.349Z",
  },
];

/**
 * Set of keyless ephemeral Devnet demonstration addresses.
 * Strictly blocked from ever being used as a Mainnet payment recipient (P0-01).
 */
export const DEMO_ONLY_DEVNET_RECIPIENTS: ReadonlySet<string> = new Set([
  "G4u5Wz3LZANJaA3WcaWYTDTQAJbNf6FfHNLhkPxxQLpo",
  "252qqoWdJk6uBQJaaV19eajvw12U9FbN96LvbVWbBB3L",
  "6dM7R7hX9m3c4vL2pQ8wK5nJ4tY1bZ9xV3cR8fP2qW4e",
  ...DEVNET_PROOF_FIXTURES.flatMap((fx) => [
    fx.recipient,
    fx.actualDestination,
    fx.reference,
  ]),
]);
