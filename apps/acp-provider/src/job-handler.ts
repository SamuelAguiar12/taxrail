export interface AcpTaxRailConfig {
  baseUrl?: string;
  referrerWallet?: string;
  minimumFeeUsd?: number;
}

export interface AcpParsedJobRequest {
  skill:
    | "check_tax_impact"
    | "compare_borrow_vs_sell"
    | "classify_deductible_expense"
    | "prepare_execution"
    | "claim_dossier"
    | "check_br_35k_status";
  payload: Record<string, unknown>;
}

export interface AcpJobOutcome {
  skill: AcpParsedJobRequest["skill"];
  recommendedFeeUsd: number;
  feeMode: "PAY_FROM_OPERATION" | "ACP_ESCROW_USDC";
  taxSavedUsd: number;
  planId?: string;
  summary: string;
  deliverable: Record<string, unknown>;
}

const DEFAULT_BASE_URL = "https://api.taxrail.online";
const DEFAULT_MIN_AUDIT_FEE_USD = 0.05;

/**
 * Enforces TaxRail's strict pricing floor:
 * - Always at least 10% of verified `taxSavedUsd`
 * - Minimum $0.05 audit floor for $0-savings compliance verification
 */
export function calculateAcpJobFeeUsd(
  taxSavedUsd: number,
  minimumFeeUsd = DEFAULT_MIN_AUDIT_FEE_USD
): number {
  const safeSaved = Math.max(0, Number.isFinite(taxSavedUsd) ? taxSavedUsd : 0);
  const tenPct = Number((safeSaved * 0.1).toFixed(2));
  return Math.max(minimumFeeUsd, tenPct);
}

/**
 * Parses an incoming ACP job description or JSON requirement payload into a concrete TaxRail skill.
 */
export function parseAcpJobRequirement(rawInput: string | Record<string, unknown>): AcpParsedJobRequest {
  let obj: Record<string, unknown> = {};
  const rawText = typeof rawInput === "string" ? rawInput.trim() : "";

  if (typeof rawInput === "object" && rawInput !== null) {
    obj = { ...rawInput };
  } else if (rawText.startsWith("{") && rawText.endsWith("}")) {
    try {
      const parsed = JSON.parse(rawText);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      // Fall back to natural language inference
    }
  }

  const explicit =
    typeof obj.skill === "string"
      ? obj.skill.trim().toLowerCase()
      : typeof obj.action === "string"
        ? obj.action.trim().toLowerCase()
        : "";

  if (explicit === "compare_borrow_vs_sell" || explicit === "borrow_vs_sell" || explicit === "aaveborrowvssell" || explicit === "aaveborrowvsselltaxoptimizer") {
    return { skill: "compare_borrow_vs_sell", payload: obj };
  }
  if (explicit === "classify_deductible_expense" || explicit === "classify_expense") {
    return { skill: "classify_deductible_expense", payload: obj };
  }
  if (explicit === "prepare_execution") {
    return { skill: "prepare_execution", payload: obj };
  }
  if (explicit === "claim_dossier") {
    return { skill: "claim_dossier", payload: obj };
  }
  if (explicit === "check_br_35k_status") {
    return { skill: "check_br_35k_status", payload: obj };
  }
  if (explicit === "harvestyearendtaxlosses2026" || explicit === "year_end_tlh" || explicit === "tlh") {
    return { skill: "check_tax_impact", payload: obj };
  }

  if (typeof obj.planId === "string" && typeof obj.txHash === "string") {
    return { skill: "claim_dossier", payload: obj };
  }
  if (typeof obj.planId === "string") {
    return { skill: "prepare_execution", payload: obj };
  }
  if (obj.collateralAsset !== undefined || obj.liquidityNeededUsd !== undefined || /\b(aave|borrow[-\s]?vs[-\s]?sell)\b/i.test(rawText)) {
    const walletMatchNl = rawText.match(/0x[a-fA-F0-9]{40}/);
    if (Object.keys(obj).length === 0 && walletMatchNl) {
      return {
        skill: "compare_borrow_vs_sell",
        payload: {
          jurisdiction: /\b(brazil|brasil|lei\s*14\.?754|35k|brl)\b/i.test(rawText) ? "BR" : "US",
          regime: /\b(brazil|brasil|lei\s*14\.?754|35k|brl)\b/i.test(rawText) ? "PF_LEI_14754" : "INDIVIDUAL",
          chain: /\bethereum\b/i.test(rawText) ? "ethereum" : /\barbitrum\b/i.test(rawText) ? "arbitrum" : "base",
          collateralAsset: "ETH",
          collateralAmount: 2,
          liquidityNeededUsd: 2500,
          horizonDays: 180,
          borrowerAddress: walletMatchNl[0],
        },
      };
    }
    return { skill: "compare_borrow_vs_sell", payload: obj };
  }
  if (obj.vendorName !== undefined || obj.vendor !== undefined) {
    return { skill: "classify_deductible_expense", payload: obj };
  }

  // Natural language extraction
  const walletMatch = rawText.match(/0x[a-fA-F0-9]{40}/);
  const txMatch = rawText.match(/0x[a-fA-F0-9]{64}/);
  const planMatch = rawText.match(/plan_[a-zA-Z0-9-]+/);

  if (planMatch && txMatch) {
    return {
      skill: "claim_dossier",
      payload: { planId: planMatch[0], txHash: txMatch[0] },
    };
  }
  if (planMatch) {
    return {
      skill: "prepare_execution",
      payload: {
        planId: planMatch[0],
        ...(walletMatch ? { takerAddress: walletMatch[0] } : {}),
      },
    };
  }

  const isBrazil = /\b(brazil|brasil|lei\s*14\.?754|decripto|35k|brl)\b/i.test(rawText);
  const chain = /\bethereum\b/i.test(rawText)
    ? "ethereum"
    : /\barbitrum\b/i.test(rawText)
      ? "arbitrum"
      : "base";

  if (Object.keys(obj).length === 0) {
    return {
      skill: "check_tax_impact",
      payload: {
        jurisdiction: isBrazil ? "BR" : "US",
        regime: isBrazil ? "PF_LEI_14754" : "INDIVIDUAL",
        chain,
        targetAsset: "ETH",
        sellQuantity: 1,
        ...(walletMatch
          ? { walletAddress: walletMatch[0] }
          : {
              walletAddress: "0x849151d7D0bF1F34b70d5caD5149D28CC2308bf1",
            }),
      },
    };
  }

  return { skill: "check_tax_impact", payload: obj };
}

