import type { Jurisdiction } from "@taxrail/shared";
import { callGeminiGateway, type GeminiTier, type GeminiUsageMetadata } from "./gemini-gateway.js";
import { inspectEvmTokenContract, type TokenOnChainFacts } from "./onchain.js";
import { executeWalletTlhScan, type TaxRailServiceDeps } from "./service.js";

type EvmChain = "base" | "ethereum" | "arbitrum";

const EVM_ADDRESS_REGEX = /^0x[a-fA-F0-9]{40}$/;

export type AiServiceFailure = {
  ok: false;
  status: 400 | 502 | 503;
  code: string;
  error: string;
};

export interface WalletIntelSuccess {
  ok: true;
  walletAddress: string;
  chain: EvmChain;
  jurisdiction: Jurisdiction;
  cached: boolean;
  modelUsed: string;
  usage: GeminiUsageMetadata;
  intel: {
    traderArchetype: string;
    riskScore: number;
    concentrationRisk: string;
    taxExposureSummary: string;
    redFlags: string[];
    actionableNextMoves: string[];
    executiveBrief: string;
  };
  onChainMetrics: {
    status: string;
    scannedAssets: string[];
    lotsScanned: number;
    unrealizedPnlUsd: number;
    estimatedTaxSavingsUsd: number;
    taxRiskScore: string;
    planId: string | null;
    signUrl: string | null;
  };
}

export interface TokenAuditSuccess {
  ok: true;
  tokenAddress: string;
  chain: EvmChain;
  cached: boolean;
  modelUsed: string;
  usage: GeminiUsageMetadata;
  audit: {
    verdict: "SAFE" | "CAUTION" | "AVOID";
    riskScore: number;
    liquidityAssessment: string;
    contractFlags: string[];
    taxTreatmentNotes: string;
    summary: string;
  };
  onChainFacts: TokenOnChainFacts;
}

export interface ExtractStructuredSuccess {
  ok: true;
  preset: "crypto_trades" | "expense_receipt" | "defi_proposal" | "custom";
  cached: boolean;
  modelUsed: string;
  usage: GeminiUsageMetadata;
  extracted: unknown;
  confidence: number;
  warnings: string[];
}

export interface AiReasonSuccess {
  ok: true;
  tier: GeminiTier;
  modelUsed: string;
  degradedFromPro: boolean;
  cached: boolean;
  responseFormat: "json" | "text";
  answer: unknown;
  usage: GeminiUsageMetadata;
}

export interface AcpEvaluateSuccess {
  ok: true;
  jobId: string;
  decision: "COMPLETE" | "REJECT";
  score: number;
  reason: string;
  checks: string[];
  modelUsed: string;
  cached: boolean;
  usage?: GeminiUsageMetadata;
}

function normalizeChain(raw?: string): EvmChain {
  const lower = (raw ?? "base").trim().toLowerCase();
  if (lower === "ethereum" || lower === "arbitrum" || lower === "base") {
    return lower;
  }
  return "base";
}

function clampScore(value: unknown, fallback = 50): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function toStringArray(value: unknown, maxItems = 6): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter(Boolean)
    .slice(0, maxItems);
}

/**
 * Combines deterministic on-chain TaxRail lot & TLH scanning with Gemini 2.5 Flash
 * executive intelligence for autonomous wallets and DeFi agents.
 */
