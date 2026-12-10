import {
  AcpAgent,
  PrivyAlchemyEvmProviderAdapter,
} from "@virtuals-protocol/acp-node-v2";
import { type Address } from "viem";
import { base } from "viem/chains";
import { handleProviderEntry } from "./provider.js";

function requireEnv(name: string): string {
  const val = process.env[name]?.trim();
  if (!val) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return val;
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
      await handleProviderEntry(agent, session, entry, {
        baseUrl: process.env.TAXRAIL_BASE_URL,
        referrerWallet: process.env.TAXRAIL_REFERRER_WALLET,
        minFeeUsd: Number(process.env.TAXRAIL_ACP_MIN_FEE_USD ?? "0.05") || 0.05,
        internalServiceToken: process.env.INTERNAL_SERVICE_TOKEN,
        enableEvaluator: process.env.ACP_ENABLE_EVALUATOR !== "false",
      });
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