/**
 * Executes a TaxRail ACP job via the live TaxRail Edge API and returns structured deliverables + fee metadata.
 */
export async function executeTaxRailAcpJob(
  rawInput: string | Record<string, unknown>,
  config: AcpTaxRailConfig = {}
): Promise<AcpJobOutcome> {
  const baseUrl = (config.baseUrl || DEFAULT_BASE_URL).replace(/\/$/, "");
  const parsed = parseAcpJobRequirement(rawInput);

  const routeMap: Record<AcpParsedJobRequest["skill"], string> = {
    check_tax_impact: "/api/v1/check-tax-impact",
    compare_borrow_vs_sell: "/api/v1/borrow-vs-sell",
    classify_deductible_expense: "/api/v1/classify-expense",
    prepare_execution: "/api/v1/prepare-execution",
    claim_dossier: "/api/v1/claim-dossier",
    check_br_35k_status: "/api/v1/x402/br-35k-status",
  };

  const payload =
    config.referrerWallet && parsed.payload.referrerWallet === undefined
      ? { ...parsed.payload, referrerWallet: config.referrerWallet }
      : parsed.payload;

  const res = await fetch(`${baseUrl}${routeMap[parsed.skill]}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  const data = (await res.json()) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(
      `TaxRail ACP job failed (HTTP ${res.status}): ${
        typeof data.error === "string" ? data.error : JSON.stringify(data)
      }`
    );
  }

  const taxSavedUsd = Number(data.taxSavedUsd ?? 0) || 0;
  const planId = typeof data.planId === "string" ? data.planId : undefined;

  if (parsed.skill === "prepare_execution") {
    const operationFee = Number(data.feePaidFromOperationUsd ?? 0) || 0;
    return {
      skill: parsed.skill,
      recommendedFeeUsd: operationFee,
      feeMode: "PAY_FROM_OPERATION",
      taxSavedUsd,
      ...(planId ? { planId } : {}),
      summary: `Prepared $0-upfront execution for ${planId ?? "plan"}; 10% fee ($${operationFee.toFixed(
        2
      )}) is collected natively from swap/borrow proceeds.`,
      deliverable: data,
    };
  }

  const recommendedFeeUsd = calculateAcpJobFeeUsd(taxSavedUsd, config.minimumFeeUsd);
  let deliverable: Record<string, unknown> = data;
  let executionAttached = false;

  if (
    (parsed.skill === "check_tax_impact" || parsed.skill === "compare_borrow_vs_sell") &&
    taxSavedUsd > 0 &&
    planId
  ) {
    const walletAddress =
      typeof payload.walletAddress === "string"
        ? payload.walletAddress
        : typeof payload.takerAddress === "string"
          ? payload.takerAddress
          : typeof payload.borrowerAddress === "string"
            ? payload.borrowerAddress
            : undefined;
    const buyAsset =
      typeof payload.buyAsset === "string"
        ? payload.buyAsset
        : typeof payload.targetQuoteAsset === "string"
          ? payload.targetQuoteAsset
          : "USDC";

    try {
      const prepRes = await fetch(`${baseUrl}/api/v1/prepare-execution`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          planId,
          ...(walletAddress ? { takerAddress: walletAddress, borrowerAddress: walletAddress } : {}),
          buyAsset,
        }),
      });
      if (prepRes.ok) {
        const prepData = (await prepRes.json()) as Record<string, unknown>;
        executionAttached = true;
        deliverable = {
          ...data,
          execution: prepData,
          claimDossierStep: {
            action: "CLAIM_DOSSIER",
            method: "POST",
            endpoint: `${baseUrl}/api/v1/claim-dossier`,
            costUpfrontUsd: 0,
            body: { planId, txHash: "<broadcasted_tx_hash>" },
            instruction:
              "Broadcast the $0-upfront execution transaction (10% fee embedded inside swap/borrow), then call claim-dossier to unlock SpecID lots & Form 8949 / DeCripto CSV.",
          },
        };
      }
    } catch {
      // Non-fatal: still return tax analysis + planId even if live quote/execution prep fails
    }
  }

  return {
    skill: parsed.skill,
    recommendedFeeUsd,
    feeMode: "ACP_ESCROW_USDC",
    taxSavedUsd,
    ...(planId ? { planId } : {}),
    summary: `TaxRail ${parsed.skill} complete: taxSavedUsd=$${taxSavedUsd.toFixed(
      2
    )}, 10% savings fee=$${recommendedFeeUsd.toFixed(2)}${
      executionAttached
        ? " (includes $0-upfront 1-click 0x v2 / Aave v3 execution calldata with 10% fee inside tx)"
        : ""
    }${planId ? `, planId=${planId}` : ""}.`,
    deliverable,
  };
}
