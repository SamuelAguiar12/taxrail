import type { Env } from "./env.js";

export const GEMINI_FLASH_MODEL = "gemini-3.5-flash-lite";
export const GEMINI_PRO_MODEL = "gemini-3.8-flash";
export const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

export type GeminiTier = "flash" | "pro";

export const GEMINI_TIER_LIMITS: Record<
  GeminiTier,
  {
    model: string;
    maxInputChars: number;
    maxOutputTokens: number;
  }
> = {
  flash: {
    model: GEMINI_FLASH_MODEL,
    maxInputChars: 16_000,
    maxOutputTokens: 1024,
  },
  pro: {
    model: GEMINI_PRO_MODEL,
    maxInputChars: 32_000,
    maxOutputTokens: 2048,
  },
};

export interface GeminiUsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  totalTokenCount?: number;
}

export interface GeminiGatewayParams {
  tier: GeminiTier;
  systemPrompt?: string;
  userPrompt: string;
  responseFormat: "json" | "text";
  temperature?: number;
  maxOutputTokens?: number;
  cacheNamespace?: string;
  cacheTtlSeconds?: number;
  noCache?: boolean;
}

export type GeminiGatewayResult =
  | {
      ok: true;
      text: string;
      json: unknown | null;
      modelUsed: string;
      tier: GeminiTier;
      degradedFromPro: boolean;
      cached: boolean;
      usage: GeminiUsageMetadata;
    }
  | {
      ok: false;
      status: 400 | 502 | 503;
      code:
        | "GEMINI_NOT_CONFIGURED"
        | "INPUT_TOO_LARGE"
        | "RATE_OR_BUDGET_LIMIT"
        | "GEMINI_UPSTREAM_ERROR"
        | "GEMINI_INVALID_JSON";
      error: string;
    };

const DEFAULT_DAILY_MAX_CALLS = 500;
const DEFAULT_RPM_LIMIT = 30;
const MAX_MEMORY_CACHE_ENTRIES = 100;

interface MemoryCacheEntry {
  expiresAtMs: number;
  payload: {
    text: string;
    json: unknown | null;
    modelUsed: string;
    tier: GeminiTier;
    degradedFromPro: boolean;
    usage: GeminiUsageMetadata;
  };
}

const MEMORY_EDGE_CACHE = new Map<string, MemoryCacheEntry>();
const RECENT_CALL_TIMESTAMPS: number[] = [];
let currentUtcDateKey = "";
let dailyCallCount = 0;

/**
 * Clears in-memory cache and rate/budget counters (intended for Vitest test isolation).
 */
export function resetGeminiGatewayStateForTests(): void {
  MEMORY_EDGE_CACHE.clear();
  RECENT_CALL_TIMESTAMPS.length = 0;
  currentUtcDateKey = "";
  dailyCallCount = 0;
}

function stableSortValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stableSortValue);
  }
  if (value && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = stableSortValue((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Computes a deterministic SHA-256 hex digest over canonical JSON.
 */
export async function computeCacheHash(payload: unknown): Promise<string> {
  const canonical = JSON.stringify(stableSortValue(payload));
  const encoded = new TextEncoder().encode(canonical);
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function getEdgeCacheApi(): Cache | null {
  try {
    if (typeof caches !== "undefined" && caches && "default" in caches) {
      return (caches as unknown as { default: Cache }).default;
    }
  } catch {
    // Non-Workers environment (e.g. Node/Vitest)
  }
  return null;
}

function buildEdgeCacheUrl(namespace: string, hash: string): string {
  const cleanNs = namespace.replace(/[^a-zA-Z0-9_-]/g, "_");
  return `https://cache.taxrail.internal/${cleanNs}/${hash}`;
}

async function readEdgeCache(
  namespace: string,
  hash: string
): Promise<MemoryCacheEntry["payload"] | null> {
  const memKey = `${namespace}:${hash}`;
  const memHit = MEMORY_EDGE_CACHE.get(memKey);
  if (memHit) {
    if (memHit.expiresAtMs > Date.now()) {
      return memHit.payload;
    }
    MEMORY_EDGE_CACHE.delete(memKey);
  }

  const edgeCache = getEdgeCacheApi();
  if (!edgeCache) return null;

  try {
    const cachedRes = await edgeCache.match(buildEdgeCacheUrl(namespace, hash));
    if (!cachedRes) return null;
    const data = (await cachedRes.json()) as MemoryCacheEntry["payload"];
    if (data && typeof data.text === "string") {
      return data;
    }
  } catch {
    // Cache read failure is non-fatal
  }
  return null;
}

async function writeEdgeCache(
  namespace: string,
  hash: string,
  ttlSeconds: number,
  payload: MemoryCacheEntry["payload"]
): Promise<void> {
  if (ttlSeconds <= 0) return;

  const memKey = `${namespace}:${hash}`;
  if (MEMORY_EDGE_CACHE.size >= MAX_MEMORY_CACHE_ENTRIES) {
    const oldestKey = MEMORY_EDGE_CACHE.keys().next().value;
    if (oldestKey) {
      MEMORY_EDGE_CACHE.delete(oldestKey);
    }
  }
  MEMORY_EDGE_CACHE.set(memKey, {
    expiresAtMs: Date.now() + ttlSeconds * 1000,
    payload,
  });

  const edgeCache = getEdgeCacheApi();
  if (!edgeCache) return;

  try {
    const res = new Response(JSON.stringify(payload), {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": `public, max-age=${Math.max(1, Math.floor(ttlSeconds))}`,
      },
    });
    await edgeCache.put(buildEdgeCacheUrl(namespace, hash), res);
  } catch {
    // Cache write failure is non-fatal
  }
}

function checkAndReserveRateBudget(env: Env): { ok: true } | { ok: false; reason: string } {
  const now = Date.now();
  const todayKey = new Date(now).toISOString().slice(0, 10);
  if (currentUtcDateKey !== todayKey) {
    currentUtcDateKey = todayKey;
    dailyCallCount = 0;
  }

  const parsedDailyMax = Number(env.GEMINI_DAILY_MAX_CALLS ?? DEFAULT_DAILY_MAX_CALLS);
  const dailyMax =
    Number.isFinite(parsedDailyMax) && parsedDailyMax > 0
      ? Math.floor(parsedDailyMax)
      : DEFAULT_DAILY_MAX_CALLS;

  if (dailyCallCount >= dailyMax) {
    return {
      ok: false,
      reason: `Daily Gemini safety call budget reached (${dailyMax} calls/day).`,
    };
  }

  while (RECENT_CALL_TIMESTAMPS.length > 0 && RECENT_CALL_TIMESTAMPS[0]! <= now - 60_000) {
    RECENT_CALL_TIMESTAMPS.shift();
  }
  if (RECENT_CALL_TIMESTAMPS.length >= DEFAULT_RPM_LIMIT) {
    return {
      ok: false,
      reason: `Gemini isolate RPM limit reached (${DEFAULT_RPM_LIMIT} req/min). Retry shortly.`,
    };
  }

  dailyCallCount += 1;
  RECENT_CALL_TIMESTAMPS.push(now);
  return { ok: true };
}

function stripJsonCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const fenceMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenceMatch?.[1]?.trim() ?? trimmed;
}

interface GeminiRestResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{ text?: string }>;
    };
  }>;
  usageMetadata?: GeminiUsageMetadata;
  error?: {
    code?: number;
    message?: string;
    status?: string;
  };
}

async function invokeGeminiRest(params: {
  apiKey: string;
  model: string;
  systemPrompt?: string;
  userPrompt: string;
  responseFormat: "json" | "text";
  temperature: number;
  maxOutputTokens: number;
}): Promise<
  | {
      ok: true;
      text: string;
      usage: GeminiUsageMetadata;
    }
  | {
      ok: false;
      httpStatus: number;
      message: string;
    }
