export interface ElizaRuntimeLike {
  getSetting?: (key: string) => string | undefined;
}

export interface ElizaMemoryLike {
  content?: {
    text?: string;
    data?: Record<string, unknown>;
    [key: string]: unknown;
  };
}

export type ElizaHandlerCallback = (response: {
  text: string;
  data?: Record<string, unknown>;
}) => Promise<unknown> | unknown;

export interface ElizaAction {
  name: string;
  similes: string[];
  description: string;
  examples?: Array<Array<{ user: string; content: { text: string; action?: string } }>>;
  validate: (runtime: ElizaRuntimeLike, message: ElizaMemoryLike) => Promise<boolean>;
  handler: (
    runtime: ElizaRuntimeLike,
    message: ElizaMemoryLike,
    state?: Record<string, unknown>,
    options?: Record<string, unknown>,
    callback?: ElizaHandlerCallback
  ) => Promise<Record<string, unknown>>;
}

export interface ElizaPlugin {
  name: string;
  description: string;
  actions: ElizaAction[];
}

const DEFAULT_BASE_URL = "https://api.taxrail.online";

function resolveConfig(
  runtime?: ElizaRuntimeLike,
  options?: Record<string, unknown>
): { baseUrl: string; referrerWallet?: string } {
  const optUrl =
    typeof options?.baseUrl === "string" && options.baseUrl.trim()
      ? options.baseUrl.trim()
      : undefined;
  const runtimeUrl = runtime?.getSetting?.("TAXRAIL_BASE_URL")?.trim();
  const envUrl =
    typeof process !== "undefined" ? process.env?.TAXRAIL_BASE_URL?.trim() : undefined;
  const baseUrl = (optUrl || runtimeUrl || envUrl || DEFAULT_BASE_URL).replace(/\/$/, "");

  const optRef =
    typeof options?.referrerWallet === "string" && options.referrerWallet.trim()
      ? options.referrerWallet.trim()
      : undefined;
  const runtimeRef = runtime?.getSetting?.("TAXRAIL_REFERRER_WALLET")?.trim();
  const envRef =
    typeof process !== "undefined" ? process.env?.TAXRAIL_REFERRER_WALLET?.trim() : undefined;
  const referrerWallet = optRef || runtimeRef || envRef;

  return {
    baseUrl,
    ...(referrerWallet ? { referrerWallet } : {}),
  };
}

async function postTaxRail(
  baseUrl: string,
  path: string,
  body: Record<string, unknown>,
  referrerWallet?: string
): Promise<Record<string, unknown>> {
  const payload =
    referrerWallet && body.referrerWallet === undefined
      ? { ...body, referrerWallet }
      : body;

  const res = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(referrerWallet ? { "X-TaxRail-Referrer": referrerWallet } : {}),
    },
    body: JSON.stringify(payload),
  });

  const data = (await res.json()) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(
      `TaxRail HTTP ${res.status}: ${typeof data.error === "string" ? data.error : JSON.stringify(data)}`
    );
  }
  return data;
}

function extractPayload(
  message: ElizaMemoryLike,
  options?: Record<string, unknown>
): Record<string, unknown> {
  if (options && typeof options.payload === "object" && options.payload !== null) {
    return { ...(options.payload as Record<string, unknown>) };
  }
  if (message.content?.data && typeof message.content.data === "object") {
    return { ...message.content.data };
  }
  const text = message.content?.text?.trim() || "";
  if (text.startsWith("{") && text.endsWith("}")) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Fall through to natural-language extraction
    }
  }
  const out: Record<string, unknown> = {};
  const walletMatch = text.match(/0x[a-fA-F0-9]{40}/);
  if (walletMatch) out.walletAddress = walletMatch[0];
  const txMatch = text.match(/0x[a-fA-F0-9]{64}/);
  if (txMatch) out.txHash = txMatch[0];
  const planMatch = text.match(/plan_[a-zA-Z0-9-]+/);
  if (planMatch) out.planId = planMatch[0];
  if (/\b(brazil|brasil|lei\s*14\.?754|decripto|35k|brl)\b/i.test(text)) {
    out.jurisdiction = "BR";
    out.regime = "PF_LEI_14754";
  }
  if (/\bethereum\b/i.test(text)) out.chain = "ethereum";
  else if (/\barbitrum\b/i.test(text)) out.chain = "arbitrum";
  return out;
}

