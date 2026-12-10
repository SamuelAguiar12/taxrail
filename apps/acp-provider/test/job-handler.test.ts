import { describe, expect, it, vi } from "vitest";
import {
  calculateAcpJobFeeUsd,
  executeTaxRailAcpJob,
  getFixedQuoteForAiSkill,
  parseAcpJobRequirement,
} from "../src/job-handler.js";
import { handleProviderEntry } from "../src/provider.js";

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

    const tokenAudit = parseAcpJobRequirement(
      JSON.stringify({ tokenAddress: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", chain: "base" })
    );
    expect(tokenAudit.skill).toBe("token_audit");
    expect(getFixedQuoteForAiSkill(tokenAudit.skill, tokenAudit.payload)?.feeUsd).toBe(0.25);

    const aiPro = parseAcpJobRequirement(
      JSON.stringify({ prompt: "Deep treasury review", tier: "pro" })
    );
    expect(aiPro.skill).toBe("ai_reason");
    expect(getFixedQuoteForAiSkill(aiPro.skill, aiPro.payload)?.feeUsd).toBe(0.4);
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

  it("quotes fixed-price AI skills on open without calling Gemini and executes with internal bearer token on funded", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      expect(auth).toBe("Bearer secret-acp-token");
      expect(url).toContain("/api/v1/x402/token-audit");
      return Response.json({
        ok: true,
        audit: { verdict: "SAFE", riskScore: 10 },
      });
    });

    const setBudget = vi.fn(async () => {});
    const sendMessage = vi.fn(async () => {});
    const submit = vi.fn(async () => {});
    const resolveAssetToken = vi.fn(async (_addr: string, amount: number) => ({ amount }));

    const agent = { resolveAssetToken } as never;
    const requirementMsg = {
      kind: "message" as const,
      onChainJobId: "1",
      chainId: 8453,
      from: "0x1111111111111111111111111111111111111111",
      contentType: "requirement" as const,
      content: JSON.stringify({
        skill: "token_audit",
        tokenAddress: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        chain: "base",
      }),
      timestamp: Date.now(),
    };

    try {
      // 1. On open: proposes $0.25 USDC budget with ZERO fetch / Gemini calls
      await handleProviderEntry(
        agent,
        {
          jobId: "job_ai_1",
          chainId: 8453,
          roles: ["provider"],
          status: "open",
          entries: [requirementMsg],
          job: null,
          shouldRespond: () => true,
          setBudget,
          sendMessage,
          submit,
        } as never,
        requirementMsg,
        { internalServiceToken: "secret-acp-token" }
      );
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(resolveAssetToken).toHaveBeenCalledWith(expect.any(String), 0.25, 8453);
      expect(setBudget).toHaveBeenCalledTimes(1);

      // 2. On funded: calls Edge AI endpoint with internal bearer token and submits deliverable
      const fundedEntry = {
        kind: "system" as const,
        onChainJobId: "1",
        chainId: 8453,
        event: {
          type: "job.funded" as const,
          jobId: "job_ai_1",
          client: "0x1111111111111111111111111111111111111111",
          amount: 0.25,
        },
        timestamp: Date.now(),
      };
      await handleProviderEntry(
        agent,
        {
          jobId: "job_ai_1",
          chainId: 8453,
          roles: ["provider"],
          status: "funded",
          entries: [requirementMsg, fundedEntry],
          job: null,
          shouldRespond: () => true,
          setBudget,
          sendMessage,
          submit,
        } as never,
        fundedEntry,
        { internalServiceToken: "secret-acp-token" }
      );
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(submit).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("handles Evaluator role by completing valid deliverables and rejecting poor ones", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { jobId?: string };
      if (body.jobId === "job_good") {
        return Response.json({
          ok: true,
          decision: "COMPLETE",
          score: 92,
          reason: "Verified accurate output.",
          checks: ["schema_valid"],
        });
      }
      return Response.json({
        ok: true,
        decision: "REJECT",
        score: 10,
        reason: "Placeholder deliverable.",
        checks: ["non_empty_failed"],
      });
    });

    const complete = vi.fn(async () => {});
    const reject = vi.fn(async () => {});

    try {
      const submittedEntry = (jobId: string, deliverable: string) => ({
        kind: "system" as const,
        onChainJobId: jobId,
        chainId: 8453,
        event: {
          type: "job.submitted" as const,
          jobId,
          provider: "0x2222222222222222222222222222222222222222",
          deliverableHash: "0xabc",
          deliverable,
        },
        timestamp: Date.now(),
      });

      await handleProviderEntry(
        {} as never,
        {
          jobId: "job_good",
          chainId: 8453,
          roles: ["evaluator"],
          status: "submitted",
          entries: [],
          job: { description: "Audit Base token" },
          shouldRespond: () => true,
          complete,
          reject,
        } as never,
        submittedEntry("job_good", '{"verdict":"SAFE"}'),
        { internalServiceToken: "secret-acp-token" }
      );
      expect(complete).toHaveBeenCalledWith("Verified accurate output.");

      await handleProviderEntry(
        {} as never,
        {
          jobId: "job_bad",
          chainId: 8453,
          roles: ["evaluator"],
          status: "submitted",
          entries: [],
          job: { description: "Audit Base token" },
          shouldRespond: () => true,
          complete,
          reject,
        } as never,
        submittedEntry("job_bad", "{}"),
        { internalServiceToken: "secret-acp-token" }
      );
      expect(reject).toHaveBeenCalledWith("Placeholder deliverable.");
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
