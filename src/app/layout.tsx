import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title:
    "PayABN — Open-source, non-custodial Solana Pay invoicing & payment verification toolkit for Australian merchants",
  description:
    "GST-aware draft preparation (not endorsed or approved by the ATO), Token-2022/SPL instruction-level payment verification, and Xero-compatible CSV export.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en-AU">
      <body className="min-h-screen antialiased selection:bg-emerald-100 selection:text-indigo-950">
        {children}
      </body>
    </html>
  );
}
