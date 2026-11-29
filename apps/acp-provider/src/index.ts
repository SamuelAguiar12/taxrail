import {
  AcpAgent,
  PrivyAlchemyEvmProviderAdapter,
  type JobRoomEntry,
  type JobSession,
} from "@virtuals-protocol/acp-node-v2";
import { type Address } from "viem";
import { base } from "viem/chains";
import { executeTaxRailAcpJob, parseAcpJobRequirement } from "./job-handler.js";

const BASE_USDC_ADDRESS = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;

function requireEnv(name: string): string {
  const val = process.env[name]?.trim();
  if (!val) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return val;
}

function resolveRequirementInput(session: JobSession, entry: JobRoomEntry): string {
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

async function handleProviderEntry(agent: AcpAgent, session: JobSession, entry: JobRoomEntry) {
  if (!session.roles.includes("provider")) return;
  if (!session.shouldRespond(entry)) return;

  const baseUrl = process.env.TAXRAIL_BASE_URL?.trim() || "https://api.taxrail.online";
  const referrerWallet = process.env.TAXRAIL_REFERRER_WALLET?.trim();
  const minFeeUsd = Number(process.env.TAXRAIL_ACP_MIN_FEE_USD ?? "0.05") || 0.05;

  const rawInput = resolveRequirementInput(session, entry);
  const parsed = parseAcpJobRequirement(rawInput);

  // Step 1: When a buyer creates a job or sends requirements while job is open, compute quote & propose 10% fee budget
  if (
    session.status === "open" &&
    ((entry.kind === "system" && entry.event.type === "job.created") ||
      (entry.kind === "message" && entry.contentType === "requirement"))
  ) {
    const outcome = await executeTaxRailAcpJob(rawInput, {
      baseUrl,
      referrerWallet,
      minimumFeeUsd: minFeeUsd,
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

  // Step 2: Once client funds escrow, run TaxRail engine and submit full deliverable
  if (session.status === "funded" && entry.kind === "system" && entry.event.type === "job.funded") {
    const outcome = await executeTaxRailAcpJob(rawInput, {
      baseUrl,
      referrerWallet,
      minimumFeeUsd: minFeeUsd,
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

async function main() {
  const walletAddress = requireEnv("WALLET_ADDRESS") as Address;
  const walletId = requireEnv("WALLET_ID");
  const signerPrivateKey = requireEnv("SIGNER_PRIVATE_KEY");
  const builderCode = process.env.BUILDER_CODE?.trim();

  const evmProvider = await PrivyAlchemyEvmProviderAdapter.create({
    walletAddress,
    walletId,
    signerPrivateKey,
    chains: [base],
    ...(builderCode ? { builderCode } : {}),
  });

  const agent = await AcpAgent.create({ evmProvider });

  agent.on("entry", async (session, entry) => {
    try {
      await handleProviderEntry(agent, session, entry);
    } catch (err) {
      console.error(`[TaxRail ACP] Error handling job ${session.jobId}:`, err);
    }
  });

  await agent.start(() => {
    console.log(
      `[TaxRail ACP] Provider listening on Base Mainnet as ${walletAddress} (API: ${
        process.env.TAXRAIL_BASE_URL || "https://api.taxrail.online"
      })`
    );
  });
}

main().catch((err) => {
  console.error("[TaxRail ACP] Fatal startup error:", err);
  process.exit(1);
});
