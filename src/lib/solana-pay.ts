import { Keypair, PublicKey } from "@solana/web3.js";
import QRCode from "qrcode";
import { DEMO_ONLY_DEVNET_RECIPIENTS } from "./demo-fixtures";
import {
  MEMO_V1_PROGRAM_ID,
  MEMO_V2_PROGRAM_ID,
  SPL_TOKEN_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  SolanaNetwork,
  TokenSymbol,
  formatBaseUnits,
  getTokenConfig,
} from "./tokens";

export interface SolanaPayUrlParams {
  network: SolanaNetwork;
  recipient: string;
  tokenSymbol: TokenSymbol;
  expectedBaseUnits: bigint;
  reference: string;
  label?: string;
  message?: string;
  memo?: string;
}

const DISALLOWED_PROGRAM_RECIPIENTS: ReadonlySet<string> = new Set([
  SYSTEM_PROGRAM_ID,
  SPL_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  MEMO_V1_PROGRAM_ID,
  MEMO_V2_PROGRAM_ID,
]);

/**
 * Validates whether an input string is a valid Base58 Solana PublicKey.
 */
export function isValidSolanaAddress(address: string): boolean {
  try {
    const trimmed = address.trim();
    if (trimmed.length < 32 || trimmed.length > 44) {
      return false;
    }
    new PublicKey(trimmed);
    return true;
  } catch {
    return false;
  }
}

export interface RecipientNetworkValidation {
  valid: boolean;
  normalized: string;
  reason?: string;
}

/**
 * Enforces P0-01 safety rules on merchant recipient wallets:
 * 1. Must be a valid Base58 Solana public key;
 * 2. Never allows System Program (`11111111111111111111111111111111`) or core SPL/Memo program IDs;
 * 3. Strictly blocks keyless `DEMO_ONLY_DEVNET_RECIPIENTS` on Mainnet so real funds can never be sent to demo addresses.
 */
export function validateRecipientForNetwork(
  recipient: string,
  network: SolanaNetwork
): RecipientNetworkValidation {
  const trimmed = recipient.trim();
  if (!trimmed) {
    return {
      valid: false,
      normalized: "",
      reason:
        network === "mainnet"
          ? "Enter your own Mainnet Solana recipient address."
          : "Enter a recipient Solana address.",
    };
  }

  if (!isValidSolanaAddress(trimmed)) {
    return {
      valid: false,
      normalized: trimmed,
      reason: "Invalid Base58 Solana public key.",
    };
  }

  const canonical = new PublicKey(trimmed).toBase58();

  if (DISALLOWED_PROGRAM_RECIPIENTS.has(canonical)) {
    return {
      valid: false,
      normalized: canonical,
      reason:
        "System/Program addresses (such as 11111111111111111111111111111111) cannot be used as a merchant payment recipient.",
    };
  }

  if (network === "mainnet" && DEMO_ONLY_DEVNET_RECIPIENTS.has(canonical)) {
    return {
      valid: false,
      normalized: canonical,
      reason:
        "Blocked: Keyless Devnet demo wallet cannot be used on Mainnet (funds would be permanently unrecoverable).",
    };
  }

  return {
    valid: true,
    normalized: canonical,
  };
}

/**
 * Generates an ephemeral, single-use invoice reference public key.
 * The secret key is never retained, exported, or persisted.
 */
export function generateInvoiceReference(): string {
  return Keypair.generate().publicKey.toBase58();
}

/**
 * Builds a spec-compliant Solana Pay Transfer Request URI (`solana:<recipient>?...`).
 * Enforces P0-01 network recipient safety checks before constructing the URI.
 */
export function buildSolanaPayUrl(params: SolanaPayUrlParams): string {
  const recipientCheck = validateRecipientForNetwork(
    params.recipient,
    params.network
  );
  if (!recipientCheck.valid) {
    throw new Error(
      recipientCheck.reason ?? "Invalid merchant recipient address."
    );
  }

  const recipientKey = recipientCheck.normalized;
  const referenceKey = new PublicKey(params.reference.trim()).toBase58();
  if (referenceKey === recipientKey) {
    throw new Error(
      "Invoice reference public key must be distinct from the merchant recipient address."
    );
  }

  const tokenConfig = getTokenConfig(params.network, params.tokenSymbol);

  if (params.expectedBaseUnits <= 0n) {
    throw new Error("Solana Pay amount must be greater than zero base units.");
  }

  const amountStr = formatBaseUnits(
    params.expectedBaseUnits,
    tokenConfig.decimals
  );

  const queryParts: string[] = [`amount=${encodeURIComponent(amountStr)}`];

  if (tokenConfig.mint !== "native") {
    queryParts.push(`spl-token=${encodeURIComponent(tokenConfig.mint)}`);
  }

  queryParts.push(`reference=${encodeURIComponent(referenceKey)}`);

  if (params.label && params.label.trim().length > 0) {
    queryParts.push(`label=${encodeURIComponent(params.label.trim())}`);
  }
  if (params.message && params.message.trim().length > 0) {
    queryParts.push(`message=${encodeURIComponent(params.message.trim())}`);
  }
  if (params.memo && params.memo.trim().length > 0) {
    queryParts.push(`memo=${encodeURIComponent(params.memo.trim())}`);
  }

  return `solana:${recipientKey}?${queryParts.join("&")}`;
}

/**
 * Generates a high-contrast DataURL PNG QR code for a Solana Pay URI.
 */
export async function generateSolanaPayQrDataUrl(
  solanaPayUrl: string
): Promise<string> {
  return QRCode.toDataURL(solanaPayUrl, {
    errorCorrectionLevel: "M",
    margin: 2,
    width: 280,
    color: {
      dark: "#1E1B4B",
      light: "#FFFFFF",
    },
  });
}