export async function executeWalletIntel(
  input: {
    walletAddress: string;
    chain?: string;
    jurisdiction?: string;
    referrerWallet?: string;
  },
  deps: TaxRailServiceDeps
): Promise<WalletIntelSuccess | AiServiceFailure> {
  const walletAddress = input.walletAddress?.trim() ?? "";
  if (!EVM_ADDRESS_REGEX.test(walletAddress)) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_WALLET_ADDRESS",
      error: "walletAddress must be a valid 0x EVM address (40 hex chars).",
    };
  }

  const chain = normalizeChain(input.chain);
  const jurisdiction: Jurisdiction =
    (input.jurisdiction ?? "US").trim().toUpperCase() === "BR" ? "BR" : "US";

  const scan = await executeWalletTlhScan(
    {
      walletAddress,
      chain,
      asset: "ALL",
      jurisdiction,
      ...(input.referrerWallet ? { referrerWallet: input.referrerWallet } : {}),
    },
    deps
  );

  const onChainMetrics = {
    status: scan.status,
    scannedAssets: scan.scannedAssets,
    lotsScanned: scan.lotsScanned,
    unrealizedPnlUsd: scan.unrealizedPnlUsd,
    estimatedTaxSavingsUsd: scan.estimatedTaxSavingsUsd,
    taxRiskScore: scan.taxRiskScore,
    planId: scan.planId ?? null,
    signUrl: scan.signUrl ?? null,
  };

  const compactBreakdown = scan.assetBreakdown.slice(0, 10).map((item) => ({
    asset: item.asset,
    lotsScanned: item.lotsScanned,
    totalQuantity: item.totalQuantity,
    currentPriceUsd: item.currentPriceUsd,
    unrealizedPnlUsd: item.unrealizedPnlUsd,
    estimatedTaxSavingsUsd: item.estimatedTaxSavingsUsd,
    planId: item.planId ?? null,
  }));

  const promptPayload = JSON.stringify({
    walletAddress,
    chain,
    jurisdiction,
    regime: scan.regime,
    status: scan.status,
    lotsScanned: scan.lotsScanned,
    unrealizedPnlUsd: scan.unrealizedPnlUsd,
    estimatedTaxSavingsUsd: scan.estimatedTaxSavingsUsd,
    taxRiskScore: scan.taxRiskScore,
    rulesApplied: scan.rulesApplied,
    assetBreakdown: compactBreakdown,
    warnings: scan.warnings.slice(0, 5),
  });

  const gemini = await callGeminiGateway(
    {
      tier: "flash",
      responseFormat: "json",
      temperature: 0.1,
      cacheNamespace: "wallet-intel",
      cacheTtlSeconds: 300,
      systemPrompt:
        "You are an institutional on-chain DeFi & tax intelligence analyst. Return ONLY strict JSON with keys: traderArchetype (string), riskScore (integer 0-100), concentrationRisk (string), taxExposureSummary (string), redFlags (string[]), actionableNextMoves (string[]), executiveBrief (string). Base all numbers strictly on provided facts without inventing balances.",
      userPrompt: `Analyze this deterministic wallet scan and produce an actionable intelligence dossier:\n${promptPayload}`,
    },
    deps.env
  );

  if (!gemini.ok) {
    return gemini;
  }

  const parsed = (gemini.json && typeof gemini.json === "object"
    ? gemini.json
    : {}) as Record<string, unknown>;

  return {
    ok: true,
    walletAddress,
    chain,
    jurisdiction,
    cached: gemini.cached,
    modelUsed: gemini.modelUsed,
    usage: gemini.usage,
    intel: {
      traderArchetype:
        typeof parsed.traderArchetype === "string" && parsed.traderArchetype.trim()
          ? parsed.traderArchetype.trim()
          : scan.lotsScanned > 0
            ? "ACTIVE_ONCHAIN_PORTFOLIO"
            : "EMPTY_OR_UNINDEXED_WALLET",
      riskScore: clampScore(
        parsed.riskScore,
        scan.taxRiskScore === "HIGH" ? 75 : scan.taxRiskScore === "MEDIUM" ? 50 : 25
      ),
      concentrationRisk:
        typeof parsed.concentrationRisk === "string" && parsed.concentrationRisk.trim()
          ? parsed.concentrationRisk.trim()
          : "Insufficient lot depth to measure concentration.",
      taxExposureSummary:
        typeof parsed.taxExposureSummary === "string" && parsed.taxExposureSummary.trim()
          ? parsed.taxExposureSummary.trim()
          : `Estimated tax savings opportunity: $${scan.estimatedTaxSavingsUsd.toFixed(2)}.`,
      redFlags: toStringArray(parsed.redFlags),
      actionableNextMoves: toStringArray(parsed.actionableNextMoves),
      executiveBrief:
        typeof parsed.executiveBrief === "string" && parsed.executiveBrief.trim()
          ? parsed.executiveBrief.trim()
          : scan.nextRecommendedAction.instruction,
    },
    onChainMetrics,
  };
}

