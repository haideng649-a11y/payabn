export type SolanaNetwork = "mainnet" | "devnet";
export type TokenSymbol = "AUDD" | "USDG" | "USDC" | "SOL";
export type TokenStandard = "native" | "spl-token" | "spl-token-2022";

export const SYSTEM_PROGRAM_ID = "11111111111111111111111111111111" as const;
export const SPL_TOKEN_PROGRAM_ID =
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" as const;
export const TOKEN_2022_PROGRAM_ID =
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb" as const;
export const MEMO_V1_PROGRAM_ID =
  "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo" as const;
export const MEMO_V2_PROGRAM_ID =
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr" as const;

export interface VerifiedTokenConfig {
  network: SolanaNetwork;
  symbol: TokenSymbol;
  name: string;
  mint: string; // "native" for SOL, Base58 Mint address for SPL / Token-2022
  programId: string;
  standard: TokenStandard;
  decimals: number;
  defaultAudToTokenRate: string;
  notes: string;
}

/**
 * On-chain verified official token registry (verified via Solana RPC getAccountInfo on 2026-12-29).
 * DO NOT modify addresses or program IDs.
 */
export const TOKEN_REGISTRY: Record<
  SolanaNetwork,
  Partial<Record<TokenSymbol, VerifiedTokenConfig>>
> = {
  mainnet: {
    AUDD: {
      network: "mainnet",
      symbol: "AUDD",
      name: "Australian Digital Dollar (AUDC)",
      mint: "AUDDttiEpCydTm7joUMbYddm72jAWXZnCpPZtDoxqBSw",
      programId: SPL_TOKEN_PROGRAM_ID,
      standard: "spl-token",
      decimals: 6,
      defaultAudToTokenRate: "1.00",
      notes: "1:1 AUD stablecoin powering Superteam Australia SOLAUDD",
    },
    USDG: {
      network: "mainnet",
      symbol: "USDG",
      name: "Global Dollar (Paxos)",
      mint: "2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH",
      programId: TOKEN_2022_PROGRAM_ID,
      standard: "spl-token-2022",
      decimals: 6,
      defaultAudToTokenRate: "0.65",
      notes: "Token-2022 standard asset used for Superteam Grants",
    },
    USDC: {
      network: "mainnet",
      symbol: "USDC",
      name: "USD Coin (Circle)",
      mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      programId: SPL_TOKEN_PROGRAM_ID,
      standard: "spl-token",
      decimals: 6,
      defaultAudToTokenRate: "0.65",
      notes: "Circle official Mainnet USDC (classic SPL Token)",
    },
    SOL: {
      network: "mainnet",
      symbol: "SOL",
      name: "Solana Native",
      mint: "native",
      programId: SYSTEM_PROGRAM_ID,
      standard: "native",
      decimals: 9,
      defaultAudToTokenRate: "0.0045",
      notes: "Native SOL settled via System Program",
    },
  },
  devnet: {
    USDG: {
      network: "devnet",
      symbol: "USDG",
      name: "Global Dollar Devnet (Paxos)",
      mint: "4F6PM96JJxngmHnZLBh9n58RH4aTVNWvDs2nuwrT5BP7",
      programId: TOKEN_2022_PROGRAM_ID,
      standard: "spl-token-2022",
      decimals: 6,
      defaultAudToTokenRate: "0.65",
      notes: "Paxos official Devnet USDG (Token-2022)",
    },
    USDC: {
      network: "devnet",
      symbol: "USDC",
      name: "USD Coin Devnet (Circle)",
      mint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
      programId: SPL_TOKEN_PROGRAM_ID,
      standard: "spl-token",
      decimals: 6,
      defaultAudToTokenRate: "0.65",
      notes: "Circle official Devnet USDC (classic SPL Token)",
    },
    SOL: {
      network: "devnet",
      symbol: "SOL",
      name: "Solana Devnet Native",
      mint: "native",
      programId: SYSTEM_PROGRAM_ID,
      standard: "native",
      decimals: 9,
      defaultAudToTokenRate: "0.0045",
      notes: "Native Devnet SOL for instant E2E on-chain verification",
    },
  },
};

