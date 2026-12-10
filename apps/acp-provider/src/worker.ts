import {
  AcpAgent,
  PrivyAlchemyEvmProviderAdapter,
} from "@virtuals-protocol/acp-node-v2";
import { type Address } from "viem";
import { base } from "viem/chains";
import { handleProviderEntry } from "./provider.js";

export interface AcpWorkerEnv {
  WALLET_ADDRESS?: string;
  WALLET_ID?: string;
  SIGNER_PRIVATE_KEY?: string;
  BUILDER_CODE?: string;
  POLL_TOKEN?: string;
  TAXRAIL_BASE_URL?: string;
  TAXRAIL_REFERRER_WALLET?: string;
  TAXRAIL_ACP_MIN_FEE_USD?: string;
  INTERNAL_SERVICE_TOKEN?: string;
  ACP_ENABLE_EVALUATOR?: string;
}

interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

interface WorkerScheduledController {
  cron: string;
  scheduledTime: number;
}

export interface AcpPollSummary {
  ok: true;
  connected: boolean;
  activeSessions: number;
  processedEvents: number;
  durationMs: number;
}

function requireSecret(value: string | undefined, name: string): string {
  const trimmed = value?.trim();
  if (!trimmed) {
    throw new Error(`Missing required Worker secret: ${name}`);
  }
  return trimmed;
}

export async function pollAndProcessAcpJobs(env: AcpWorkerEnv): Promise<AcpPollSummary> {
  const startedAt = Date.now();
  const walletAddress = requireSecret(env.WALLET_ADDRESS, "WALLET_ADDRESS") as Address;
  const walletId = requireSecret(env.WALLET_ID, "WALLET_ID");
  const signerPrivateKey = requireSecret(env.SIGNER_PRIVATE_KEY, "SIGNER_PRIVATE_KEY");
  const builderCode = env.BUILDER_CODE?.trim();

  const evmProvider = await PrivyAlchemyEvmProviderAdapter.create({
    walletAddress,
    walletId,
    signerPrivateKey,
    chains: [base],
    ...(builderCode ? { builderCode } : {}),
  });

  const agent = await AcpAgent.create({ evmProvider });
  const pending: Promise<void>[] = [];
  let connected = false;

  agent.on("entry", (session, entry) => {
    const task = handleProviderEntry(agent, session, entry, {
      baseUrl: env.TAXRAIL_BASE_URL,
      referrerWallet: env.TAXRAIL_REFERRER_WALLET,
      minFeeUsd: Number(env.TAXRAIL_ACP_MIN_FEE_USD ?? "0.05") || 0.05,
      internalServiceToken: env.INTERNAL_SERVICE_TOKEN,
      enableEvaluator: env.ACP_ENABLE_EVALUATOR !== "false",
    }).catch((err) => {
      console.error(`[TaxRail ACP Worker] Error handling job ${session.jobId}:`, err);
    });
    pending.push(task);
    return task;
  });

  try {
    await agent.start(() => {
      connected = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await Promise.allSettled(pending);
    return {
      ok: true,
      connected,
      activeSessions: agent.sessions.length,
      processedEvents: pending.length,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    await agent.stop().catch(() => {});
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

export default {
  async fetch(request: Request, env: AcpWorkerEnv): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      const configured = Boolean(
        env.WALLET_ADDRESS?.trim() && env.WALLET_ID?.trim() && env.SIGNER_PRIVATE_KEY?.trim()
      );
      return jsonResponse({
        ok: true,
        service: "taxrail-acp-provider",
        network: "base",
        cron: "* * * * *",
        configured,
      });
    }

    if (request.method === "POST" && url.pathname === "/poll") {
      const expected = env.POLL_TOKEN?.trim();
      const authHeader = request.headers.get("Authorization")?.trim();
      if (!expected || authHeader !== `Bearer ${expected}`) {
        return jsonResponse({ ok: false, error: "Unauthorized" }, 401);
      }

      try {
        const result = await pollAndProcessAcpJobs(env);
        return jsonResponse(result, 200);
      } catch (err) {
        return jsonResponse(
          {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          },
          500
        );
      }
    }

    return jsonResponse({ ok: false, error: "Not Found" }, 404);
  },

  async scheduled(
    _controller: WorkerScheduledController,
    env: AcpWorkerEnv,
    ctx: WorkerExecutionContext
  ): Promise<void> {
    ctx.waitUntil(
      pollAndProcessAcpJobs(env)
        .then((result) => {
          console.log(JSON.stringify({ event: "acp_cron_poll", ...result }));
        })
        .catch((err) => {
          console.error(
            JSON.stringify({
              event: "acp_cron_error",
              error: err instanceof Error ? err.message : String(err),
            })
          );
        })
    );
  },
};