/**
 * Inspects an EVM token contract (bytecode, proxy slots, ERC-20 metadata, DEX liquidity)
 * and synthesizes a structured pre-trade risk audit via Gemini 2.5 Flash.
 */
export async function executeTokenAudit(
  input: {
    tokenAddress: string;
    chain?: string;
  },
  deps: TaxRailServiceDeps
): Promise<TokenAuditSuccess | AiServiceFailure> {
  const tokenAddress = input.tokenAddress?.trim() ?? "";
  if (!EVM_ADDRESS_REGEX.test(tokenAddress)) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_TOKEN_ADDRESS",
      error: "tokenAddress must be a valid 0x EVM contract address (40 hex chars).",
    };
  }

  const chain = normalizeChain(input.chain);
  const onChainFacts = await inspectEvmTokenContract({
    tokenAddress,
    chain,
    alchemyApiKey: deps.env.ALCHEMY_API_KEY,
    zeroXApiKey: deps.env.ZEROX_API_KEY,
  });

  const gemini = await callGeminiGateway(
    {
      tier: "flash",
      responseFormat: "json",
      temperature: 0.1,
      cacheNamespace: "token-audit",
      cacheTtlSeconds: 300,
      systemPrompt:
        "You are a DeFi smart-contract & liquidity risk auditor for autonomous trading agents. Return ONLY strict JSON with keys: verdict ('SAFE' | 'CAUTION' | 'AVOID'), riskScore (integer 0-100 where 100 is highest risk), liquidityAssessment (string), contractFlags (string[]), taxTreatmentNotes (string), summary (string). Rely strictly on the verified RPC and DEX facts provided.",
      userPrompt: `Audit this EVM token before an agent trades it:\n${JSON.stringify(onChainFacts)}`,
    },
    deps.env
  );

  if (!gemini.ok) {
    return gemini;
  }

  const parsed = (gemini.json && typeof gemini.json === "object"
    ? gemini.json
    : {}) as Record<string, unknown>;
  const rawVerdict =
    typeof parsed.verdict === "string" ? parsed.verdict.trim().toUpperCase() : "CAUTION";
  const verdict: "SAFE" | "CAUTION" | "AVOID" =
    rawVerdict === "SAFE" || rawVerdict === "AVOID" ? rawVerdict : "CAUTION";

  return {
    ok: true,
    tokenAddress,
    chain,
    cached: gemini.cached,
    modelUsed: gemini.modelUsed,
    usage: gemini.usage,
    audit: {
      verdict,
      riskScore: clampScore(parsed.riskScore, onChainFacts.isContract ? 50 : 95),
      liquidityAssessment:
        typeof parsed.liquidityAssessment === "string" && parsed.liquidityAssessment.trim()
          ? parsed.liquidityAssessment.trim()
          : "Liquidity facts summarized from DEX pools.",
      contractFlags: toStringArray(parsed.contractFlags),
      taxTreatmentNotes:
        typeof parsed.taxTreatmentNotes === "string" && parsed.taxTreatmentNotes.trim()
          ? parsed.taxTreatmentNotes.trim()
          : "Standard digital asset capital gain/loss disposal rules apply.",
      summary:
        typeof parsed.summary === "string" && parsed.summary.trim()
          ? parsed.summary.trim()
          : "Automated pre-trade token audit complete.",
    },
    onChainFacts,
  };
}

/**
 * Extracts strict JSON from messy CSVs, brokerage exports, receipts, or DeFi proposals
 * using Gemini 2.5 Flash with 24h edge caching.
 */
