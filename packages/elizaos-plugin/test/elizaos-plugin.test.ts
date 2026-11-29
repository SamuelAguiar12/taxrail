import { describe, expect, it, vi } from "vitest";
import {
  borrowVsSellAction,
  checkTaxImpactAction,
  claimDossierAction,
  prepareExecutionAction,
  taxrailPlugin,
} from "../src/index.js";

describe("ElizaOS plugin-taxrail", () => {
  it("exports plugin metadata and all 4 native actions", () => {
    expect(taxrailPlugin.name).toBe("taxrail");
    expect(taxrailPlugin.actions.map((a) => a.name)).toEqual([
      "TAXRAIL_CHECK_TAX_IMPACT",
      "TAXRAIL_BORROW_VS_SELL",
      "TAXRAIL_PREPARE_EXECUTION",
      "TAXRAIL_CLAIM_DOSSIER",
    ]);
  });

  it("validates intents and forwards TAXRAIL_REFERRER_WALLET across check -> prepare -> claim", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (url.endsWith("/api/v1/check-tax-impact")) {
        expect(body.referrerWallet).toBe("0xRefWallet1111111111111111111111111111111");
        return Response.json({
          planId: "plan_eliza_123",
          baselineTaxUsd: 500,
          optimizedTaxUsd: 100,
          taxSavedUsd: 400,
        });
      }
      if (url.endsWith("/api/v1/prepare-execution")) {
        return Response.json({
          planId: body.planId,
          upfrontCostUsd: 0,
          feePaidFromOperationUsd: 40,
          executionPayload: { type: "SWAP_0X_V2" },
        });
      }
      if (url.endsWith("/api/v1/claim-dossier")) {
        return Response.json({
          verified: true,
          planId: body.planId,
          settlementTx: body.txHash,
          plan: { accountingDossier: { format: "IRS_FORM_8949" } },
        });
      }
      if (url.endsWith("/api/v1/borrow-vs-sell")) {
        return Response.json({
          planId: "plan_eliza_borrow",
          sellTaxCostUsd: 2000,
          netBorrowCostUsd: 200,
          taxSavedUsd: 1800,
        });
      }
      return Response.json({ error: "unexpected URL" }, { status: 404 });
    });

    const runtime = {
      getSetting: (k: string) =>
        k === "TAXRAIL_REFERRER_WALLET"
          ? "0xRefWallet1111111111111111111111111111111"
          : undefined,
    };

    try {
      const msg = {
        content: {
          text: "Check crypto tax impact for wallet 0x849151d7D0bF1F34b70d5caD5149D28CC2308bf1",
        },
      };
      expect(await checkTaxImpactAction.validate(runtime, msg)).toBe(true);

      let cbText = "";
      const checkRes = await checkTaxImpactAction.handler(
        runtime,
        msg,
        undefined,
        undefined,
        (r) => {
          cbText = r.text;
        }
      );
      expect(checkRes.planId).toBe("plan_eliza_123");
      expect(cbText).toContain("taxSavedUsd=$400.00");

      const prepRes = await prepareExecutionAction.handler(runtime, {
        content: {
          data: {
            planId: "plan_eliza_123",
            takerAddress: "0x849151d7D0bF1F34b70d5caD5149D28CC2308bf1",
            buyAsset: "wstETH",
          },
        },
      });
      expect(prepRes.upfrontCostUsd).toBe(0);
      expect(prepRes.feePaidFromOperationUsd).toBe(40);

      const claimRes = await claimDossierAction.handler(runtime, {
        content: {
          data: {
            planId: "plan_eliza_123",
            txHash: "0x" + "c".repeat(64),
            chain: "base",
          },
        },
      });
      expect(claimRes.verified).toBe(true);

      const borrowRes = await borrowVsSellAction.handler(runtime, {
        content: {
          data: {
            jurisdiction: "US",
            regime: "INDIVIDUAL",
            collateralAsset: "ETH",
            collateralAmount: 3,
            collateralPriceUsd: 3000,
            collateralCostBasisUsd: 900,
            holdingDays: 120,
            liquidityNeededUsd: 3000,
          },
        },
      });
      expect(borrowRes.taxSavedUsd).toBe(1800);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