> {
  const body: Record<string, unknown> = {
    contents: [
      {
        role: "user",
        parts: [{ text: params.userPrompt }],
      },
    ],
    generationConfig: {
      temperature: params.temperature,
      maxOutputTokens: params.maxOutputTokens,
      ...(params.responseFormat === "json" ? { responseMimeType: "application/json" } : {}),
    },
  };

  if (params.systemPrompt?.trim()) {
    body.systemInstruction = {
      parts: [{ text: params.systemPrompt.trim() }],
    };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 25_000);

  try {
    const res = await fetch(
      `${GEMINI_API_BASE}/${encodeURIComponent(params.model)}:generateContent?key=${encodeURIComponent(
        params.apiKey
      )}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      }
    );

    const payload = (await res.json().catch(() => ({}))) as GeminiRestResponse;
    if (!res.ok) {
      return {
        ok: false,
        httpStatus: res.status,
        message: payload.error?.message || `Gemini HTTP ${res.status}`,
      };
    }

    const parts = payload.candidates?.[0]?.content?.parts ?? [];
    const text = parts
      .map((part) => (typeof part.text === "string" ? part.text : ""))
      .join("")
      .trim();

    if (!text) {
      return {
        ok: false,
        httpStatus: 502,
        message: "Gemini returned an empty response.",
      };
    }

    return {
      ok: true,
      text,
      usage: payload.usageMetadata ?? {},
    };
  } catch (err) {
    return {
      ok: false,
      httpStatus: 502,
      message: err instanceof Error ? err.message : "Failed to reach Gemini API.",
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Calls Google Gemini 2.5 Flash or Pro with non-KV edge caching, strict token/character caps,
 * isolate RPM + daily safety circuit breakers, and automatic Pro->Flash fallback on 429/503.
 */
export async function callGeminiGateway(
  params: GeminiGatewayParams,
  env: Env
): Promise<GeminiGatewayResult> {
  const tierConfig = GEMINI_TIER_LIMITS[params.tier];
  const flashModel = env.GEMINI_FLASH_MODEL?.trim() || GEMINI_FLASH_MODEL;
  const proModel = env.GEMINI_PRO_MODEL?.trim() || GEMINI_PRO_MODEL;
  const targetModel = params.tier === "pro" ? proModel : flashModel;
  const systemLen = params.systemPrompt?.length ?? 0;
  const totalInputChars = systemLen + params.userPrompt.length;

  if (totalInputChars > tierConfig.maxInputChars) {
    return {
      ok: false,
      status: 400,
      code: "INPUT_TOO_LARGE",
      error: `Input exceeds ${params.tier} tier limit (${totalInputChars} > ${tierConfig.maxInputChars} chars).`,
    };
  }

  const temperature = Math.max(0, Math.min(1, params.temperature ?? 0.1));
  const maxOutputTokens = Math.max(
    64,
    Math.min(tierConfig.maxOutputTokens, params.maxOutputTokens ?? tierConfig.maxOutputTokens)
  );

  const shouldCache =
    Boolean(params.cacheNamespace) &&
    (params.cacheTtlSeconds ?? 0) > 0 &&
    !params.noCache;

  let cacheHash = "";
  if (shouldCache && params.cacheNamespace) {
    cacheHash = await computeCacheHash({
      tier: params.tier,
      model: targetModel,
      responseFormat: params.responseFormat,
      temperature,
      maxOutputTokens,
      systemPrompt: params.systemPrompt ?? "",
      userPrompt: params.userPrompt,
    });

    const cached = await readEdgeCache(params.cacheNamespace, cacheHash);
    if (cached) {
      return {
        ok: true,
        text: cached.text,
        json: cached.json,
        modelUsed: cached.modelUsed,
        tier: cached.tier,
        degradedFromPro: cached.degradedFromPro,
        cached: true,
        usage: cached.usage,
      };
    }
  }

  const apiKey = env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    return {
      ok: false,
      status: 503,
      code: "GEMINI_NOT_CONFIGURED",
      error: "GEMINI_API_KEY is not configured on the Edge Worker.",
    };
  }

  const budgetCheck = checkAndReserveRateBudget(env);
  if (!budgetCheck.ok) {
    return {
      ok: false,
      status: 503,
      code: "RATE_OR_BUDGET_LIMIT",
      error: budgetCheck.reason,
    };
  }

  let modelUsed = targetModel;
  let degradedFromPro = false;

  let upstream = await invokeGeminiRest({
    apiKey,
    model: modelUsed,
    systemPrompt: params.systemPrompt,
    userPrompt: params.userPrompt,
    responseFormat: params.responseFormat,
    temperature,
    maxOutputTokens,
  });

  if (
    !upstream.ok &&
    params.tier === "pro" &&
    (upstream.httpStatus === 404 || upstream.httpStatus === 429 || upstream.httpStatus === 503)
  ) {
    modelUsed = flashModel;
    degradedFromPro = true;
    upstream = await invokeGeminiRest({
      apiKey,
      model: modelUsed,
      systemPrompt: params.systemPrompt,
      userPrompt: params.userPrompt,
      responseFormat: params.responseFormat,
      temperature,
      maxOutputTokens: Math.min(maxOutputTokens, GEMINI_TIER_LIMITS.flash.maxOutputTokens),
    });
  }

  if (!upstream.ok) {
    return {
      ok: false,
      status: upstream.httpStatus === 429 || upstream.httpStatus === 503 ? 503 : 502,
      code: "GEMINI_UPSTREAM_ERROR",
      error: upstream.message,
    };
  }

  let parsedJson: unknown | null = null;
  if (params.responseFormat === "json") {
    try {
      parsedJson = JSON.parse(stripJsonCodeFences(upstream.text));
    } catch {
      return {
        ok: false,
        status: 502,
        code: "GEMINI_INVALID_JSON",
        error: "Gemini returned non-JSON output for a structured JSON request.",
      };
    }
  }

  if (shouldCache && params.cacheNamespace && cacheHash) {
    await writeEdgeCache(params.cacheNamespace, cacheHash, params.cacheTtlSeconds!, {
      text: upstream.text,
      json: parsedJson,
      modelUsed,
      tier: params.tier,
      degradedFromPro,
      usage: upstream.usage,
    });
  }

  return {
    ok: true,
    text: upstream.text,
    json: parsedJson,
    modelUsed,
    tier: params.tier,
    degradedFromPro,
    cached: false,
    usage: upstream.usage,
  };
}