export async function executeExtractStructured(
  input: {
    text: string;
    preset?: string;
    schemaDescription?: string;
    targetFields?: string[];
  },
  deps: TaxRailServiceDeps
): Promise<ExtractStructuredSuccess | AiServiceFailure> {
  const text = typeof input.text === "string" ? input.text.trim() : "";
  if (!text) {
    return {
      ok: false,
      status: 400,
      code: "MISSING_TEXT",
      error: "text is required and must be a non-empty string.",
    };
  }

  const rawPreset = (input.preset ?? "custom").trim().toLowerCase();
  const preset: ExtractStructuredSuccess["preset"] =
    rawPreset === "crypto_trades" ||
    rawPreset === "expense_receipt" ||
    rawPreset === "defi_proposal"
      ? rawPreset
      : "custom";

  const presetGuidance: Record<ExtractStructuredSuccess["preset"], string> = {
    crypto_trades:
      "Extract into TaxRail-compatible lots/disposals JSON: { lots: [{ lotId, asset, quantity, costBasisUsd, acquiredAt }], disposals: [{ asset, quantity, proceedsUsd, disposedAt, venue }], currency: 'USD' }.",
    expense_receipt:
      "Extract into TaxRail classify-expense compatible JSON: { vendorName, description, amountUsd, currency, paidWithInternationalCard, date, categoryHint }.",
    defi_proposal:
      "Extract protocol actions, tokens, amounts, chain, expectedYieldOrFee, and keyRisks into clean JSON.",
    custom:
      "Extract all structured entities matching the requested schemaDescription / targetFields into clean JSON.",
  };

  const targetFieldsHint =
    Array.isArray(input.targetFields) && input.targetFields.length > 0
      ? `Target fields: ${input.targetFields.join(", ")}.`
      : "";
  const schemaHint = input.schemaDescription?.trim()
    ? `Requested schema: ${input.schemaDescription.trim()}.`
    : "";

  const gemini = await callGeminiGateway(
    {
      tier: "flash",
      responseFormat: "json",
      temperature: 0,
      cacheNamespace: "extract-structured",
      cacheTtlSeconds: 86_400,
      systemPrompt:
        "You are a deterministic-precision data extraction engine. Return ONLY strict JSON with keys: extracted (object or array), confidence (number 0-1), warnings (string[]). Never invent missing amounts or dates; omit or set null when absent.",
      userPrompt: `Preset: ${preset}\n${presetGuidance[preset]}\n${schemaHint}\n${targetFieldsHint}\n\nRaw input:\n${text}`,
    },
    deps.env
  );

  if (!gemini.ok) {
    return gemini;
  }

  const parsed = (gemini.json && typeof gemini.json === "object"
    ? gemini.json
    : {}) as Record<string, unknown>;
  const rawConf = Number(parsed.confidence);
  const confidence = Number.isFinite(rawConf)
    ? Math.max(0, Math.min(1, Number(rawConf.toFixed(2))))
    : 0.85;

  return {
    ok: true,
    preset,
    cached: gemini.cached,
    modelUsed: gemini.modelUsed,
    usage: gemini.usage,
    extracted: parsed.extracted !== undefined ? parsed.extracted : gemini.json,
    confidence,
    warnings: toStringArray(parsed.warnings),
  };
}

/**
 * Pay-per-call Gemini 2.5 Flash/Pro reasoning gateway for autonomous agents without GCP API keys.
 */
