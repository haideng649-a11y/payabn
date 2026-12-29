import { Keypair, ParsedTransactionWithMeta, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { describe, expect, it } from "vitest";
import { buildInvoiceMemo } from "../src/lib/memo";
import { verifySolanaPayment } from "../src/lib/solana-verifier";
import {
  MEMO_V2_PROGRAM_ID,
  SPL_TOKEN_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_REGISTRY,
} from "../src/lib/tokens";

function makePubkey(): string {
  return Keypair.generate().publicKey.toBase58();
}

describe("Hardened Solana Payment Verification & Adversarial Security Suite", () => {
  const payer = makePubkey();
  const merchant = makePubkey();
  const wrongMerchant = makePubkey();
  const reference = makePubkey();
  const issuedAt = "2026-12-29T09:00:00.000Z";
  const expiresAt = "2026-12-29T09:15:00.000Z";
  const validBlockTime = Math.floor(
    Date.parse("2026-12-29T09:05:00.000Z") / 1000
  );

  const solMemo = buildInvoiceMemo({
    abn: "59116151136",
    invoiceNo: "INV-SOL-01",
    totalAudCents: 11000,
    gstCents: 1000,
    tokenSymbol: "SOL",
    expectedBaseUnits: 50_000_000n,
    issuedAtIso: issuedAt,
  });

  function buildSolParsedTx(opts: {
    source?: string;
    destination?: string;
    lamports?: number;
    includeReferenceOnTransfer?: boolean;
    putReferenceOnMemoOnly?: boolean;
    memo?: string | null;
    err?: Record<string, unknown> | null;
    blockTime?: number | null;
    preBalances?: number[] | null;
    postBalances?: number[] | null;
  }): {
    tx: ParsedTransactionWithMeta;
    rawInstructionAccounts: string[][];
  } {
    const src = opts.source ?? payer;
    const dest = opts.destination ?? merchant;
    const lamports = opts.lamports ?? 50_000_000;
    const includeRef = opts.includeReferenceOnTransfer ?? true;
    const memoText = opts.memo === undefined ? solMemo : opts.memo;

    const uniqueAccountKeys = Array.from(
      new Set([
        src,
        dest,
        ...(includeRef || opts.putReferenceOnMemoOnly ? [reference] : []),
      ])
    );

    const instructions: unknown[] = [
      {
        program: "system",
        programId: new PublicKey(SYSTEM_PROGRAM_ID),
        parsed: {
          type: "transfer",
          info: {
            source: src,
            destination: dest,
            lamports,
          },
        },
      },
    ];

    const rawAccounts: string[][] = [
      includeRef ? [src, dest, reference] : [src, dest],
    ];

    if (memoText !== null) {
      instructions.push({
        program: "spl-memo",
        programId: new PublicKey(MEMO_V2_PROGRAM_ID),
        parsed: memoText,
      });
      rawAccounts.push(
        opts.putReferenceOnMemoOnly ? [src, reference] : [src]
      );
    }

    const defaultPre = uniqueAccountKeys.map((k) =>
      k === src ? 1_000_000_000 : k === dest ? 10_000_000 : 0
    );
    const defaultPost = uniqueAccountKeys.map((k) => {
      if (src === dest && k === src) return 1_000_000_000 - 5000;
      if (k === src) return 1_000_000_000 - lamports - 5000;
      if (k === dest) return 10_000_000 + lamports;
      return 0;
    });

    const tx = {
      slot: 350_000_000,
      blockTime:
        opts.blockTime === undefined ? validBlockTime : opts.blockTime,
      transaction: {
        signatures: ["5TestSignatureSolanaDevnet111111111111111111111111"],
        message: {
          accountKeys: uniqueAccountKeys.map((k, idx) => ({
            pubkey: new PublicKey(k),
            signer: idx === 0,
            writable: k === src || k === dest,
          })),
          instructions,
          recentBlockhash: "11111111111111111111111111111111",
        },
      },
      meta: {
        err: opts.err ?? null,
        fee: 5000,
        preBalances:
          opts.preBalances === null
            ? undefined
            : (opts.preBalances ?? defaultPre),
        postBalances:
          opts.postBalances === null
            ? undefined
            : (opts.postBalances ?? defaultPost),
        innerInstructions: [],
        preTokenBalances: [],
        postTokenBalances: [],
      },
    } as unknown as ParsedTransactionWithMeta;

    return { tx, rawInstructionAccounts: rawAccounts };
  }

  // ==================== BASELINE 11-STATE MATRIX ====================

  it("1. returns UNPAID when no transaction exists on-chain", () => {
    const res = verifySolanaPayment({
      expectation: {
        network: "devnet",
        recipient: merchant,
        tokenSymbol: "SOL",
        expectedBaseUnits: 50_000_000n,
        reference,
        expectedMemo: solMemo,
      },
      tx: null,
    });
    expect(res.status).toBe("UNPAID");
    expect(res.verified).toBe(false);
  });

  it("2. returns VERIFIED_PAID on exact native SOL transfer and accurately distinguishes memo-checked vs no-memo summary", () => {
    const { tx, rawInstructionAccounts } = buildSolParsedTx({});
    const withMemo = verifySolanaPayment({
      expectation: {
        network: "devnet",
        recipient: merchant,
        tokenSymbol: "SOL",
        expectedBaseUnits: 50_000_000n,
        reference,
        expectedMemo: solMemo,
        issuedAt,
        expiresAt,
      },
      tx,
      rawInstructionAccounts,
      confirmationStatus: "confirmed",
    });
    expect(withMemo.status).toBe("VERIFIED_PAID");
    expect(withMemo.verified).toBe(true);
    expect(withMemo.summary).toContain("matching SHA-256 invoice memo");

    const withoutMemoReq = verifySolanaPayment({
      expectation: {
        network: "devnet",
        recipient: merchant,
        tokenSymbol: "SOL",
        expectedBaseUnits: 50_000_000n,
        reference,
      },
      tx,
      rawInstructionAccounts,
      confirmationStatus: "confirmed",
    });
    expect(withoutMemoReq.status).toBe("VERIFIED_PAID");
    expect(withoutMemoReq.summary).toContain(
      "Memo verification not requested"
    );
    expect(withoutMemoReq.summary).not.toContain("matching SHA-256");
  });

  it("3. returns FAILED_TX when meta.err is non-null", () => {
    const { tx, rawInstructionAccounts } = buildSolParsedTx({
      err: { InstructionError: [0, "InsufficientFunds"] },
    });
    const res = verifySolanaPayment({
      expectation: {
        network: "devnet",
        recipient: merchant,
        tokenSymbol: "SOL",
        expectedBaseUnits: 50_000_000n,
        reference,
      },
      tx,
      rawInstructionAccounts,
      confirmationStatus: "confirmed",
    });
    expect(res.status).toBe("FAILED_TX");
  });

  it("4. returns NOT_FINALIZED when confirmation level is below requiredCommitment or null (Mainnet defaults to finalized)", () => {
    const { tx, rawInstructionAccounts } = buildSolParsedTx({});
    const mainnetNeedsFinalized = verifySolanaPayment({
      expectation: {
        network: "mainnet",
        recipient: merchant,
        tokenSymbol: "SOL",
        expectedBaseUnits: 50_000_000n,
        reference,
      },
      tx,
      rawInstructionAccounts,
      confirmationStatus: "confirmed",
    });
    expect(mainnetNeedsFinalized.status).toBe("NOT_FINALIZED");

    const missingStatus = verifySolanaPayment({
      expectation: {
        network: "devnet",
        recipient: merchant,
        tokenSymbol: "SOL",
        expectedBaseUnits: 50_000_000n,
        reference,
      },
      tx,
      rawInstructionAccounts,
      confirmationStatus: null,
    });
    expect(missingStatus.status).toBe("NOT_FINALIZED");
  });

  it("5. returns REFERENCE_UNBOUND when reference is attached only to Memo and NOT to the transfer instruction", () => {
    const { tx, rawInstructionAccounts } = buildSolParsedTx({
      includeReferenceOnTransfer: false,
      putReferenceOnMemoOnly: true,
    });
    const res = verifySolanaPayment({
      expectation: {
        network: "devnet",
        recipient: merchant,
        tokenSymbol: "SOL",
        expectedBaseUnits: 50_000_000n,
        reference,
        expectedMemo: solMemo,
      },
      tx,
      rawInstructionAccounts,
      confirmationStatus: "confirmed",
    });
    expect(res.status).toBe("REFERENCE_UNBOUND");
    expect(res.referenceBoundToTransfer).toBe(false);
  });

  it("6. returns WRONG_RECIPIENT when transfer carries reference but sends to wrong wallet", () => {
    const { tx, rawInstructionAccounts } = buildSolParsedTx({
      destination: wrongMerchant,
    });
    const res = verifySolanaPayment({
      expectation: {
        network: "devnet",
        recipient: merchant,
        tokenSymbol: "SOL",
        expectedBaseUnits: 50_000_000n,
        reference,
        expectedMemo: solMemo,
      },
      tx,
      rawInstructionAccounts,
      confirmationStatus: "confirmed",
    });
    expect(res.status).toBe("WRONG_RECIPIENT");
  });

  it("7. returns UNDERPAID and calculates exact BigInt shortfall", () => {
    const { tx, rawInstructionAccounts } = buildSolParsedTx({
      lamports: 40_000_000,
    });
    const res = verifySolanaPayment({
      expectation: {
        network: "devnet",
        recipient: merchant,
        tokenSymbol: "SOL",
        expectedBaseUnits: 50_000_000n,
        reference,
        expectedMemo: solMemo,
      },
      tx,
      rawInstructionAccounts,
      confirmationStatus: "confirmed",
    });
    expect(res.status).toBe("UNDERPAID");
    expect(res.deltaBaseUnits).toBe("-10000000");
  });

  it("8. returns OVERPAID and surfaces exact excess units", () => {
    const { tx, rawInstructionAccounts } = buildSolParsedTx({
      lamports: 55_000_000,
    });
    const res = verifySolanaPayment({
      expectation: {
        network: "devnet",
        recipient: merchant,
        tokenSymbol: "SOL",
        expectedBaseUnits: 50_000_000n,
        reference,
        expectedMemo: solMemo,
      },
      tx,
      rawInstructionAccounts,
      confirmationStatus: "confirmed",
    });
    expect(res.status).toBe("OVERPAID");
    expect(res.deltaBaseUnits).toBe("5000000");
  });

  it("9. returns MEMO_MISMATCH when on-chain SPL Memo hash is missing or tampered", () => {
    const { tx, rawInstructionAccounts } = buildSolParsedTx({
      memo: "PAYABN:v1:INV-SOL-01:deadbeefdeadbeef",
    });
    const res = verifySolanaPayment({
      expectation: {
        network: "devnet",
        recipient: merchant,
        tokenSymbol: "SOL",
        expectedBaseUnits: 50_000_000n,
        reference,
        expectedMemo: solMemo,
      },
      tx,
      rawInstructionAccounts,
      confirmationStatus: "confirmed",
    });
    expect(res.status).toBe("MEMO_MISMATCH");
  });

  it("10. returns EXPIRED when blockTime lands after the 15-minute FX quote lock", () => {
    const lateBlockTime = Math.floor(
      Date.parse("2026-12-29T09:20:01.000Z") / 1000
    );
    const { tx, rawInstructionAccounts } = buildSolParsedTx({
      blockTime: lateBlockTime,
    });
    const res = verifySolanaPayment({
      expectation: {
        network: "devnet",
        recipient: merchant,
        tokenSymbol: "SOL",
        expectedBaseUnits: 50_000_000n,
        reference,
        expectedMemo: solMemo,
        expiresAt,
      },
      tx,
      rawInstructionAccounts,
      confirmationStatus: "confirmed",
    });
    expect(res.status).toBe("EXPIRED");
    expect(res.expired).toBe(true);
  });

  it("11. verifies Classic SPL Token (Mainnet AUDD) AND Token-2022 (Devnet USDG) and catches WRONG_MINT", () => {
    const auddToken = TOKEN_REGISTRY.mainnet.AUDD!;
    const payerAuddAta = getAssociatedTokenAddressSync(
      new PublicKey(auddToken.mint),
      new PublicKey(payer),
      true,
      new PublicKey(SPL_TOKEN_PROGRAM_ID)
    ).toBase58();
    const merchantAuddAta = getAssociatedTokenAddressSync(
      new PublicKey(auddToken.mint),
      new PublicKey(merchant),
      true,
      new PublicKey(SPL_TOKEN_PROGRAM_ID)
    ).toBase58();

    const auddMemo = buildInvoiceMemo({
      abn: "59116151136",
      invoiceNo: "INV-AUDD-110",
      totalAudCents: 11000,
      gstCents: 1000,
      tokenSymbol: "AUDD",
      expectedBaseUnits: 110_000_000n,
      issuedAtIso: issuedAt,
    });

    const auddTx = {
      slot: 350_100_000,
      blockTime: validBlockTime,
      transaction: {
        signatures: ["5TestSignatureAuddMainnet111111111111111111111111"],
        message: {
          accountKeys: [
            payer,
            payerAuddAta,
            merchantAuddAta,
            auddToken.mint,
            reference,
          ].map((k, idx) => ({
            pubkey: new PublicKey(k),
            signer: idx === 0,
            writable: idx < 3,
          })),
          instructions: [
            {
              program: "spl-token",
              programId: new PublicKey(SPL_TOKEN_PROGRAM_ID),
              parsed: {
                type: "transferChecked",
                info: {
                  source: payerAuddAta,
                  mint: auddToken.mint,
                  destination: merchantAuddAta,
                  multisigAuthority: payer,
                  signers: [reference],
                  tokenAmount: {
                    amount: "110000000",
                    decimals: 6,
                    uiAmountString: "110",
                  },
                },
              },
            },
            {
              program: "spl-memo",
              programId: new PublicKey(MEMO_V2_PROGRAM_ID),
              parsed: auddMemo,
            },
          ],
          recentBlockhash: "11111111111111111111111111111111",
        },
      },
      meta: {
        err: null,
        fee: 5000,
        preBalances: [100_000_000, 2039280, 2039280, 1_000_000, 0],
        postBalances: [99_995_000, 2039280, 2039280, 1_000_000, 0],
        innerInstructions: [],
        preTokenBalances: [
          {
            accountIndex: 2,
            mint: auddToken.mint,
            owner: merchant,
            programId: SPL_TOKEN_PROGRAM_ID,
            uiTokenAmount: {
              amount: "0",
              decimals: 6,
              uiAmount: 0,
              uiAmountString: "0",
            },
          },
        ],
        postTokenBalances: [
          {
            accountIndex: 2,
            mint: auddToken.mint,
            owner: merchant,
            programId: SPL_TOKEN_PROGRAM_ID,
            uiTokenAmount: {
              amount: "110000000",
              decimals: 6,
              uiAmount: 110,
              uiAmountString: "110",
            },
          },
        ],
      },
    } as unknown as ParsedTransactionWithMeta;

    const auddRawAccounts = [
      [payerAuddAta, auddToken.mint, merchantAuddAta, payer, reference],
      [payer],
    ];

    const auddReport = verifySolanaPayment({
      expectation: {
        network: "mainnet",
        recipient: merchant,
        tokenSymbol: "AUDD",
        expectedBaseUnits: 110_000_000n,
        reference,
        expectedMemo: auddMemo,
        expiresAt,
      },
      tx: auddTx,
      rawInstructionAccounts: auddRawAccounts,
      confirmationStatus: "finalized",
    });
    expect(auddReport.status).toBe("VERIFIED_PAID");
    expect(auddReport.tokenStandard).toBe("spl-token");

    // P0-04: Omitting rawInstructionAccounts on SPL transfer MUST fail-closed by default (no requireRaw flag needed!)
    const auddMissingRaw = verifySolanaPayment({
      expectation: {
        network: "mainnet",
        recipient: merchant,
        tokenSymbol: "AUDD",
        expectedBaseUnits: 110_000_000n,
        reference,
        expectedMemo: auddMemo,
        expiresAt,
      },
      tx: auddTx,
      confirmationStatus: "finalized",
    });
    expect(auddMissingRaw.verified).toBe(false);
    expect(auddMissingRaw.status).toBe("REFERENCE_UNBOUND");

    const wrongMintReport = verifySolanaPayment({
      expectation: {
        network: "mainnet",
        recipient: merchant,
        tokenSymbol: "USDG",
        expectedBaseUnits: 110_000_000n,
        reference,
      },
      tx: auddTx,
      rawInstructionAccounts: auddRawAccounts,
      confirmationStatus: "finalized",
    });
    expect(wrongMintReport.status).toBe("WRONG_MINT");
  });

  // ==================== P0 ADVERSARIAL SECURITY REGRESSION SUITE ====================

  it("P0-02(a): rejects SOL self-transfer (source === destination)", () => {
    const { tx, rawInstructionAccounts } = buildSolParsedTx({
      source: merchant,
      destination: merchant,
      lamports: 50_000_000,
    });
    const res = verifySolanaPayment({
      expectation: {
        network: "devnet",
        recipient: merchant,
        tokenSymbol: "SOL",
        expectedBaseUnits: 50_000_000n,
        reference,
      },
      tx,
      rawInstructionAccounts,
      confirmationStatus: "confirmed",
    });
    expect(res.verified).toBe(false);
    expect(res.status).not.toBe("VERIFIED_PAID");
    expect(res.status).toBe("INSUFFICIENT_EVIDENCE");
  });

  it("P0-02(b): rejects SPL self-transfer (source ATA === destination ATA)", () => {
    const usdc = TOKEN_REGISTRY.devnet.USDC!;
    const merchantAta = getAssociatedTokenAddressSync(
      new PublicKey(usdc.mint),
      new PublicKey(merchant),
      true,
      new PublicKey(SPL_TOKEN_PROGRAM_ID)
    ).toBase58();

    const selfSplTx = {
      slot: 350_300_000,
      blockTime: validBlockTime,
      transaction: {
        signatures: ["5SelfSplTransferSig111111111111111111111111111111"],
        message: {
          accountKeys: [merchant, merchantAta, usdc.mint, reference].map(
            (k, idx) => ({
              pubkey: new PublicKey(k),
              signer: idx === 0,
              writable: idx < 2,
            })
          ),
          instructions: [
            {
              program: "spl-token",
              programId: new PublicKey(SPL_TOKEN_PROGRAM_ID),
              parsed: {
                type: "transferChecked",
                info: {
                  source: merchantAta,
                  mint: usdc.mint,
                  destination: merchantAta,
                  multisigAuthority: merchant,
                  signers: [reference],
                  tokenAmount: {
                    amount: "50000000",
                    decimals: 6,
                    uiAmountString: "50",
                  },
                },
              },
            },
          ],
          recentBlockhash: "11111111111111111111111111111111",
        },
      },
      meta: {
        err: null,
        fee: 5000,
        preBalances: [100_000_000, 2039280, 1_000_000, 0],
        postBalances: [99_995_000, 2039280, 1_000_000, 0],
        innerInstructions: [],
        preTokenBalances: [
          {
            accountIndex: 1,
            mint: usdc.mint,
            owner: merchant,
            programId: SPL_TOKEN_PROGRAM_ID,
            uiTokenAmount: {
              amount: "50000000",
              decimals: 6,
              uiAmount: 50,
              uiAmountString: "50",
            },
          },
        ],
        postTokenBalances: [
          {
            accountIndex: 1,
            mint: usdc.mint,
            owner: merchant,
            programId: SPL_TOKEN_PROGRAM_ID,
            uiTokenAmount: {
              amount: "50000000",
              decimals: 6,
              uiAmount: 50,
              uiAmountString: "50",
            },
          },
        ],
      },
    } as unknown as ParsedTransactionWithMeta;

    const res = verifySolanaPayment({
      expectation: {
        network: "devnet",
        recipient: merchant,
        tokenSymbol: "USDC",
        expectedBaseUnits: 50_000_000n,
        reference,
      },
      tx: selfSplTx,
      rawInstructionAccounts: [
        [merchantAta, usdc.mint, merchantAta, merchant, reference],
      ],
      confirmationStatus: "confirmed",
    });
    expect(res.verified).toBe(false);
    expect(res.status).toBe("INSUFFICIENT_EVIDENCE");
  });

  it("P0-02(c): counts destination account net balance delta ONLY ONCE across multiple transfer instructions", () => {
    // Attacker sends two 30M lamport instructions in the same tx, but merchant balance only increased by 30M net (e.g. 30M drained out elsewhere)
    const tx = {
      slot: 350_400_000,
      blockTime: validBlockTime,
      transaction: {
        signatures: ["5DoubleCountAttemptSig111111111111111111111111111"],
        message: {
          accountKeys: [payer, merchant, reference].map((k, idx) => ({
            pubkey: new PublicKey(k),
            signer: idx === 0,
            writable: idx < 2,
          })),
          instructions: [
            {
              program: "system",
              programId: new PublicKey(SYSTEM_PROGRAM_ID),
              parsed: {
                type: "transfer",
                info: { source: payer, destination: merchant, lamports: 30_000_000 },
              },
            },
            {
              program: "system",
              programId: new PublicKey(SYSTEM_PROGRAM_ID),
              parsed: {
                type: "transfer",
                info: { source: payer, destination: merchant, lamports: 30_000_000 },
              },
            },
          ],
          recentBlockhash: "11111111111111111111111111111111",
        },
      },
      meta: {
        err: null,
        fee: 5000,
        preBalances: [1_000_000_000, 10_000_000, 0],
        // Net merchant gain is ONLY +30,000,000 (not +60,000,000!)
        postBalances: [969_995_000, 40_000_000, 0],
        innerInstructions: [],
        preTokenBalances: [],
        postTokenBalances: [],
      },
    } as unknown as ParsedTransactionWithMeta;

    const res = verifySolanaPayment({
      expectation: {
        network: "devnet",
        recipient: merchant,
        tokenSymbol: "SOL",
        expectedBaseUnits: 50_000_000n,
        reference,
      },
      tx,
      rawInstructionAccounts: [
        [payer, merchant, reference],
        [payer, merchant, reference],
      ],
      confirmationStatus: "confirmed",
    });

    expect(res.verified).toBe(false);
    expect(res.status).toBe("UNDERPAID");
    expect(res.actualBaseUnits).toBe("30000000");
    expect(res.deltaBaseUnits).toBe("-20000000");
  });

  it("P0-02(d): rejects transaction when merchant net balance decreased (post < pre)", () => {
    const { tx, rawInstructionAccounts } = buildSolParsedTx({
      lamports: 50_000_000,
      preBalances: [1_000_000_000, 80_000_000, 0],
      postBalances: [1_020_000_000, 50_000_000, 0], // Merchant lost 30M net!
    });

    const res = verifySolanaPayment({
      expectation: {
        network: "devnet",
        recipient: merchant,
        tokenSymbol: "SOL",
        expectedBaseUnits: 50_000_000n,
        reference,
      },
      tx,
      rawInstructionAccounts,
      confirmationStatus: "confirmed",
    });

    expect(res.verified).toBe(false);
    expect(res.status).toBe("INSUFFICIENT_EVIDENCE");
    expect(res.actualBaseUnits).toBe("0");
  });

  it("P0-02(e) & (f): handles Token-2022 transferCheckedWithFee and flags UNDERPAID when transfer fee reduces net receipt below quote", () => {
    const devnetUsdg = TOKEN_REGISTRY.devnet.USDG!;
    const payerUsdgAta = getAssociatedTokenAddressSync(
      new PublicKey(devnetUsdg.mint),
      new PublicKey(payer),
      true,
      new PublicKey(TOKEN_2022_PROGRAM_ID)
    ).toBase58();
    const merchantUsdgAta = getAssociatedTokenAddressSync(
      new PublicKey(devnetUsdg.mint),
      new PublicKey(merchant),
      true,
      new PublicKey(TOKEN_2022_PROGRAM_ID)
    ).toBase58();

    const makeFeeTx = (grossStr: string, postMerchantStr: string) =>
      ({
        slot: 350_500_000,
        blockTime: validBlockTime,
        transaction: {
          signatures: ["5Token2022WithFeeSig1111111111111111111111111111"],
          message: {
            accountKeys: [
              payer,
              payerUsdgAta,
              merchantUsdgAta,
              devnetUsdg.mint,
              reference,
            ].map((k, idx) => ({
              pubkey: new PublicKey(k),
              signer: idx === 0,
              writable: idx < 3,
            })),
            instructions: [
              {
                program: "spl-token-2022",
                programId: new PublicKey(TOKEN_2022_PROGRAM_ID),
                parsed: {
                  type: "transferCheckedWithFee",
                  info: {
                    source: payerUsdgAta,
                    mint: devnetUsdg.mint,
                    destination: merchantUsdgAta,
                    multisigAuthority: payer,
                    signers: [reference],
                    tokenAmount: {
                      amount: grossStr,
                      decimals: 6,
                      uiAmountString: "65",
                    },
                    feeAmount: {
                      amount: "650000",
                      decimals: 6,
                      uiAmountString: "0.65",
                    },
                  },
                },
              },
            ],
            recentBlockhash: "11111111111111111111111111111111",
          },
        },
        meta: {
          err: null,
          fee: 5000,
          preBalances: [100_000_000, 2074080, 2074080, 1_000_000, 0],
          postBalances: [99_995_000, 2074080, 2074080, 1_000_000, 0],
          innerInstructions: [],
          preTokenBalances: [
            {
              accountIndex: 2,
              mint: devnetUsdg.mint,
              owner: merchant,
              programId: TOKEN_2022_PROGRAM_ID,
              uiTokenAmount: {
                amount: "0",
                decimals: 6,
                uiAmount: 0,
                uiAmountString: "0",
              },
            },
          ],
          postTokenBalances: [
            {
              accountIndex: 2,
              mint: devnetUsdg.mint,
              owner: merchant,
              programId: TOKEN_2022_PROGRAM_ID,
              uiTokenAmount: {
                amount: postMerchantStr,
                decimals: 6,
                uiAmount: 64.35,
                uiAmountString: "64.35",
              },
            },
          ],
        },
      }) as unknown as ParsedTransactionWithMeta;

    const feeRawAccounts = [
      [payerUsdgAta, devnetUsdg.mint, merchantUsdgAta, payer, reference],
    ];

    // Gross = 65.00 USDG, but 1% fee leaves net 64.35 USDG -> UNDERPAID!
    const shortAfterFee = verifySolanaPayment({
      expectation: {
        network: "devnet",
        recipient: merchant,
        tokenSymbol: "USDG",
        expectedBaseUnits: 65_000_000n,
        reference,
      },
      tx: makeFeeTx("65000000", "64350000"),
      rawInstructionAccounts: feeRawAccounts,
      confirmationStatus: "confirmed",
    });
    expect(shortAfterFee.status).toBe("UNDERPAID");
    expect(shortAfterFee.actualBaseUnits).toBe("64350000");
    expect(shortAfterFee.deltaBaseUnits).toBe("-650000");

    // Sender grossed up to cover fee so merchant netted exact 65.00 USDG -> VERIFIED_PAID!
    const exactNetAfterFee = verifySolanaPayment({
      expectation: {
        network: "devnet",
        recipient: merchant,
        tokenSymbol: "USDG",
        expectedBaseUnits: 65_000_000n,
        reference,
      },
      tx: makeFeeTx("65656566", "65000000"),
      rawInstructionAccounts: feeRawAccounts,
      confirmationStatus: "confirmed",
    });
    expect(exactNetAfterFee.status).toBe("VERIFIED_PAID");

    // P0-04: Omitting rawInstructionAccounts on Token-2022 transferCheckedWithFee fails closed by default
    const missingRawToken2022 = verifySolanaPayment({
      expectation: {
        network: "devnet",
        recipient: merchant,
        tokenSymbol: "USDG",
        expectedBaseUnits: 65_000_000n,
        reference,
      },
      tx: makeFeeTx("65656566", "65000000"),
      confirmationStatus: "confirmed",
    });
    expect(missingRawToken2022.verified).toBe(false);
    expect(missingRawToken2022.status).toBe("REFERENCE_UNBOUND");
  });

  it("P0-02(f2): rejects missing preTokenBalances without ATA creation proof, and accepts when top-level ATA createIdempotent proves new account", () => {
    const devnetUsdg = TOKEN_REGISTRY.devnet.USDG!;
    const payerAta = getAssociatedTokenAddressSync(
      new PublicKey(devnetUsdg.mint),
      new PublicKey(payer),
      true,
      new PublicKey(TOKEN_2022_PROGRAM_ID)
    ).toBase58();
    const merchantAta = getAssociatedTokenAddressSync(
      new PublicKey(devnetUsdg.mint),
      new PublicKey(merchant),
      true,
      new PublicKey(TOKEN_2022_PROGRAM_ID)
    ).toBase58();

    const makeNoPreTx = (includeAtaCreate: boolean, preExistingAta = false) => {
      const instructions: unknown[] = [];
      const rawAccounts: string[][] = [];
      if (includeAtaCreate) {
        instructions.push({
          program: "spl-associated-token-account",
          programId: new PublicKey(
            "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
          ),
          parsed: {
            type: "createIdempotent",
            info: {
              account: merchantAta,
              mint: devnetUsdg.mint,
              source: payer,
              wallet: merchant,
            },
          },
        });
        rawAccounts.push([payer, merchantAta, merchant, devnetUsdg.mint]);
      }
      instructions.push({
        program: "spl-token-2022",
        programId: new PublicKey(TOKEN_2022_PROGRAM_ID),
        parsed: {
          type: "transferChecked",
          info: {
            source: payerAta,
            mint: devnetUsdg.mint,
            destination: merchantAta,
            multisigAuthority: payer,
            signers: [reference],
            tokenAmount: {
              amount: "65000000",
              decimals: 6,
              uiAmountString: "65",
            },
          },
        },
      });
      rawAccounts.push([payerAta, devnetUsdg.mint, merchantAta, payer, reference]);

      const tx = {
        slot: 350_550_000,
        blockTime: validBlockTime,
        transaction: {
          signatures: ["5NoPreBalProofSig111111111111111111111111111111"],
          message: {
            accountKeys: [
              payer,
              payerAta,
              merchantAta,
              devnetUsdg.mint,
              reference,
            ].map((k, idx) => ({
              pubkey: new PublicKey(k),
              signer: idx === 0,
              writable: idx < 3,
            })),
            instructions,
            recentBlockhash: "11111111111111111111111111111111",
          },
        },
        meta: {
          err: null,
          fee: 5000,
          preBalances: [
            100_000_000,
            2074080,
            preExistingAta ? 2074080 : 0,
            1_000_000,
            0,
          ],
          postBalances: [
            preExistingAta ? 99_995_000 : 97_920_920,
            2074080,
            2074080,
            1_000_000,
            0,
          ],
          innerInstructions: [],
          preTokenBalances: [], // Destination entry omitted!
          postTokenBalances: [
            {
              accountIndex: 2,
              mint: devnetUsdg.mint,
              owner: merchant,
              programId: TOKEN_2022_PROGRAM_ID,
              uiTokenAmount: {
                amount: "65000000",
                decimals: 6,
                uiAmount: 65,
                uiAmountString: "65",
              },
            },
          ],
        },
      } as unknown as ParsedTransactionWithMeta;

      return { tx, rawAccounts };
    };

    const withoutCreate = makeNoPreTx(false, false);
    const rejected = verifySolanaPayment({
      expectation: {
        network: "devnet",
        recipient: merchant,
        tokenSymbol: "USDG",
        expectedBaseUnits: 65_000_000n,
        reference,
      },
      tx: withoutCreate.tx,
      rawInstructionAccounts: withoutCreate.rawAccounts,
      confirmationStatus: "confirmed",
    });
    expect(rejected.verified).toBe(false);
    expect(rejected.status).toBe("INSUFFICIENT_EVIDENCE");

    // Pre-existing ATA (preBalances > 0) with createIdempotent + missing preTokenBalances MUST ALSO FAIL CLOSED!
    const preExistingWithIdempotent = makeNoPreTx(true, true);
    const rejectedPreExisting = verifySolanaPayment({
      expectation: {
        network: "devnet",
        recipient: merchant,
        tokenSymbol: "USDG",
        expectedBaseUnits: 65_000_000n,
        reference,
      },
      tx: preExistingWithIdempotent.tx,
      rawInstructionAccounts: preExistingWithIdempotent.rawAccounts,
      confirmationStatus: "confirmed",
    });
    expect(rejectedPreExisting.verified).toBe(false);
    expect(rejectedPreExisting.status).toBe("INSUFFICIENT_EVIDENCE");

    // Newly created ATA (createIdempotent AND preBalances === 0 -> postBalances > 0) passes
    const withFreshCreate = makeNoPreTx(true, false);
    const accepted = verifySolanaPayment({
      expectation: {
        network: "devnet",
        recipient: merchant,
        tokenSymbol: "USDG",
        expectedBaseUnits: 65_000_000n,
        reference,
      },
      tx: withFreshCreate.tx,
      rawInstructionAccounts: withFreshCreate.rawAccounts,
      confirmationStatus: "confirmed",
    });
    expect(accepted.verified).toBe(true);
    expect(accepted.status).toBe("VERIFIED_PAID");
  });

  it("P0-02(g): fails closed (INSUFFICIENT_EVIDENCE) when pre/postTokenBalances or SOL pre/postBalances are missing", () => {
    const { tx: solNoBals, rawInstructionAccounts } = buildSolParsedTx({
      preBalances: null,
      postBalances: null,
    });
    const solRes = verifySolanaPayment({
      expectation: {
        network: "devnet",
        recipient: merchant,
        tokenSymbol: "SOL",
        expectedBaseUnits: 50_000_000n,
        reference,
      },
      tx: solNoBals,
      rawInstructionAccounts,
      confirmationStatus: "confirmed",
    });
    expect(solRes.verified).toBe(false);
    expect(solRes.status).toBe("INSUFFICIENT_EVIDENCE");

    const devnetUsdg = TOKEN_REGISTRY.devnet.USDG!;
    const payerAta = getAssociatedTokenAddressSync(
      new PublicKey(devnetUsdg.mint),
      new PublicKey(payer),
      true,
      new PublicKey(TOKEN_2022_PROGRAM_ID)
    ).toBase58();
    const merchantAta = getAssociatedTokenAddressSync(
      new PublicKey(devnetUsdg.mint),
      new PublicKey(merchant),
      true,
      new PublicKey(TOKEN_2022_PROGRAM_ID)
    ).toBase58();

    const missingTokenMetaTx = {
      slot: 350_600_000,
      blockTime: validBlockTime,
      transaction: {
        signatures: ["5MissingTokenBalsSig111111111111111111111111111"],
        message: {
          accountKeys: [
            payer,
            payerAta,
            merchantAta,
            devnetUsdg.mint,
            reference,
          ].map((k, idx) => ({
            pubkey: new PublicKey(k),
            signer: idx === 0,
            writable: idx < 3,
          })),
          instructions: [
            {
              program: "spl-token-2022",
              programId: new PublicKey(TOKEN_2022_PROGRAM_ID),
              parsed: {
                type: "transferChecked",
                info: {
                  source: payerAta,
                  mint: devnetUsdg.mint,
                  destination: merchantAta,
                  multisigAuthority: payer,
                  signers: [reference],
                  tokenAmount: {
                    amount: "65000000",
                    decimals: 6,
                    uiAmountString: "65",
                  },
                },
              },
            },
          ],
          recentBlockhash: "11111111111111111111111111111111",
        },
      },
      meta: {
        err: null,
        fee: 5000,
        preBalances: [100_000_000, 2074080, 2074080, 1_000_000, 0],
        postBalances: [99_995_000, 2074080, 2074080, 1_000_000, 0],
        innerInstructions: [],
        preTokenBalances: undefined,
        postTokenBalances: undefined,
      },
    } as unknown as ParsedTransactionWithMeta;

    const splRes = verifySolanaPayment({
      expectation: {
        network: "devnet",
        recipient: merchant,
        tokenSymbol: "USDG",
        expectedBaseUnits: 65_000_000n,
        reference,
      },
      tx: missingTokenMetaTx,
      rawInstructionAccounts: [
        [payerAta, devnetUsdg.mint, merchantAta, payer, reference],
      ],
      confirmationStatus: "confirmed",
    });
    expect(splRes.verified).toBe(false);
    expect(splRes.status).toBe("INSUFFICIENT_EVIDENCE");
  });

  it("P0-02(h): rejects ATA owner mismatch as WRONG_RECIPIENT even when destination address equals canonical ATA", () => {
    const usdc = TOKEN_REGISTRY.devnet.USDC!;
    const payerAta = getAssociatedTokenAddressSync(
      new PublicKey(usdc.mint),
      new PublicKey(payer),
      true,
      new PublicKey(SPL_TOKEN_PROGRAM_ID)
    ).toBase58();
    const merchantCanonicalAta = getAssociatedTokenAddressSync(
      new PublicKey(usdc.mint),
      new PublicKey(merchant),
      true,
      new PublicKey(SPL_TOKEN_PROGRAM_ID)
    ).toBase58();

    const hijackedOwnerTx = {
      slot: 350_700_000,
      blockTime: validBlockTime,
      transaction: {
        signatures: ["5HijackedAtaOwnerSig111111111111111111111111111"],
        message: {
          accountKeys: [
            payer,
            payerAta,
            merchantCanonicalAta,
            usdc.mint,
            reference,
          ].map((k, idx) => ({
            pubkey: new PublicKey(k),
            signer: idx === 0,
            writable: idx < 3,
          })),
          instructions: [
            {
              program: "spl-token",
              programId: new PublicKey(SPL_TOKEN_PROGRAM_ID),
              parsed: {
                type: "transferChecked",
                info: {
                  source: payerAta,
                  mint: usdc.mint,
                  destination: merchantCanonicalAta,
                  multisigAuthority: payer,
                  signers: [reference],
                  tokenAmount: {
                    amount: "50000000",
                    decimals: 6,
                    uiAmountString: "50",
                  },
                },
              },
            },
          ],
          recentBlockhash: "11111111111111111111111111111111",
        },
      },
      meta: {
        err: null,
        fee: 5000,
        preBalances: [100_000_000, 2039280, 2039280, 1_000_000, 0],
        postBalances: [99_995_000, 2039280, 2039280, 1_000_000, 0],
        innerInstructions: [],
        preTokenBalances: [
          {
            accountIndex: 2,
            mint: usdc.mint,
            owner: wrongMerchant, // Reassigned owner!
            programId: SPL_TOKEN_PROGRAM_ID,
            uiTokenAmount: {
              amount: "0",
              decimals: 6,
              uiAmount: 0,
              uiAmountString: "0",
            },
          },
        ],
        postTokenBalances: [
          {
            accountIndex: 2,
            mint: usdc.mint,
            owner: wrongMerchant, // Reassigned owner!
            programId: SPL_TOKEN_PROGRAM_ID,
            uiTokenAmount: {
              amount: "50000000",
              decimals: 6,
              uiAmount: 50,
              uiAmountString: "50",
            },
          },
        ],
      },
    } as unknown as ParsedTransactionWithMeta;

    const res = verifySolanaPayment({
      expectation: {
        network: "devnet",
        recipient: merchant,
        tokenSymbol: "USDC",
        expectedBaseUnits: 50_000_000n,
        reference,
      },
      tx: hijackedOwnerTx,
      rawInstructionAccounts: [
        [payerAta, usdc.mint, merchantCanonicalAta, payer, reference],
      ],
      confirmationStatus: "confirmed",
    });
    expect(res.verified).toBe(false);
    expect(res.status).toBe("WRONG_RECIPIENT");
  });

  it("P0-03: rejects CPI inner transfer even when parent top-level instruction carries reference", () => {
    const dummyWrapperProgram = makePubkey();
    const cpiTx = {
      slot: 350_800_000,
      blockTime: validBlockTime,
      transaction: {
        signatures: ["5CpiSpoofAttemptSig1111111111111111111111111111"],
        message: {
          accountKeys: [payer, merchant, reference, dummyWrapperProgram].map(
            (k, idx) => ({
              pubkey: new PublicKey(k),
              signer: idx === 0,
              writable: idx < 2,
            })
          ),
          instructions: [
            {
              programId: new PublicKey(dummyWrapperProgram),
              accounts: [
                new PublicKey(payer),
                new PublicKey(merchant),
                new PublicKey(reference),
              ],
              data: "3Bxs411Dtc7pkFQj",
            },
          ],
          recentBlockhash: "11111111111111111111111111111111",
        },
      },
      meta: {
        err: null,
        fee: 5000,
        preBalances: [1_000_000_000, 10_000_000, 0, 1_000_000],
        postBalances: [949_995_000, 60_000_000, 0, 1_000_000],
        innerInstructions: [
          {
            index: 0,
            instructions: [
              {
                program: "system",
                programId: new PublicKey(SYSTEM_PROGRAM_ID),
                parsed: {
                  type: "transfer",
                  info: {
                    source: payer,
                    destination: merchant,
                    lamports: 50_000_000,
                  },
                },
              },
            ],
          },
        ],
        preTokenBalances: [],
        postTokenBalances: [],
      },
    } as unknown as ParsedTransactionWithMeta;

    const res = verifySolanaPayment({
      expectation: {
        network: "devnet",
        recipient: merchant,
        tokenSymbol: "SOL",
        expectedBaseUnits: 50_000_000n,
        reference,
      },
      tx: cpiTx,
      rawInstructionAccounts: [[payer, merchant, reference]],
      confirmationStatus: "confirmed",
    });

    expect(res.verified).toBe(false);
    expect(res.status).toBe("REFERENCE_UNBOUND");
    expect(res.summary).toContain("CPI");
  });

  it("P0-04(a): fails closed (REFERENCE_UNBOUND) when rawInstructionAccounts is undefined (simulating rawTx === null)", () => {
    const { tx } = buildSolParsedTx({ includeReferenceOnTransfer: true });
    // Even though `reference` is inside `tx.transaction.message.accountKeys`, omitting rawInstructionAccounts MUST NOT pass!
    const res = verifySolanaPayment({
      expectation: {
        network: "devnet",
        recipient: merchant,
        tokenSymbol: "SOL",
        expectedBaseUnits: 50_000_000n,
        reference,
      },
      tx,
      rawInstructionAccounts: undefined,
      confirmationStatus: "confirmed",
    });

    expect(res.verified).toBe(false);
    expect(res.status).toBe("REFERENCE_UNBOUND");
    expect(res.summary).toContain("fail-closed");
  });

  it("P0-04(b): rejects reference colliding with source or destination account", () => {
    const { tx } = buildSolParsedTx({});
    // Reference equal to payer (`source`)
    const collideSource = verifySolanaPayment({
      expectation: {
        network: "devnet",
        recipient: merchant,
        tokenSymbol: "SOL",
        expectedBaseUnits: 50_000_000n,
        reference: payer,
      },
      tx,
      rawInstructionAccounts: [[payer, merchant, payer]],
      confirmationStatus: "confirmed",
    });
    expect(collideSource.verified).toBe(false);
    expect(collideSource.status).toBe("REFERENCE_UNBOUND");

    // Reference equal to merchant (`destination`)
    const collideDest = verifySolanaPayment({
      expectation: {
        network: "devnet",
        recipient: merchant,
        tokenSymbol: "SOL",
        expectedBaseUnits: 50_000_000n,
        reference: merchant,
      },
      tx,
      rawInstructionAccounts: [[payer, merchant, merchant]],
      confirmationStatus: "confirmed",
    });
    expect(collideDest.verified).toBe(false);
    expect(collideDest.status).toBe("REFERENCE_UNBOUND");
  });

  it("P0-05: rejects blockTime === null when expiresAt is configured, and rejects historical tx predating issuedAt", () => {
    const { tx: nullBlockTimeTx, rawInstructionAccounts } = buildSolParsedTx({
      blockTime: null,
    });
    const nullBtRes = verifySolanaPayment({
      expectation: {
        network: "devnet",
        recipient: merchant,
        tokenSymbol: "SOL",
        expectedBaseUnits: 50_000_000n,
        reference,
        expectedMemo: solMemo,
        expiresAt,
      },
      tx: nullBlockTimeTx,
      rawInstructionAccounts,
      confirmationStatus: "confirmed",
    });
    expect(nullBtRes.verified).toBe(false);
    expect(nullBtRes.status).toBe("INSUFFICIENT_EVIDENCE");
    expect(
      nullBtRes.checks.find((c) => c.id === "quote_expiry")?.passed
    ).toBe(false);

    // Historical transaction settled 60 seconds BEFORE invoice issuedAt
    const oldBlockTime =
      Math.floor(Date.parse(issuedAt) / 1000) - 60;
    const { tx: preIssuedTx, rawInstructionAccounts: oldRaw } =
      buildSolParsedTx({
        blockTime: oldBlockTime,
      });
    const replayRes = verifySolanaPayment({
      expectation: {
        network: "devnet",
        recipient: merchant,
        tokenSymbol: "SOL",
        expectedBaseUnits: 50_000_000n,
        reference,
        expectedMemo: solMemo,
        issuedAt,
        expiresAt,
      },
      tx: preIssuedTx,
      rawInstructionAccounts: oldRaw,
      confirmationStatus: "confirmed",
    });
    expect(replayRes.verified).toBe(false);
    expect(replayRes.status).toBe("INSUFFICIENT_EVIDENCE");
    expect(
      replayRes.checks.find((c) => c.id === "quote_expiry")?.passed
    ).toBe(false);
  });
});
