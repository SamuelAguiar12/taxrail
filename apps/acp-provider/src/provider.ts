import {
  type AcpAgent,
  type JobRoomEntry,
  type JobSession,
} from "@virtuals-protocol/acp-node-v2";
import { type Address } from "viem";
import { base } from "viem/chains";
import {
  evaluateAcpDeliverable,
  executeTaxRailAcpJob,
  getFixedQuoteForAiSkill,
  parseAcpJobRequirement,
} from "./job-handler.js";

export const BASE_USDC_ADDRESS = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;

export interface AcpProviderRuntimeOptions {
  baseUrl?: string;
  referrerWallet?: string;
  minFeeUsd?: number;
  internalServiceToken?: string;
  enableEvaluator?: boolean;
}

export function resolveRequirementInput(session: JobSession, entry: JobRoomEntry): string {
  if (entry.kind === "message" && entry.content?.trim()) {
    return entry.content;
  }
  for (let i = session.entries.length - 1; i >= 0; i--) {
    const item = session.entries[i];
    if (
      item &&
      item.kind === "message" &&
      (item.contentType === "requirement" || item.contentType === "structured" || item.contentType === "text") &&
      item.content?.trim()
    ) {
      return item.content;
    }
  }
  return session.job?.description || "";
}

function resolveSubmittedDeliverable(session: JobSession, entry: JobRoomEntry): string {
  if (
    entry.kind === "system" &&
    entry.event.type === "job.submitted" &&
    typeof entry.event.deliverable === "string" &&
    entry.event.deliverable.trim()
  ) {
    return entry.event.deliverable;
  }
  for (let i = session.entries.length - 1; i >= 0; i--) {
    const item = session.entries[i];
    if (
      item &&
      item.kind === "message" &&
      item.contentType === "deliverable" &&
      item.content?.trim()
    ) {
      return item.content;
    }
  }
  return session.job?.deliverable || "";
}

export async function handleProviderEntry(
  agent: AcpAgent,
  session: JobSession,
  entry: JobRoomEntry,
  options: AcpProviderRuntimeOptions = {}
): Promise<void> {
  const baseUrl = options.baseUrl?.trim() || "https://api.taxrail.online";
  const referrerWallet = options.referrerWallet?.trim() || undefined;
  const minFeeUsd =
    options.minFeeUsd && Number.isFinite(options.minFeeUsd) && options.minFeeUsd > 0
      ? options.minFeeUsd
      : 0.05;
  const internalServiceToken = options.internalServiceToken?.trim() || undefined;

  // Evaluator branch: inspect submitted deliverables with Gemini/deterministic verifier
  if (
    options.enableEvaluator !== false &&
    session.roles.includes("evaluator") &&
    session.status === "submitted" &&
    session.shouldRespond(entry)
  ) {
    const requirements = resolveRequirementInput(session, entry);
    const deliverable = resolveSubmittedDeliverable(session, entry);
    const evaluation = await evaluateAcpDeliverable({
      jobId: session.jobId,
      jobDescription: session.job?.description || "",
      requirements,
      deliverable,
      baseUrl,
      internalServiceToken,
    });

    if (evaluation.decision === "COMPLETE") {
      await session.complete(evaluation.reason);
      console.log(
        `[TaxRail ACP Evaluator] Job ${session.jobId} COMPLETED (score=${evaluation.score}): ${evaluation.reason}`
      );
    } else {
      await session.reject(evaluation.reason);
      console.log(
        `[TaxRail ACP Evaluator] Job ${session.jobId} REJECTED (score=${evaluation.score}): ${evaluation.reason}`
      );
    }
    return;
  }

  if (!session.roles.includes("provider")) return;
  if (!session.shouldRespond(entry)) return;

  const rawInput = resolveRequirementInput(session, entry);
  const parsed = parseAcpJobRequirement(rawInput);

  // Step 1: When a buyer creates a job or sends requirements while job is open, compute quote & propose budget
  if (
    session.status === "open" &&
    ((entry.kind === "system" && entry.event.type === "job.created") ||
      (entry.kind === "message" && entry.contentType === "requirement"))
  ) {
    // Fixed-price AI/intelligence offerings quote immediately with ZERO Gemini tokens burned before funding
    const fixedAiQuote = getFixedQuoteForAiSkill(parsed.skill, parsed.payload);
    if (fixedAiQuote) {
      const token = await agent.resolveAssetToken(
        BASE_USDC_ADDRESS,
        fixedAiQuote.feeUsd,
        session.chainId || base.id
      );
      await session.setBudget(token);
      await session.sendMessage(
        `${fixedAiQuote.summary}. Fixed escrow budget: $${fixedAiQuote.feeUsd.toFixed(
          2
        )} USDC (executes immediately upon funding).`
      );
      console.log(
        `[TaxRail ACP] Job ${session.jobId} (${parsed.skill}) quoted $${fixedAiQuote.feeUsd.toFixed(
          2
        )} USDC without burning Gemini credits`
      );
      return;
    }

    const outcome = await executeTaxRailAcpJob(rawInput, {
      baseUrl,
      referrerWallet,
      minimumFeeUsd: minFeeUsd,
      internalServiceToken,
    });

    if (outcome.feeMode === "PAY_FROM_OPERATION") {
      // $0 upfront for on-chain 1-click prepare_execution (10% fee is embedded in 0x/Aave calldata)
      await session.submit(JSON.stringify(outcome.deliverable));
      console.log(
        `[TaxRail ACP] Job ${session.jobId} delivered directly ($0 upfront; 10% fee $${outcome.recommendedFeeUsd.toFixed(
          2
        )} embedded in operation)`
      );
      return;
    }

    const token = await agent.resolveAssetToken(
      BASE_USDC_ADDRESS,
      outcome.recommendedFeeUsd,
      session.chainId || base.id
    );
    await session.setBudget(token);
    await session.sendMessage(
      `TaxRail pre-execution analysis ready (${outcome.skill}): taxSavedUsd=$${outcome.taxSavedUsd.toFixed(
        2
      )}. Proposed 10% escrow fee: $${outcome.recommendedFeeUsd.toFixed(2)} USDC.`
    );
    console.log(
      `[TaxRail ACP] Job ${session.jobId} budget set to $${outcome.recommendedFeeUsd.toFixed(
        2
      )} USDC (savings: $${outcome.taxSavedUsd.toFixed(2)})`
    );
    return;
  }

  // Step 2: Once client funds escrow, run TaxRail/Gemini engine and submit full deliverable
  if (session.status === "funded" && entry.kind === "system" && entry.event.type === "job.funded") {
    const outcome = await executeTaxRailAcpJob(rawInput, {
      baseUrl,
      referrerWallet,
      minimumFeeUsd: minFeeUsd,
      internalServiceToken,
    });
    await session.submit(
      JSON.stringify({
        skill: parsed.skill,
        taxSavedUsd: outcome.taxSavedUsd,
        feeUsd: outcome.recommendedFeeUsd,
        summary: outcome.summary,
        result: outcome.deliverable,
      })
    );
    console.log(
      `[TaxRail ACP] Job ${session.jobId} submitted deliverable for ${parsed.skill}`
    );
  }
}
