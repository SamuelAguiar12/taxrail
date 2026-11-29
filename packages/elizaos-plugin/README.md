# plugin-taxrail (ElizaOS Plugin)

Native **ElizaOS** plugin for **TaxRail** — autonomous **\$0-upfront** pre-execution crypto & DeFi tax optimization across **US** (`IRS 1099-DA`, `Form 8949`, `HIFO/SpecID`, `TLH`) and **Brazil** (`Lei 14.754`, `R$ 35k` rule, `DeCripto`, `Lucro Real`), with 1-click `0x v2` swap & `Aave v3` borrow batch execution paying TaxRail's exact **10% verified-savings fee directly from operation proceeds**.

## Installation

```bash
npm install plugin-taxrail
```

## Configuration

Set your optional Base affiliate wallet in `.env` or your ElizaOS character settings to automatically earn **20% of TaxRail's 10% fee**:

```env
TAXRAIL_BASE_URL=https://api.taxrail.online
TAXRAIL_REFERRER_WALLET=0xYourAffiliateWalletAddress
```

```ts
import { taxrailPlugin } from "plugin-taxrail";

export const character = {
  name: "DeFiTaxAgent",
  plugins: [taxrailPlugin],
};
```

## Actions Included

1. **`TAXRAIL_CHECK_TAX_IMPACT` (FREE):** Pre-trade HIFO/SpecID & TLH tax optimization preview returning `taxSavedUsd` and `planId`.
2. **`TAXRAIL_BORROW_VS_SELL` (FREE):** Compares selling appreciated crypto vs borrowing USDC on `Aave v3` (`base`, `ethereum`, `arbitrum`).
3. **`TAXRAIL_PREPARE_EXECUTION` (\$0 Upfront):** Returns ready-to-sign `0x v2` swap or `Aave v3` `atomicBatchCalls` calldata with the 10% savings fee embedded inside the operation.
4. **`TAXRAIL_CLAIM_DOSSIER`:** Verifies the settled `txHash` on-chain and unlocks `selectedLots` + `IRS_FORM_8949` / `BR_LEI_14754` / `DeCripto` CSV dossiers.