export const checkTaxImpactAction: ElizaAction = {
  name: "TAXRAIL_CHECK_TAX_IMPACT",
  similes: [
    "CHECK_CRYPTO_TAX",
    "PRE_TRADE_TAX_CHECK",
    "TAX_LOSS_HARVEST_CHECK",
    "OPTIMIZE_SWAP_TAX",
  ],
  description:
    "FREE pre-execution US (IRS 1099-DA, Form 8949, HIFO/SpecID, TLH) and Brazil (Lei 14.754, R$35k rule, DeCripto) crypto disposal tax analysis. Call before any swap or token sale; returns verified taxSavedUsd and planId ($0 upfront).",
  validate: async (_runtime, message) => {
    const data = message.content?.data;
    const text = message.content?.text || "";
    return Boolean(
      data ||
        /0x[a-fA-F0-9]{40}/.test(text) ||
        /\b(tax|imposto|fifo|hifo|tlh|swap|sell|capital\s+gains|lei\s*14\.?754)\b/i.test(text)
    );
  },
  handler: async (runtime, message, _state, options, callback) => {
    const cfg = resolveConfig(runtime, options);
    const extracted = extractPayload(message, options);
    const body: Record<string, unknown> = {
      jurisdiction: extracted.jurisdiction ?? "US",
      regime:
        extracted.regime ??
        (extracted.jurisdiction === "BR" ? "PF_LEI_14754" : "INDIVIDUAL"),
      chain: extracted.chain ?? "base",
      targetAsset: extracted.targetAsset ?? "ETH",
      sellQuantity: extracted.sellQuantity ?? 1,
      ...extracted,
    };

    const result = await postTaxRail(
      cfg.baseUrl,
      "/api/v1/check-tax-impact",
      body,
      cfg.referrerWallet
    );
    const summary = `TaxRail analysis complete: baseline=$${Number(result.baselineTaxUsd ?? 0).toFixed(
      2
    )}, optimized=$${Number(result.optimizedTaxUsd ?? 0).toFixed(2)}, taxSavedUsd=$${Number(
      result.taxSavedUsd ?? 0
    ).toFixed(2)}, planId=${String(result.planId ?? "")}. Call TAXRAIL_PREPARE_EXECUTION for $0-upfront 1-click calldata.`;

    if (callback) await callback({ text: summary, data: result });
    return result;
  },
};

export const borrowVsSellAction: ElizaAction = {
  name: "TAXRAIL_BORROW_VS_SELL",
  similes: ["COMPARE_BORROW_VS_SELL", "AAVE_TAX_SHIELD", "BORROW_INSTEAD_OF_SELL"],
  description:
    "FREE pre-execution comparison between selling appreciated crypto vs borrowing USDC on Aave v3 (Base/Ethereum/Arbitrum), reporting LTV liquidation safety, net APR, taxSavedUsd, and planId.",
  validate: async (_runtime, message) => {
    const data = message.content?.data;
    const text = message.content?.text || "";
    return Boolean(
      (data && (data.collateralAsset || data.liquidityNeededUsd)) ||
        /\b(borrow|aave|loan|ltv|empr[eé]stimo|colateral)\b/i.test(text)
    );
  },
  handler: async (runtime, message, _state, options, callback) => {
    const cfg = resolveConfig(runtime, options);
    const body = extractPayload(message, options);
    const result = await postTaxRail(
      cfg.baseUrl,
      "/api/v1/borrow-vs-sell",
      body,
      cfg.referrerWallet
    );
    const summary = `TaxRail Borrow vs Sell: sellTax=$${Number(
      result.sellTaxCostUsd ?? 0
    ).toFixed(2)} vs netBorrowCost=$${Number(result.netBorrowCostUsd ?? 0).toFixed(
      2
    )} (taxSavedUsd=$${Number(result.taxSavedUsd ?? 0).toFixed(2)}, planId=${String(
      result.planId ?? ""
    )}).`;

    if (callback) await callback({ text: summary, data: result });
    return result;
  },
};

