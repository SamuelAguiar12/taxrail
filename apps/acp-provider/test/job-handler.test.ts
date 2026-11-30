import { describe, expect, it, vi } from "vitest";
import {
  calculateAcpJobFeeUsd,
  executeTaxRailAcpJob,
  parseAcpJobRequirement,
} from "../src/job-handler.js";

describe("TaxRail Virtuals ACP v2 Job Handler", () => {
  it("enforces the >= 10% verified tax savings fee floor", () => {
    expect(calculateAcpJobFeeUsd(0)).toBe(0.05);
    expect(calculateAcpJobFeeUsd(0.2)).toBe(0.05);
    expect(calculateAcpJobFeeUsd(100)).toBe(10);
    expect(calculateAcpJobFeeUsd(2540)).toBe(254);
  });

  it("parses JSON and natural-language ACP requirements accurately", () => {
    const jsonBorrow = parseAcpJobRequirement(
      JSON.stringify({ collateralAsset: "ETH", liquidityNeededUsd: 5000 })
    );
    expect(jsonBorrow.skill).toBe("compare_borrow_vs_sell");

    const nlPrep = parseAcpJobRequirement(
      "Prepare 1-click execution for plan_abc-123 wallet 0x849151d7D0bF1F34b70d5caD5149D28CC2308bf1"
    );
    expect(nlPrep.skill).toBe("prepare_execution");
    expect(nlPrep.payload.planId).toBe("plan_abc-123");
    expect(nlPrep.payload.takerAddress).toBe("0x849151d7D0bF1F34b70d5caD5149D28CC2308bf1");
  });

  it("routes check_tax_impact and prepare_execution jobs against TaxRail Edge", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/api/v1/check-tax-impact")) {
        return Response.json({
          planId: "plan_acp_1",
          taxSavedUsd: 350,
          baselineTaxUsd: 600,
          optimizedTaxUsd: 250,
        });
      }
      if (url.endsWith("/api/v1/prepare-execution")) {
        return Response.json({
          planId: "plan_acp_1",
          upfrontCostUsd: 0,
          feePaidFromOperationUsd: 35,
          taxSavedUsd: 350,
          executionPayload: { type: "SWAP_0X_V2" },
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    });

    try {
      const checkOutcome = await executeTaxRailAcpJob(
        "Check US tax savings for 0x849151d7D0bF1F34b70d5caD5149D28CC2308bf1 on base"
      );
      expect(checkOutcome.skill).toBe("check_tax_impact");
      expect(checkOutcome.taxSavedUsd).toBe(350);
      expect(checkOutcome.recommendedFeeUsd).toBe(35);
      expect(checkOutcome.feeMode).toBe("ACP_ESCROW_USDC");
      expect(checkOutcome.summary).toContain("$0-upfront 1-click");
      expect(
        (checkOutcome.deliverable.execution as { upfrontCostUsd?: number })?.upfrontCostUsd
      ).toBe(0);
      expect(
        (checkOutcome.deliverable.claimDossierStep as { endpoint?: string })?.endpoint
      ).toContain("/api/v1/claim-dossier");

      const prepOutcome = await executeTaxRailAcpJob({
        skill: "prepare_execution",
        planId: "plan_acp_1",
        takerAddress: "0x849151d7D0bF1F34b70d5caD5149D28CC2308bf1",
      });
      expect(prepOutcome.skill).toBe("prepare_execution");
      expect(prepOutcome.feeMode).toBe("PAY_FROM_OPERATION");
      expect(prepOutcome.recommendedFeeUsd).toBe(35);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
