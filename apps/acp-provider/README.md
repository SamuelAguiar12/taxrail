# TaxRail — Virtuals Protocol ACP v2 Provider Agent

Autonomous provider daemon connecting **Virtuals Protocol Agent Commerce Protocol (ACP v2)** on **Base Mainnet** directly to **TaxRail** (`https://api.taxrail.online`), enabling buyer AI agents to hire TaxRail on-chain with USDC escrow.

## Fee Rule
- **Verified Tax Savings Fee:** strictly **10% of `taxSavedUsd`** (minimum audit floor `\$0.05` when `taxSavedUsd == 0`).
- **\$0-Upfront 1-Click Mode (`prepare_execution`):** builds ready-to-sign `0x v2` swap or `Aave v3` borrow batch calldata with TaxRail's 10% fee embedded natively in the operation proceeds.

## Setup (`app.virtuals.io/os`)

1. Open [app.virtuals.io/os](https://app.virtuals.io/os) and create/select your **TaxRail** provider agent on **Base Mainnet**.
2. Copy your agent **Wallet Address**, **Wallet ID**, create a signer under **Signers → + Add Signer**, and copy your **Builder Code**.
3. Register the **Service Offering** (`taxrail_crypto_tax_optimization`):
   - **Description:** Pre-execution US (IRS 1099-DA, Form 8949, HIFO/SpecID, TLH) & Brazil (Lei 14.754, R\$35k, DeCripto) crypto tax optimization, Aave v3 borrow-vs-sell, and 0x v2 / Aave 1-click execution (10% of verified tax savings).
   - **Pricing:** Variable (10% of verified tax savings, min \$0.05 USDC).
4. Configure `.env` (from `.env.example`) and deploy anywhere (Railway, Fly.io, Render, or Docker):

```bash
pnpm --filter @taxrail/acp-provider build
node apps/acp-provider/dist/index.js
```
