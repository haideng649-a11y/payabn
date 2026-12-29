import { parseURL } from "@solana/pay";
import { describe, expect, it } from "vitest";
import { DEMO_ONLY_DEVNET_RECIPIENTS } from "../src/lib/demo-fixtures";
import {
  buildSolanaPayUrl,
  generateInvoiceReference,
  generateSolanaPayQrDataUrl,
  isValidSolanaAddress,
  validateRecipientForNetwork,
} from "../src/lib/solana-pay";
import { SYSTEM_PROGRAM_ID, TOKEN_REGISTRY } from "../src/lib/tokens";

describe("Solana Pay Transfer Request URI, QR & P0-01 Mainnet Safety Gates", () => {
  it("generates valid 32-byte Base58 ephemeral reference public keys", () => {
    const ref1 = generateInvoiceReference();
    const ref2 = generateInvoiceReference();
    expect(ref1).not.toBe(ref2);
    expect(isValidSolanaAddress(ref1)).toBe(true);
    expect(isValidSolanaAddress("not-a-valid-solana-pubkey")).toBe(false);
  });

  it("builds @solana/pay spec-compliant URLs for SOL and Token-2022 (USDG)", async () => {
    const recipient = generateInvoiceReference();
    const reference = generateInvoiceReference();

    const solUrl = buildSolanaPayUrl({
      network: "devnet",
      recipient,
      tokenSymbol: "SOL",
      expectedBaseUnits: 11_000_000n,
      reference,
      label: "Sydney Solana Studio",
      message: "TAX INVOICE INV-101",
      memo: "PAYABN:v1:INV-101:0123456789abcdef",
    });
    expect(solUrl).not.toContain("spl-token=");
    const parsedSol = parseURL(solUrl);
    expect("recipient" in parsedSol && parsedSol.recipient.toBase58()).toBe(
      recipient
    );

    const usdgUrl = buildSolanaPayUrl({
      network: "mainnet",
      recipient,
      tokenSymbol: "USDG",
      expectedBaseUnits: 65_000_000n,
      reference,
      label: "Sydney Solana Studio",
      memo: "PAYABN:v1:INV-102:fedcba9876543210",
    });
    expect(usdgUrl).toContain(
      `spl-token=${TOKEN_REGISTRY.mainnet.USDG!.mint}`
    );
    const parsedUsdg = parseURL(usdgUrl);
    expect(
      "splToken" in parsedUsdg && parsedUsdg.splToken?.toBase58()
    ).toBe(TOKEN_REGISTRY.mainnet.USDG!.mint);

    const qr = await generateSolanaPayQrDataUrl(usdgUrl);
    expect(qr.startsWith("data:image/png;base64,")).toBe(true);
  });

  it("P0-01: strictly blocks keyless DEMO_ONLY_DEVNET_RECIPIENTS on Mainnet and blocks System Program everywhere", () => {
    const demoWallet = Array.from(DEMO_ONLY_DEVNET_RECIPIENTS)[0]!;
    const reference = generateInvoiceReference();

    expect(validateRecipientForNetwork(demoWallet, "mainnet").valid).toBe(
      false
    );
    expect(
      validateRecipientForNetwork(SYSTEM_PROGRAM_ID, "mainnet").valid
    ).toBe(false);
    expect(
      validateRecipientForNetwork(SYSTEM_PROGRAM_ID, "devnet").valid
    ).toBe(false);

    expect(() =>
      buildSolanaPayUrl({
        network: "mainnet",
        recipient: demoWallet,
        tokenSymbol: "AUDD",
        expectedBaseUnits: 110_000_000n,
        reference,
      })
    ).toThrow(/Demo|Mainnet/i);

    expect(() =>
      buildSolanaPayUrl({
        network: "mainnet",
        recipient: SYSTEM_PROGRAM_ID,
        tokenSymbol: "SOL",
        expectedBaseUnits: 11_000_000n,
        reference,
      })
    ).toThrow(/System\/Program/i);
  });
});