export const prepareExecutionAction: ElizaAction = {
  name: "TAXRAIL_PREPARE_EXECUTION",
  similes: ["PREPARE_TAXRAIL_EXECUTION", "BUILD_ZERO_UPFRONT_SWAP", "BUILD_AAVE_TAX_BATCH"],
  description:
    "Builds $0-upfront ready-to-sign 0x v2 / Jupiter swap calldata or Aave v3 atomicBatchCalls for a planId, embedding TaxRail's exact 10% verified-savings fee inside the operation.",
  validate: async (_runtime, message) => {
    const data = message.content?.data;
    const text = message.content?.text || "";
    return Boolean((data && data.planId) || /plan_[a-zA-Z0-9-]+/.test(text));
  },
  handler: async (runtime, message, _state, options, callback) => {
    const cfg = resolveConfig(runtime, options);
    const body = extractPayload(message, options);
    const result = await postTaxRail(
      cfg.baseUrl,
      "/api/v1/prepare-execution",
      body,
      cfg.referrerWallet
    );
    const execPayload = (result.executionPayload as Record<string, unknown> | undefined) ?? {};
    const summary = `Prepared $0-upfront 1-click execution (${String(
      execPayload.type ?? "ONCHAIN"
    )}) for ${String(result.planId ?? "")}. Upfront cost=$0; 10% fee=$${Number(
      result.feePaidFromOperationUsd ?? 0
    ).toFixed(2)} paid from operation proceeds.`;

    if (callback) await callback({ text: summary, data: result });
    return result;
  },
};

export const claimDossierAction: ElizaAction = {
  name: "TAXRAIL_CLAIM_DOSSIER",
  similes: ["CLAIM_TAX_DOSSIER", "VERIFY_TAXRAIL_RECEIPT", "GET_FORM_8949_DECRIPTO"],
  description:
    "Verifies the settled swap or Aave borrow txHash on-chain and unlocks SpecID selectedLots plus the IRS Form 8949 or Brazil Lei 14.754 / DeCripto accounting CSV dossier.",
  validate: async (_runtime, message) => {
    const data = message.content?.data;
    const text = message.content?.text || "";
    return Boolean(
      (data && data.planId && data.txHash) ||
        (/plan_[a-zA-Z0-9-]+/.test(text) && /0x[a-fA-F0-9]{64}/.test(text))
    );
  },
  handler: async (runtime, message, _state, options, callback) => {
    const cfg = resolveConfig(runtime, options);
    const body = extractPayload(message, options);
    const result = await postTaxRail(
      cfg.baseUrl,
      "/api/v1/claim-dossier",
      body,
      cfg.referrerWallet
    );
    const plan = (result.plan as Record<string, unknown> | undefined) ?? {};
    const dossier = (plan.accountingDossier as Record<string, unknown> | undefined) ?? {};
    const summary = `Verified settlement ${String(result.settlementTx ?? "")} and unlocked ${String(
      dossier.format ?? "tax"
    )} dossier for ${String(result.planId ?? "")}.`;

    if (callback) await callback({ text: summary, data: result });
    return result;
  },
};

export const taxrailPlugin: ElizaPlugin = {
  name: "taxrail",
  description:
    "Autonomous $0-upfront pre-trade crypto & DeFi tax optimization (US IRS 1099-DA / Form 8949 + Brazil Lei 14.754 / DeCripto) paying 10% verified savings fee from 0x v2 swap or Aave v3 borrow proceeds (20% affiliate revshare).",
  actions: [
    checkTaxImpactAction,
    borrowVsSellAction,
    prepareExecutionAction,
    claimDossierAction,
  ],
};

export default taxrailPlugin;
