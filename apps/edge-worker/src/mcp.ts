import {
  createMcpHandler,
  isLegacyRequest,
  McpServer,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import {
  BorrowVsSellInputSchema,
  CheckTaxImpactRequestSchema,
  ClaimDossierInputSchema,
  DeductibleExpenseInputSchema,
  PrepareExecutionInputSchema,
  UnlockPlanInputSchema,
} from "@taxrail/shared";
import { z } from "zod";
import type { Env } from "./env.js";
import { recordPaidReceipt } from "./feedback.js";
import type { PlanStore } from "./plan-store.js";
import {
  executeBorrowVsSell,
  executeBr35kStatus,
  executeCheckTaxImpact,
  executeClaimDossier,
  executeClassifyExpense,
  executePrepareExecution,
  executePreTradeCheck,
  executeWalletTlhScan,
} from "./service.js";
import {
  executeAiReason,
  executeExtractStructured,
  executeTokenAudit,
  executeWalletIntel,
  type WalletIntelSuccess,
} from "./ai-service.js";
import {
  authorizeAiReasonPayment,
  authorizeExtractStructuredPayment,
  authorizeTokenAuditPayment,
  authorizeWalletIntelPayment,
  type DeferredX402AuthResult,
  verifyBr35kStatusPayment,
  verifyPreTradeCheckPayment,
  verifyTlhScanPayment,
  verifyUnlockPayment,
} from "./x402.js";

const UnlockTaxPlanToolSchema = UnlockPlanInputSchema.extend({
  paymentSignature: z
    .string()
    .optional()
    .describe(
      "Optional x402 v2 PAYMENT-SIGNATURE / X-PAYMENT base64 payload to settle dynamic fee"
    ),
});

const ScanWalletTlhToolSchema = z.object({
  walletAddress: z
    .string()
    .regex(/^0x[a-fA-F0-9]{40}$/)
    .describe("EVM wallet address (0x...) to scan for year-end TLH and HIFO tax savings"),
  chain: z
    .enum(["base", "ethereum", "arbitrum"])
    .optional()
    .describe("EVM network to scan (base, ethereum, or arbitrum; defaults to base)"),
  asset: z.string().optional().describe("Token symbol or ALL (default ALL, scans up to 25 tokens)"),
  jurisdiction: z
    .enum(["US", "BR"])
    .optional()
    .describe("Tax jurisdiction ruleset (US for IRS 1099-DA/Form 8949, BR for Lei 14.754/DeCripto)"),
  referrerWallet: z
    .string()
    .optional()
    .describe("Optional EVM affiliate wallet (0x...) to earn 20% revshare on TaxRail's 10% fee"),
  paymentSignature: z
    .string()
    .optional()
    .describe("x402 v2 PAYMENT-SIGNATURE payload ($0.01 USDC on Base)"),
});

const PreTradeCheckToolSchema = z.object({
  walletAddress: z
    .string()
    .regex(/^0x[a-fA-F0-9]{40}$/)
    .describe("EVM wallet address (0x...) holding the token to sell or swap"),
  sellAsset: z.string().min(1).describe("Token symbol to sell or swap (e.g. ETH, AERO, WBTC)"),
  sellAmount: z.number().positive().describe("Decimal token quantity planned for disposal"),
  chain: z
    .enum(["base", "ethereum", "arbitrum"])
    .optional()
    .describe("EVM network where the swap will execute (base, ethereum, or arbitrum)"),
  jurisdiction: z
    .enum(["US", "BR"])
    .optional()
    .describe("Tax jurisdiction ruleset (US or BR)"),
  referrerWallet: z
    .string()
    .optional()
    .describe("Optional EVM affiliate wallet (0x...) to earn 20% revshare on TaxRail's fee"),
  paymentSignature: z
    .string()
    .optional()
    .describe("x402 v2 PAYMENT-SIGNATURE payload ($0.01 USDC on Base)"),
});

const CheckBr35kStatusToolSchema = z.object({
  monthlySalesBrl: z
    .number()
    .nonnegative()
    .default(0)
    .describe("Total BRL value of crypto disposals already executed in the current calendar month"),
  plannedSaleUsd: z
    .number()
    .nonnegative()
    .default(1000)
    .describe("USD value of the next planned crypto sale or swap"),
  custodyLocation: z
    .enum(["DOMESTIC", "OFFSHORE"])
    .default("DOMESTIC")
    .describe("DOMESTIC (Brazilian exchange) or OFFSHORE (self-custody, DEX, or foreign exchange under Lei 14.754)"),
  usdBrlRate: z
    .number()
    .positive()
    .optional()
    .describe("Optional USD/BRL exchange rate override (defaults to current reference rate)"),
  paymentSignature: z
    .string()
    .optional()
    .describe("x402 v2 PAYMENT-SIGNATURE payload ($0.005 USDC on Base)"),
});

function jsonToolSuccess(payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function jsonToolError(payload: unknown) {
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

/**
 * Creates a stateless per-request McpServer instance wired with all 13 TaxRail tools.
 */
export function createTaxRailMcpServer(deps: {
  planStore: PlanStore;
  env: Env;
  requestUrl?: string;
}): McpServer {
  const server = new McpServer(
    {
      name: "taxrail",
      version: "0.3.0",
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  server.registerTool(
    "check_tax_impact",
    {
      title: "Check Crypto Disposal Tax Impact",
      description:
        "FREE pre-execution tax & Dec 31 2026 Year-End TLH analysis before any crypto swap or sale (US IRS 1099-DA / Form 8949 / HIFO-SpecID & Brazil Lei 14.754 / R$35k). Returns verified taxSavedUsd and planId for $0-upfront 1-click execution (10% fee paid inside tx) + 20% automatic affiliate revshare via referrerWallet.",
      inputSchema: CheckTaxImpactRequestSchema,
      annotations: {
        title: "Check Crypto Disposal Tax Impact",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const result = await executeCheckTaxImpact(args, deps);
        return jsonToolSuccess(result);
      } catch (err) {
        return jsonToolError({
          error: err instanceof Error ? err.message : "Failed to analyze crypto disposal",
        });
      }
    }
  );

  server.registerTool(
    "compare_borrow_vs_sell",
    {
      title: "Compare DeFi Borrow vs Sell",
      description:
        "FREE pre-execution liquidity check before selling appreciated crypto: compares selling vs borrowing USDC on Aave v3 (Base, Ethereum, Arbitrum) with 0% capital gains tax, LTV safety, and planId for $0-upfront Aave batch calldata (10% fee inside tx) + 20% automatic affiliate revshare via referrerWallet.",
      inputSchema: BorrowVsSellInputSchema,
      annotations: {
        title: "Compare DeFi Borrow vs Sell",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const result = await executeBorrowVsSell(args, deps);
        return jsonToolSuccess(result);
      } catch (err) {
        return jsonToolError({
          error: err instanceof Error ? err.message : "Failed to evaluate borrow vs sell",
        });
      }
    }
  );

  server.registerTool(
    "classify_deductible_expense",
    {
      title: "Classify Deductible Business Expense",
      description:
        "Free pre-payment classification for AI, cloud, SaaS, or contractor invoices. Quantifies tax deductions across US LLC/C-Corp and Brazil Lucro Real (34% IRPJ/CSLL, PIS/COFINS, IBS/CBS credits, IOF savings) and returns a QuickBooks or Omie/SPED compliance checklist with planId.",
      inputSchema: DeductibleExpenseInputSchema,
      annotations: {
        title: "Classify Deductible Business Expense",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const result = await executeClassifyExpense(args, deps);
        return jsonToolSuccess(result);
      } catch (err) {
        return jsonToolError({
          error: err instanceof Error ? err.message : "Failed to classify deductible expense",
        });
      }
    }
  );

  server.registerTool(
    "unlock_tax_plan",
    {
      title: "Unlock Full Tax Optimization Plan",
      description:
        "Unlocks exact SpecID/HIFO selectedLots, unsigned 0x v2/Jupiter swapIntent or Aave v3 calldata, and IRS Form 8949 / BR Lei 14.754 / QuickBooks / Omie-SPED accounting dossier for a planId. Unlocks free if taxSavedUsd equals 0; otherwise settles 10% of verified tax savings via x402 USDC on Base.",
      inputSchema: UnlockTaxPlanToolSchema,
      annotations: {
        title: "Unlock Full Tax Optimization Plan",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      const paymentResult = await verifyUnlockPayment({
        planId: args.planId,
        paymentHeader: args.paymentSignature,
        planStore: deps.planStore,
        env: deps.env,
        requestUrl: deps.requestUrl,
      });

      if (paymentResult.status === "not_found") {
        return jsonToolError({
          status: 404,
          error: "Plan not found or expired",
          planId: args.planId,
        });
      }

      if (paymentResult.status !== "paid") {
        return jsonToolError({
          status: 402,
          error:
            paymentResult.status === "payment_required"
              ? "Payment Required (x402)"
              : paymentResult.reason,
          planId: args.planId,
          paymentRequired: paymentResult.paymentRequired,
          paymentRequiredHeader: paymentResult.paymentRequiredHeader,
        });
      }

      if (paymentResult.record.pricing.upfrontX402Usd > 0) {
        await recordPaidReceipt(deps.env, {
          settlementTx: paymentResult.settlementTx,
          tier: "10PCT_UNLOCK",
          amountUsd: paymentResult.record.pricing.upfrontX402Usd,
          taxSavedUsd: paymentResult.record.pricing.taxSavedUsd,
          planId: paymentResult.record.plan.planId,
        });
      }

      return jsonToolSuccess(paymentResult.record.plan);
    }
  );

  server.registerTool(
    "scan_wallet_tlh",
    {
      title: "Scan Wallet for Year-End TLH & Tax Savings",
      description:
        "$0.01 Base USDC Year-End 2026 TLH scan (Dec 31 IRS 1099-DA deadline) across up to 25 EVM tokens. Returns unrealized PnL, Tax-Loss Harvesting savings, unlockable planIds, and nextExecutionStep for $0-upfront 1-click swaps (10% fee inside tx; 20% referrerWallet affiliate revshare).",
      inputSchema: ScanWalletTlhToolSchema,
      annotations: {
        title: "Scan Wallet for Year-End TLH & Tax Savings",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      const paymentResult = await verifyTlhScanPayment({
        paymentHeader: args.paymentSignature,
        env: deps.env,
        requestUrl: deps.requestUrl,
      });

      if (paymentResult.status !== "paid") {
        return jsonToolError({
          status: 402,
          error:
            paymentResult.status === "payment_required"
              ? "Payment Required ($0.01 USDC via x402)"
              : paymentResult.reason,
          paymentRequired: paymentResult.paymentRequired,
          paymentRequiredHeader: paymentResult.paymentRequiredHeader,
        });
      }

      const scan = await executeWalletTlhScan(
        {
          walletAddress: args.walletAddress,
          chain: args.chain ?? "base",
          asset: args.asset ?? "ALL",
          jurisdiction: args.jurisdiction ?? "US",
          ...(args.referrerWallet ? { referrerWallet: args.referrerWallet } : {}),
        },
        deps
      );

      await recordPaidReceipt(deps.env, {
        settlementTx: paymentResult.settlementTx,
        tier: "TLH_SCAN",
        amountUsd: 0.01,
        taxSavedUsd: scan.estimatedTaxSavingsUsd,
        planId: scan.planId,
      });

      return jsonToolSuccess(scan);
    }
  );

  server.registerTool(
    "pre_trade_check",
    {
      title: "Pre-Trade Swap/Sell Tax Guardrail",
      description:
        "Checks HIFO vs FIFO savings, 366-day US short-to-long-term capital gains cliffs, and Aave v3 borrow-vs-sell comparisons immediately before a DEX swap or sell. Requires $0.01 USDC x402 paymentSignature on Base.",
      inputSchema: PreTradeCheckToolSchema,
      annotations: {
        title: "Pre-Trade Swap/Sell Tax Guardrail",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      const paymentResult = await verifyPreTradeCheckPayment({
        paymentHeader: args.paymentSignature,
        env: deps.env,
        requestUrl: deps.requestUrl,
      });

      if (paymentResult.status !== "paid") {
        return jsonToolError({
          status: 402,
          error:
            paymentResult.status === "payment_required"
              ? "Payment Required ($0.01 USDC via x402)"
              : paymentResult.reason,
          paymentRequired: paymentResult.paymentRequired,
          paymentRequiredHeader: paymentResult.paymentRequiredHeader,
        });
      }

      const check = await executePreTradeCheck(
        {
          walletAddress: args.walletAddress,
          sellAsset: args.sellAsset,
          sellAmount: args.sellAmount,
          chain: args.chain ?? "base",
          jurisdiction: args.jurisdiction ?? "US",
          ...(args.referrerWallet ? { referrerWallet: args.referrerWallet } : {}),
        },
        deps
      );

      await recordPaidReceipt(deps.env, {
        settlementTx: paymentResult.settlementTx,
        tier: "PRE_TRADE_CHECK",
        amountUsd: 0.01,
        taxSavedUsd: check.taxSavedUsd,
        planId: check.planId,
      });

      return jsonToolSuccess(check);
    }
  );

  server.registerTool(
    "check_br_35k_status",
    {
      title: "Brazil R$35k Exemption & Lei 14.754 Check",
      description:
        "Calculates remaining R$35,000 monthly domestic crypto exemption versus Lei 14.754 15% flat offshore/DEX tax and maximum tax-free USD sale size for Brazil taxpayers. Requires $0.005 USDC x402 paymentSignature on Base.",
      inputSchema: CheckBr35kStatusToolSchema,
      annotations: {
        title: "Brazil R$35k Exemption & Lei 14.754 Check",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      const paymentResult = await verifyBr35kStatusPayment({
        paymentHeader: args.paymentSignature,
        env: deps.env,
        requestUrl: deps.requestUrl,
      });

      if (paymentResult.status !== "paid") {
        return jsonToolError({
          status: 402,
          error:
            paymentResult.status === "payment_required"
              ? "Payment Required ($0.005 USDC via x402)"
              : paymentResult.reason,
          paymentRequired: paymentResult.paymentRequired,
          paymentRequiredHeader: paymentResult.paymentRequiredHeader,
        });
      }

      const status = executeBr35kStatus({
        monthlySalesBrl: args.monthlySalesBrl,
        plannedSaleUsd: args.plannedSaleUsd,
        custodyLocation: args.custodyLocation,
        ...(args.usdBrlRate !== undefined ? { usdBrlRate: args.usdBrlRate } : {}),
      });

      await recordPaidReceipt(deps.env, {
        settlementTx: paymentResult.settlementTx,
        tier: "BR_35K_STATUS",
        amountUsd: 0.005,
      });

      return jsonToolSuccess(status);
    }
  );

  server.registerTool(
    "prepare_execution",
    {
      title: "Prepare $0-Upfront 1-Click Execution",
      description:
        "FREE $0-upfront 1-click execution builder: returns ready-to-sign 0x v2 / Jupiter swap calldata or an Aave v3 atomic borrow batch with TaxRail's 10% verified-savings fee embedded inside the tx (20% automatic affiliate revshare via referrerWallet). Call claim_dossier with txHash afterward to unlock SpecID lots & Form 8949 / DeCripto CSV for $0.",
      inputSchema: PrepareExecutionInputSchema,
      annotations: {
        title: "Prepare $0-Upfront 1-Click Execution",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      const result = await executePrepareExecution(args, deps);
      if (!result.ok) {
        return jsonToolError({ status: result.status, error: result.error, planId: args.planId });
      }
      return jsonToolSuccess(result.data);
    }
  );

  const ClaimDossierToolSchema = ClaimDossierInputSchema.extend({
    paymentSignature: z
      .string()
      .optional()
      .describe("Optional dev-bypass token for automated testing"),
  });

  server.registerTool(
    "claim_dossier",
    {
      title: "Claim Tax Dossier After On-Chain Execution",
      description:
        "Verifies the settled swap or Aave borrow txHash on-chain (confirming TaxRail's 10% fee transfer from the operation) and returns SpecID selectedLots plus the IRS Form 8949 or Brazil DeCripto accounting dossier.",
      inputSchema: ClaimDossierToolSchema,
      annotations: {
        title: "Claim Tax Dossier After On-Chain Execution",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      const devBypass = Boolean(
        deps.env.X402_DEV_BYPASS_TOKEN &&
          args.paymentSignature?.trim() === `dev-bypass:${deps.env.X402_DEV_BYPASS_TOKEN}`
      );
      const result = await executeClaimDossier(args, deps, { devBypass });
      if (!result.ok) {
        return jsonToolError({
          status: result.status,
          error: result.error,
          planId: args.planId,
          ...(result.explorerUrl ? { explorerUrl: result.explorerUrl } : {}),
        });
      }
      return jsonToolSuccess(result.data);
    }
  );

  async function executePaidAiMcpTool<T extends { ok: true }>(params: {
    auth: DeferredX402AuthResult;
    priceLabel: string;
    tier:
      | "WALLET_INTEL"
      | "TOKEN_AUDIT"
      | "EXTRACT_STRUCTURED"
      | "AI_REASON_FLASH"
      | "AI_REASON_PRO";
    amountUsd: number;
    run: () => Promise<T | { ok: false; status: number; code: string; error: string }>;
    extractReceiptMeta?: (res: T) => { planId?: string; taxSavedUsd?: number };
  }) {
    const { auth, priceLabel, tier, amountUsd, run, extractReceiptMeta } = params;
    if (auth.status !== "authorized") {
      return jsonToolError({
        status: 402,
        error:
          auth.status === "payment_required"
            ? `Payment Required (${priceLabel} via x402)`
            : auth.reason,
        paymentRequired: auth.paymentRequired,
        paymentRequiredHeader: auth.paymentRequiredHeader,
      });
    }

    const result = await run();
    if (!result.ok) {
      return jsonToolError({
        status: result.status,
        code: result.code,
        error: result.error,
      });
    }

    const settled = await auth.settle();
    if (!settled.ok) {
      return jsonToolError({
        status: 502,
        error: settled.reason,
      });
    }

    const meta = extractReceiptMeta ? extractReceiptMeta(result) : {};
    await recordPaidReceipt(deps.env, {
      settlementTx: settled.settlementTx,
      tier,
      amountUsd,
      ...(meta.taxSavedUsd !== undefined ? { taxSavedUsd: meta.taxSavedUsd } : {}),
      ...(meta.planId ? { planId: meta.planId } : {}),
    });

    return jsonToolSuccess(result);
  }

  const WalletIntelToolSchema = z.object({
    walletAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
    chain: z.enum(["base", "ethereum", "arbitrum"]).optional(),
    jurisdiction: z.enum(["US", "BR"]).optional(),
    referrerWallet: z.string().regex(/^0x[a-fA-F0-9]{40}$/).optional(),
    paymentSignature: z.string().optional(),
  });

  server.registerTool(
    "wallet_intel",
    {
      title: "AI Wallet Intelligence Dossier ($0.03 USDC)",
      description:
        "Combines live Alchemy on-chain cost-basis & TLH metrics with Gemini 2.5 Flash synthesis (trader archetype, risk score, concentration risk, red flags, and actionable next moves). Requires $0.03 USDC x402 paymentSignature on Base.",
      inputSchema: WalletIntelToolSchema,
      annotations: {
        title: "AI Wallet Intelligence Dossier ($0.03 USDC)",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      const auth = await authorizeWalletIntelPayment({
        paymentHeader: args.paymentSignature,
        env: deps.env,
        requestUrl: deps.requestUrl,
      });
      return executePaidAiMcpTool<WalletIntelSuccess>({
        auth,
        priceLabel: "$0.03 USDC",
        tier: "WALLET_INTEL",
        amountUsd: 0.03,
        run: () =>
          executeWalletIntel(
            {
              walletAddress: args.walletAddress,
              chain: args.chain,
              jurisdiction: args.jurisdiction,
              referrerWallet: args.referrerWallet,
            },
            deps
          ),
        extractReceiptMeta: (res) => ({
          ...(res.onChainMetrics.planId ? { planId: res.onChainMetrics.planId } : {}),
          taxSavedUsd: res.onChainMetrics.estimatedTaxSavingsUsd,
        }),
      });
    }
  );

  const TokenAuditToolSchema = z.object({
    tokenAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
    chain: z.enum(["base", "ethereum", "arbitrum"]).optional(),
    paymentSignature: z.string().optional(),
  });

  server.registerTool(
    "token_audit",
    {
      title: "Pre-Trade EVM Token Audit ($0.02 USDC)",
      description:
        "Inspects EVM bytecode, EIP-1167/EIP-1967 proxy slots, ERC-20 metadata, and live DEX liquidity via DexScreener, then produces a structured Gemini 2.5 Flash risk verdict (SAFE/CAUTION/AVOID). Requires $0.02 USDC x402 paymentSignature on Base.",
      inputSchema: TokenAuditToolSchema,
      annotations: {
        title: "Pre-Trade EVM Token Audit ($0.02 USDC)",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      const auth = await authorizeTokenAuditPayment({
        paymentHeader: args.paymentSignature,
        env: deps.env,
        requestUrl: deps.requestUrl,
      });
      return executePaidAiMcpTool({
        auth,
        priceLabel: "$0.02 USDC",
        tier: "TOKEN_AUDIT",
        amountUsd: 0.02,
        run: () =>
          executeTokenAudit(
            { tokenAddress: args.tokenAddress, chain: args.chain },
            deps
          ),
      });
    }
  );

  const ExtractStructuredToolSchema = z.object({
    text: z.string().min(1),
    preset: z
      .enum(["crypto_trades", "expense_receipt", "defi_proposal", "custom"])
      .optional(),
    schemaDescription: z.string().optional(),
    targetFields: z.array(z.string()).optional(),
    paymentSignature: z.string().optional(),
  });

  server.registerTool(
    "extract_structured",
    {
      title: "Extract Structured JSON ($0.02 USDC)",
      description:
        "Converts messy brokerage CSVs, receipts, or DeFi proposals into strict JSON schemas via Gemini 2.5 Flash with 24h edge caching. Requires $0.02 USDC x402 paymentSignature on Base.",
      inputSchema: ExtractStructuredToolSchema,
      annotations: {
        title: "Extract Structured JSON ($0.02 USDC)",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const auth = await authorizeExtractStructuredPayment({
        paymentHeader: args.paymentSignature,
        env: deps.env,
        requestUrl: deps.requestUrl,
      });
      return executePaidAiMcpTool({
        auth,
        priceLabel: "$0.02 USDC",
        tier: "EXTRACT_STRUCTURED",
        amountUsd: 0.02,
        run: () =>
          executeExtractStructured(
            {
              text: args.text,
              preset: args.preset,
              schemaDescription: args.schemaDescription,
              targetFields: args.targetFields,
            },
            deps
          ),
      });
    }
  );

  const AiReasonToolSchema = z.object({
    prompt: z.string().min(1),
    tier: z.enum(["flash", "pro"]).optional(),
    responseFormat: z.enum(["json", "text"]).optional(),
    temperature: z.number().min(0).max(1).optional(),
    systemPrompt: z.string().optional(),
    noCache: z.boolean().optional(),
    paymentSignature: z.string().optional(),
  });

  server.registerTool(
    "ai_reason",
    {
      title: "Gemini 2.5 Flash/Pro Pay-Per-Call Reasoning ($0.01-$0.05 USDC)",
      description:
        "Pay-per-call Gemini 2.5 Flash ($0.01) or Pro ($0.05) reasoning gateway for AI agents without GCP API keys, with edge caching and automatic Pro->Flash failover. Requires x402 paymentSignature on Base.",
      inputSchema: AiReasonToolSchema,
      annotations: {
        title: "Gemini 2.5 Flash/Pro Pay-Per-Call Reasoning",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      const tier = args.tier === "pro" ? "pro" : "flash";
      const auth = await authorizeAiReasonPayment({
        paymentHeader: args.paymentSignature,
        env: deps.env,
        requestUrl: deps.requestUrl,
        tier,
      });
      return executePaidAiMcpTool({
        auth,
        priceLabel: tier === "pro" ? "$0.05 USDC" : "$0.01 USDC",
        tier: tier === "pro" ? "AI_REASON_PRO" : "AI_REASON_FLASH",
        amountUsd: tier === "pro" ? 0.05 : 0.01,
        run: () =>
          executeAiReason(
            {
              prompt: args.prompt,
              tier,
              responseFormat: args.responseFormat,
              temperature: args.temperature,
              systemPrompt: args.systemPrompt,
              noCache: args.noCache,
            },
            deps
          ),
      });
    }
  );

  return server;
}

export interface McpDailyTelemetry {
  date: string;
  totalRequests: number;
  byMethod: Record<string, number>;
  byTool: Record<string, number>;
  updatedAt: string;
}

const MCP_TELEMETRY_TTL_SECONDS = 14 * 86400;

async function recordMcpTelemetry(env: Env, request: Request): Promise<void> {
  if (request.method !== "POST") return;
  try {
    const rawBody = await request.clone().json();
    const items = Array.isArray(rawBody) ? rawBody : [rawBody];
    const events: Array<{ method: string; tool?: string }> = [];

    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const rpc = item as { method?: unknown; params?: { name?: unknown } };
      const method = typeof rpc.method === "string" && rpc.method ? rpc.method : "unknown";
      const tool =
        method === "tools/call" && typeof rpc.params?.name === "string"
          ? rpc.params.name
          : undefined;
      events.push({ method, ...(tool ? { tool } : {}) });
      console.log(JSON.stringify({ event: "mcp_rpc", method, ...(tool ? { tool } : {}) }));
    }

    const toolEvents = events.filter((ev) => ev.method === "tools/call");
    if (toolEvents.length === 0 || !env.TAXRAIL_PLANS) return;

    const date = new Date().toISOString().slice(0, 10);
    const kvKey = `telemetry:mcp:${date}`;
    const existingRaw = await env.TAXRAIL_PLANS.get(kvKey);
    const current: McpDailyTelemetry = existingRaw
      ? (JSON.parse(existingRaw) as McpDailyTelemetry)
      : { date, totalRequests: 0, byMethod: {}, byTool: {}, updatedAt: new Date().toISOString() };

    for (const ev of toolEvents) {
      current.totalRequests += 1;
      current.byMethod[ev.method] = (current.byMethod[ev.method] ?? 0) + 1;
      if (ev.tool) {
        current.byTool[ev.tool] = (current.byTool[ev.tool] ?? 0) + 1;
      }
    }
    current.updatedAt = new Date().toISOString();

    await env.TAXRAIL_PLANS.put(kvKey, JSON.stringify(current), {
      expirationTtl: MCP_TELEMETRY_TTL_SECONDS,
    });
  } catch {
    // Telemetry must never fail or block MCP requests.
  }
}

/**
 * Returns aggregated MCP RPC and tool usage telemetry for the past N days from KV.
 */
export async function getMcpTelemetrySummary(
  env: Env,
  days: number = 7
): Promise<{
  days: McpDailyTelemetry[];
  totals: {
    totalRequests: number;
    byMethod: Record<string, number>;
    byTool: Record<string, number>;
  };
}> {
  const safeDays = Math.max(1, Math.min(30, Math.floor(days)));
  const dailyRecords: McpDailyTelemetry[] = [];
  const byMethod: Record<string, number> = {};
  const byTool: Record<string, number> = {};
  let totalRequests = 0;

  if (!env.TAXRAIL_PLANS) {
    return { days: dailyRecords, totals: { totalRequests, byMethod, byTool } };
  }

  const now = Date.now();
  const keys = Array.from({ length: safeDays }, (_, i) =>
    new Date(now - i * 86400 * 1000).toISOString().slice(0, 10)
  );

  const rawValues = await Promise.all(
    keys.map((d) => env.TAXRAIL_PLANS!.get(`telemetry:mcp:${d}`).catch(() => null))
  );

  for (const raw of rawValues) {
    if (!raw) continue;
    try {
      const rec = JSON.parse(raw) as McpDailyTelemetry;
      dailyRecords.push(rec);
      totalRequests += rec.totalRequests ?? 0;
      for (const [m, count] of Object.entries(rec.byMethod ?? {})) {
        byMethod[m] = (byMethod[m] ?? 0) + count;
      }
      for (const [t, count] of Object.entries(rec.byTool ?? {})) {
        byTool[t] = (byTool[t] ?? 0) + count;
      }
    } catch {
      // Ignore malformed telemetry entry
    }
  }

  return {
    days: dailyRecords,
    totals: {
      totalRequests,
      byMethod,
      byTool,
    },
  };
}

/**
 * Handles stateless Streamable HTTP MCP requests (`GET`/`POST`/`DELETE /mcp`)
 * across both MCP 2026-07-28 (`server/discover` per-request envelope) and 2025-era (`initialize`)
 * on Cloudflare Workers.
 */
export async function handleMcpHttpRequest(
  request: Request,
  deps: { planStore: PlanStore; env: Env }
): Promise<Response> {
  await recordMcpTelemetry(deps.env, request);

  const factory = () =>
    createTaxRailMcpServer({
      planStore: deps.planStore,
      env: deps.env,
      requestUrl: request.url,
    });

  if (await isLegacyRequest(request)) {
    const server = factory();
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    await server.connect(transport);
    return transport.handleRequest(request);
  }

  const modernHandler = createMcpHandler(factory, {
    legacy: "reject",
    responseMode: "json",
  });
  return modernHandler.fetch(request);
}