export async function executeAiReason(
  input: {
    prompt: string;
    tier?: string;
    responseFormat?: string;
    temperature?: number;
    systemPrompt?: string;
    noCache?: boolean;
  },
  deps: TaxRailServiceDeps
): Promise<AiReasonSuccess | AiServiceFailure> {
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if (!prompt) {
    return {
      ok: false,
      status: 400,
      code: "MISSING_PROMPT",
      error: "prompt is required and must be a non-empty string.",
    };
  }

  const tier: GeminiTier =
    (input.tier ?? "flash").trim().toLowerCase() === "pro" ? "pro" : "flash";
  const responseFormat: "json" | "text" =
    (input.responseFormat ?? "json").trim().toLowerCase() === "text" ? "text" : "json";
  const temperature =
    typeof input.temperature === "number" && Number.isFinite(input.temperature)
      ? Math.max(0, Math.min(1, input.temperature))
      : 0.1;
  const shouldUseCache = temperature <= 0.2 && !input.noCache;

  const gemini = await callGeminiGateway(
    {
      tier,
      userPrompt: prompt,
      ...(input.systemPrompt?.trim() ? { systemPrompt: input.systemPrompt.trim() } : {}),
      responseFormat,
      temperature,
      ...(shouldUseCache
        ? { cacheNamespace: "ai-reason", cacheTtlSeconds: 3600 }
        : { noCache: true }),
    },
    deps.env
  );

  if (!gemini.ok) {
    return gemini;
  }

  return {
    ok: true,
    tier: gemini.tier,
    modelUsed: gemini.modelUsed,
    degradedFromPro: gemini.degradedFromPro,
    cached: gemini.cached,
    responseFormat,
    answer: responseFormat === "json" ? gemini.json : gemini.text,
    usage: gemini.usage,
  };
}

/**
 * Evaluates a submitted Virtuals ACP deliverable against job requirements.
 * Deterministic pre-checks reject empty/trivial payloads at zero Gemini cost.
 */
export async function executeAcpEvaluate(
  input: {
    jobId: string;
    jobDescription?: string;
    requirements?: string;
    deliverable: string;
  },
  deps: TaxRailServiceDeps
): Promise<AcpEvaluateSuccess | AiServiceFailure> {
  const jobId = typeof input.jobId === "string" && input.jobId.trim() ? input.jobId.trim() : "unknown";
  const deliverableRaw = typeof input.deliverable === "string" ? input.deliverable.trim() : "";

  if (!deliverableRaw || deliverableRaw === "{}" || deliverableRaw === "[]" || deliverableRaw === "null") {
    return {
      ok: true,
      jobId,
      decision: "REJECT",
      score: 0,
      reason: "Empty or placeholder deliverable submitted.",
      checks: ["non_empty_failed"],
      modelUsed: "deterministic",
      cached: false,
    };
  }

  const evalInput = {
    jobId,
    jobDescription: (input.jobDescription ?? "").slice(0, 2000),
    requirements: (input.requirements ?? "").slice(0, 4000),
    deliverable: deliverableRaw.slice(0, 8000),
  };

  const gemini = await callGeminiGateway(
    {
      tier: "flash",
      responseFormat: "json",
      temperature: 0,
      cacheNamespace: "acp-eval",
      cacheTtlSeconds: 300,
      systemPrompt:
        "You are an impartial Virtuals Protocol ACP v2 Evaluator Agent. Verify whether the submitted deliverable genuinely satisfies the job description and requirements without obvious placeholders or errors. Return ONLY strict JSON: { decision: 'COMPLETE' | 'REJECT', score: integer 0-100, reason: string (concise <= 200 chars), checks: string[] }.",
      userPrompt: `Evaluate this ACP job submission:\n${JSON.stringify(evalInput)}`,
    },
    deps.env
  );

  if (!gemini.ok) {
    return gemini;
  }

  const parsed = (gemini.json && typeof gemini.json === "object"
    ? gemini.json
    : {}) as Record<string, unknown>;
  const rawDecision =
    typeof parsed.decision === "string" ? parsed.decision.trim().toUpperCase() : "REJECT";
  const decision: "COMPLETE" | "REJECT" = rawDecision === "COMPLETE" ? "COMPLETE" : "REJECT";
  const reason =
    typeof parsed.reason === "string" && parsed.reason.trim()
      ? parsed.reason.trim().slice(0, 240)
      : decision === "COMPLETE"
        ? "Deliverable satisfies ACP job requirements."
        : "Deliverable failed ACP quality verification.";

  return {
    ok: true,
    jobId,
    decision,
    score: clampScore(parsed.score, decision === "COMPLETE" ? 85 : 20),
    reason,
    checks: toStringArray(parsed.checks),
    modelUsed: gemini.modelUsed,
    cached: gemini.cached,
    usage: gemini.usage,
  };
}