export function getTokensForNetwork(
  network: SolanaNetwork
): VerifiedTokenConfig[] {
  return Object.values(TOKEN_REGISTRY[network]).filter(
    (item): item is VerifiedTokenConfig => Boolean(item)
  );
}

export function getTokenConfig(
  network: SolanaNetwork,
  symbol: TokenSymbol
): VerifiedTokenConfig {
  const token = TOKEN_REGISTRY[network][symbol];
  if (!token) {
    throw new Error(
      `Token ${symbol} is not registered on ${network} (AUDD is Mainnet-only).`
    );
  }
  return token;
}

export interface ParsedDecimalRate {
  mantissa: bigint;
  scale: number;
  normalized: string;
}

/**
 * Parses a positive decimal rate string (e.g. "0.65", "1", "0.0045") into exact BigInt rational parts.
 */
export function parseDecimalRate(rateInput: string): ParsedDecimalRate {
  const trimmed = rateInput.trim();
  if (!/^\d+(?:\.\d{1,12})?$/.test(trimmed)) {
    throw new Error(`Invalid exchange rate format: "${rateInput}"`);
  }
  const [wholePart, fracPart = ""] = trimmed.split(".");
  const cleanFrac = fracPart.replace(/0+$/, "");
  const scale = cleanFrac.length;
  const mantissa = BigInt(`${wholePart}${cleanFrac}`);
  if (mantissa <= 0n) {
    throw new Error("Exchange rate must be strictly greater than zero.");
  }
  const normalizedWhole = BigInt(wholePart).toString();
  const normalized =
    scale > 0 ? `${normalizedWhole}.${cleanFrac}` : normalizedWhole;
  return { mantissa, scale, normalized };
}

/**
 * Computes exact token base units from integer AUD cents and string decimal rate using pure BigInt arithmetic.
 * Formula: round_half_up( (totalAudCents / 100) * rate * 10^decimals )
 */
export function computeExpectedBaseUnits(
  totalAudCents: number,
  audToTokenRate: string,
  decimals: number
): bigint {
  if (!Number.isInteger(totalAudCents) || totalAudCents <= 0) {
    throw new Error("totalAudCents must be a positive integer.");
  }
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    throw new Error("Invalid token decimals.");
  }
  const { mantissa, scale } = parseDecimalRate(audToTokenRate);
  const numerator =
    BigInt(totalAudCents) * mantissa * 10n ** BigInt(decimals);
  const denominator = 100n * 10n ** BigInt(scale);
  const rounded = (numerator + denominator / 2n) / denominator;
  return rounded > 0n ? rounded : 1n;
}

/**
 * Formats integer base units (BigInt) into an exact decimal string without floating-point drift or scientific notation.
 */
export function formatBaseUnits(
  baseUnits: bigint,
  decimals: number,
  minFractionDigits = 0
): string {
  const isNegative = baseUnits < 0n;
  const absUnits = isNegative ? -baseUnits : baseUnits;
  if (decimals === 0) {
    return `${isNegative ? "-" : ""}${absUnits.toString()}`;
  }
  const divisor = 10n ** BigInt(decimals);
  const whole = absUnits / divisor;
  const fractionRaw = (absUnits % divisor).toString().padStart(decimals, "0");
  let fractionTrimmed = fractionRaw.replace(/0+$/, "");
  if (fractionTrimmed.length < minFractionDigits) {
    fractionTrimmed = fractionRaw.slice(
      0,
      Math.max(fractionTrimmed.length, minFractionDigits)
    );
  }
  const formatted =
    fractionTrimmed.length > 0
      ? `${whole.toString()}.${fractionTrimmed}`
      : whole.toString();
  return `${isNegative ? "-" : ""}${formatted}`;
}

export function getExplorerTxUrl(
  signature: string,
  network: SolanaNetwork
): string {
  const clusterQuery = network === "devnet" ? "?cluster=devnet" : "";
  return `https://explorer.solana.com/tx/${encodeURIComponent(signature)}${clusterQuery}`;
}

export function getSolscanTxUrl(
  signature: string,
  network: SolanaNetwork
): string {
  const clusterQuery = network === "devnet" ? "?cluster=devnet" : "";
  return `https://solscan.io/tx/${encodeURIComponent(signature)}${clusterQuery}`;
}
