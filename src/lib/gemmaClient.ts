import type { GemmaModelInfo, GenerationStats, LocalRuntimeConfig } from '../types/vault';

// The prompt builder lives in contextEngine.ts; re-exported here so existing imports keep working.
export { buildGemmaMessages } from './contextEngine';
export type { BuiltGemmaPayload } from './contextEngine';

export interface ProbeResult {
  connected: boolean;
  transport: 'direct' | 'proxy' | 'none';
  models: GemmaModelInfo[];
  recommendedModel: GemmaModelInfo | null;
  /** Ollama build version (e.g. "0.12.3") when the runtime reports one. */
  version?: string;
  error?: string;
}

export interface WebGPUStatus {
  supported: boolean;
  adapterName?: string;
}

export interface RecommendedModelSpec {
  tag: string;
  note: string;
}

export const RECOMMENDED_GEMMA_MODELS: RecommendedModelSpec[] = [
  { tag: 'gemma4:31b', note: 'Flagship Google Gemma 4 dense reasoning & coding (24 GB+ RAM)' },
  { tag: 'gemma4:26b', note: 'Gemma 4 26B MoE high-speed coding & architecture (18 GB RAM)' },
  { tag: 'gemma4:12b', note: 'Gemma 4 12B Unified mid-tier coding model between E4B and 26B (~8 GB download)' },
  { tag: 'gemma4:e4b', note: 'Balanced everyday Gemma 4 coding model for laptops (6–8 GB RAM)' },
  { tag: 'gemma4:e2b', note: 'Ultra-light Gemma 4 edge model for low-RAM devices (3–4 GB RAM)' },
  { tag: 'gemma3n:e4b', note: 'Gemma 3n multimodal-ready efficient local edge model (5 GB RAM)' },
  { tag: 'gemma3:12b', note: 'Gemma 3 12B coding & refactoring workhorse (9 GB RAM)' },
  { tag: 'codegemma:7b', note: 'Code-specialized model for completion & fill-in-middle (6 GB RAM)' },
  // CPU-friendly non-Gemma options for older laptops (download sizes are approximate).
  { tag: 'qwen3.5:4b', note: 'Qwen 3.5 4B general coding model (~3.3 GB download, 8 GB RAM)' },
  { tag: 'qwen3.5:2b', note: 'Qwen 3.5 2B, lighter and faster (~2.7 GB download)' },
  { tag: 'ministral-3:3b', note: 'Mistral Ministral 3 3B edge model (~3 GB download, 8 GB RAM)' },
  { tag: 'mistral:7b', note: 'Mistral 7B, older general model (~4.4 GB download, 16 GB RAM advised)' },
  { tag: 'deepseek-coder:6.7b', note: 'DeepSeek Coder 6.7B, older code model (~3.8 GB download, 16 GB RAM advised)' },
  { tag: 'deepseek-r1:1.5b', note: 'DeepSeek R1 distill, very light reasoning model (~1.1 GB download)' },
];

export function isLoopbackBaseUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function parseParamBillions(lower: string): { label: string; billions: number } | null {
  const paramMatch = lower.match(/(?:^|[:\-_/\s])(e?\d+(?:\.\d+)?b)(?:$|[:\-_/\s])/);
  if (!paramMatch) return null;
  const rawToken = paramMatch[1];
  const numeric = parseFloat(rawToken.replace(/^e/, ''));
  if (Number.isNaN(numeric)) return null;
  return { label: rawToken.toUpperCase(), billions: numeric };
}

// Tags without an explicit size resolve to these defaults in the Ollama library.
const LATEST_TAG_PARAMS: Record<string, number> = {
  gemma4: 4,
  gemma3n: 4,
  gemma3: 4,
  gemma2: 9,
  codegemma: 7,
  gemma: 7,
  qwen: 9,
  deepseek: 8,
  mistral: 7,
};

/** Embedding / safety-classifier / vision-only variants cannot chat and must never be auto-selected. */
const NON_CHAT_RE = /(embed|shield|siglip|paligemma)/;

/**
 * Capability multiplier per generation. A newer generation is worth ≈2.4x the parameters of
 * Gemma 3 (Gemma 4 12B ≈ Gemma 3 27B class), so a large older model can still beat a tiny
 * new one while, at equal size, the newest generation always wins. Future generations
 * (gemma5, ...) scale upward automatically instead of falling into a generic bucket.
 */
export function generationFactor(family: GemmaModelInfo['family'], generation: number): number {
  if (family === 'codegemma') return 0.6;
  if (generation >= 4) return 2.4 + (generation - 4) * 0.8;
  if (generation === 3) return 1.0;
  if (generation === 2) return 0.7;
  return 0.5;
}

// Rough per-parameter weighting for the other supported families (a heuristic, not a benchmark).
function otherFamily(base: string): { family: 'qwen' | 'deepseek' | 'mistral'; factor: number } | null {
  if (base.startsWith('qwen')) {
    const factor = /^qwen[-_]?3\.[5-9]|^qwen[-_]?4/.test(base) ? 2.2 : base.startsWith('qwen3') ? 1.5 : 1.0;
    return { family: 'qwen', factor };
  }
  if (base.startsWith('deepseek')) return { family: 'deepseek', factor: 1.0 };
  if (base.startsWith('ministral')) return { family: 'mistral', factor: 1.8 };
  if (/^(mistral|devstral|codestral)/.test(base)) return { family: 'mistral', factor: 0.8 };
  return null;
}

// Rank supported local models: higher = more capable. Non-chat, cloud and unknown models rank 0.
export function classifyAndRankModel(
  name: string,
  sizeBytes?: number,
  quantization?: string
): GemmaModelInfo {
  const lower = name.toLowerCase();
  const base = lower.split('/').pop() || lower;
  let family: GemmaModelInfo['family'] = 'other';
  let generation = 0;

  const gen = base.match(/gemma[-_ ]?(\d+)(n)?(?![a-z0-9])/);
  if (base.includes('codegemma')) {
    family = 'codegemma';
    generation = 1;
  } else if (gen) {
    generation = parseInt(gen[1], 10);
    family =
      generation === 4
        ? 'gemma4'
        : generation === 3
          ? gen[2]
            ? 'gemma3n'
            : 'gemma3'
          : generation === 2
            ? 'gemma2'
            : 'gemma';
  } else if (base.includes('gemma')) {
    family = 'gemma';
    generation = 1;
  }

  const other = family === 'other' ? otherFamily(base) : null;
  if (other) family = other.family;

  let parameterLabel = '';
  let billions = 0;
  const parsedParam = parseParamBillions(lower);
  if (parsedParam) {
    parameterLabel = parsedParam.label;
    billions = parsedParam.billions;
  } else if (family !== 'other') {
    billions = LATEST_TAG_PARAMS[family] ?? 0;
    // Bare "gemma4" tag in Ollama aliases to E4B
    if (family === 'gemma4' && !lower.includes(':')) parameterLabel = 'E4B';
  }

  // Cloud tags run remotely, so they are never auto-selected in this offline app.
  const isCloud = /[:-]cloud$/.test(base);
  const chatCapable = !NON_CHAT_RE.test(base) && !isCloud;
  const rankScore =
    family === 'other' || !chatCapable
      ? 0
      : Math.max(0.1, billions) * (other ? other.factor : generationFactor(family, generation));

  return {
    id: name,
    name,
    family,
    parameterLabel,
    sizeBytes,
    quantization,
    rankScore,
  };
}

/** Best installed chat-capable supported model; falls back to any other model, never an embedding/safety variant. */
export function pickRecommendedModel(models: GemmaModelInfo[]): GemmaModelInfo | null {
  const sorted = [...models].sort((a, b) => b.rankScore - a.rankScore);
  return (
    sorted.find((m) => m.family !== 'other' && m.rankScore > 0) ||
    sorted.find((m) => m.family === 'other' && !/embed|cloud$/i.test(m.name)) ||
    null
  );
}

export async function inspectWebGPU(): Promise<WebGPUStatus> {
  try {
    const nav = navigator as unknown as {
      gpu?: {
        requestAdapter: () => Promise<{ info?: { device?: string; architecture?: string } } | null>;
      };
    };
    if (!nav.gpu) return { supported: false };
    const adapter = await nav.gpu.requestAdapter();
    if (!adapter) return { supported: false };
    const info = adapter.info;
    const adapterName =
      [info?.architecture, info?.device].filter(Boolean).join(' · ') || 'WebGPU Adapter Ready';
    return { supported: true, adapterName };
  } catch {
    return { supported: false };
  }
}

function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

async function parseModelsResponse(
  kind: LocalRuntimeConfig['kind'],
  data: unknown
): Promise<GemmaModelInfo[]> {
  const rawList: Array<{ name: string; size?: number; quant?: string }> = [];

  if (kind === 'ollama') {
    const models =
      (
        data as {
          models?: Array<{
            name?: string;
            model?: string;
            size?: number;
            details?: { quantization_level?: string };
          }>;
        }
      )?.models || [];
    for (const m of models) {
      const id = m.name || m.model;
      if (id) {
        rawList.push({
          name: id,
          size: m.size,
          quant: m.details?.quantization_level,
        });
      }
    }
  } else {
    const models = (data as { data?: Array<{ id?: string }> })?.data || [];
    for (const m of models) {
      if (m.id) rawList.push({ name: m.id });
    }
  }

  return rawList
    .map((m) => classifyAndRankModel(m.name, m.size, m.quant))
    .sort((a, b) => b.rankScore - a.rankScore);
}

async function fetchOllamaVersionDirect(baseUrl: string): Promise<string | undefined> {
  try {
    const resp = await fetch(`${baseUrl}/api/version`, { signal: AbortSignal.timeout(1500) });
    if (!resp.ok) return undefined;
    const body = (await resp.json()) as { version?: unknown };
    return typeof body.version === 'string' ? body.version.slice(0, 40) : undefined;
  } catch {
    return undefined;
  }
}

export async function probeLocalGemmaRuntime(config: LocalRuntimeConfig): Promise<ProbeResult> {
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  if (!isLoopbackBaseUrl(baseUrl)) {
    return {
      connected: false,
      transport: 'none',
      models: [],
      recommendedModel: null,
      error: 'Endpoint must target localhost or 127.0.0.1 to guarantee offline-only execution.',
    };
  }

  const endpointPath = config.kind === 'openai' ? '/v1/models' : '/api/tags';

  // 1. Try direct browser loopback connection first (works in pure offline standalone PWA)
  const directController = new AbortController();
  const directTimer = setTimeout(() => directController.abort(), 1800);
  try {
    const resp = await fetch(`${baseUrl}${endpointPath}`, { signal: directController.signal });
    if (resp.ok) {
      const json = await resp.json();
      const models = await parseModelsResponse(config.kind, json);
      const recommendedModel = pickRecommendedModel(models);
      const version =
        config.kind === 'ollama' ? await fetchOllamaVersionDirect(baseUrl) : undefined;
      return {
        connected: true,
        transport: 'direct',
        models,
        recommendedModel,
        version,
      };
    }
  } catch {
    // Fall through to local Express loopback proxy
  } finally {
    clearTimeout(directTimer);
  }

  // 2. Try same-origin loopback proxy (bypasses Ollama CORS when running via server.ts)
  const proxyController = new AbortController();
  const proxyTimer = setTimeout(() => proxyController.abort(), 2200);
  try {
    const resp = await fetch('/api/local-ai/probe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl, kind: config.kind }),
      signal: proxyController.signal,
    });
    if (resp.ok) {
      const wrapper = (await resp.json()) as {
        ok?: boolean;
        data?: unknown;
        version?: unknown;
      };
      if (wrapper.ok && wrapper.data) {
        const models = await parseModelsResponse(config.kind, wrapper.data);
        const recommendedModel = pickRecommendedModel(models);
        return {
          connected: true,
          transport: 'proxy',
          models,
          recommendedModel,
          version: typeof wrapper.version === 'string' ? wrapper.version : undefined,
        };
      }
    }
  } catch {
    // Both paths unreachable
  } finally {
    clearTimeout(proxyTimer);
  }

  return {
    connected: false,
    transport: 'none',
    models: [],
    recommendedModel: null,
    error: `No local Gemma runtime detected at ${baseUrl}. Start Ollama or LM Studio on this device.`,
  };
}

export interface StreamGemmaOptions {
  config: LocalRuntimeConfig;
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  transportHint?: 'direct' | 'proxy' | 'none';
  signal: AbortSignal;
  onToken: (partialText: string) => void;
  /** Receives the model's reasoning trace (Ollama message.thinking / OpenAI reasoning) as it streams. */
  onThinking?: (partialThinking: string) => void;
  /** Called once when the first byte of any kind arrives (model finished loading). */
  onFirstByte?: () => void;
  /** Receives the runtime's own token counts and timings once the stream ends (when it reports any). */
  onStats?: (stats: GenerationStats) => void;
  /** Override timeouts (primarily for tests). */
  firstByteTimeoutMs?: number;
  idleTimeoutMs?: number;
}

/** Gemma 4 spends tokens on reasoning before answering; give it headroom so the answer is not starved. */
export const THINKING_TOKEN_HEADROOM = 4096;

/** Extra tokens to allow for reasoning; none are needed when reasoning is switched off. */
export function thinkingHeadroom(config: Pick<LocalRuntimeConfig, 'reasoning'>): number {
  return config.reasoning === 'off' ? 0 : THINKING_TOKEN_HEADROOM;
}
/**
 * Ollama `keep_alive` value for a configured number of minutes. undefined keeps Ollama's default
 * (5 minutes); 0 unloads the model right after the reply.
 */
export function keepAliveValue(minutes?: number): string | number | undefined {
  if (minutes === undefined || !Number.isFinite(minutes)) return undefined;
  if (minutes <= 0) return 0;
  return `${Math.round(minutes)}m`;
}

const FIRST_BYTE_TIMEOUT_MS = 5 * 60_000; // cold model load can be slow on CPU / low RAM
const IDLE_TIMEOUT_MS = 180_000; // allow slower CPU token pauses during long answers

function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && 'name' in err && (err as { name?: string }).name === 'AbortError');
}

/** Tell the model which tag it is running as, so it does not guess (or copy an earlier model). */
export function withModelName(systemPrompt: string, model: string): string {
  return `${systemPrompt}\n\nThe model you are running as is "${model}". If asked which model you are, give that name, even if earlier messages say otherwise.`;
}

export async function streamLocalGemmaChat({
  config,
  messages,
  transportHint,
  signal: externalSignal,
  onToken,
  onThinking,
  onFirstByte,
  onStats,
  firstByteTimeoutMs = FIRST_BYTE_TIMEOUT_MS,
  idleTimeoutMs = IDLE_TIMEOUT_MS,
}: StreamGemmaOptions): Promise<string> {
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  if (!isLoopbackBaseUrl(baseUrl)) {
    throw new Error('Blocked non-local endpoint. Configure a localhost or 127.0.0.1 URL.');
  }

  const numCtx = config.contextTokens ?? 8192;
  const maxTokens = (config.maxTokens ?? 2048) + thinkingHeadroom(config);
  const payload =
    config.kind === 'ollama'
      ? {
          model: config.selectedModel,
          messages,
          stream: true,
          // Ollama only: skip the reasoning phase entirely (much faster on CPU-only machines).
          ...(config.reasoning === 'off' ? { think: false } : {}),
          // Keep the model (and its prompt cache) resident between questions.
          ...(keepAliveValue(config.keepAliveMinutes) !== undefined
            ? { keep_alive: keepAliveValue(config.keepAliveMinutes) }
            : {}),
          options: {
            temperature: config.temperature,
            num_predict: maxTokens,
            num_ctx: numCtx,
          },
        }
      : {
          model: config.selectedModel,
          messages,
          stream: true,
          temperature: config.temperature,
          max_tokens: maxTokens,
          // Ask for token counts in the final chunk (servers that do not know the field ignore it).
          stream_options: { include_usage: true },
        };

  // Watchdog: abort (with a readable error) if the runtime goes silent instead of hanging forever.
  const controller = new AbortController();
  const signal = controller.signal;
  let stalled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const armWatchdog = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      stalled = true;
      controller.abort();
    }, ms);
  };
  const onExternalAbort = () => controller.abort();
  if (externalSignal.aborted) {
    controller.abort();
  } else {
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    armWatchdog(firstByteTimeoutMs);
  }

  try {
    let response: Response | null = null;

    if (transportHint !== 'proxy') {
      try {
        const directPath = config.kind === 'openai' ? '/v1/chat/completions' : '/api/chat';
        // Keep any actual HTTP response (including 4xx model errors) so real runtime errors surface.
        response = await fetch(`${baseUrl}${directPath}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal,
        });
      } catch (err) {
        if (isAbortError(err)) {
          throw err;
        }
        response = null;
      }
    }

    if (!response) {
      response = await fetch('/api/local-ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baseUrl,
          kind: config.kind,
          payload,
        }),
        signal,
      });
    }

    if (!response.ok || !response.body) {
      let errDetail = `Local Gemma runtime error (HTTP ${response.status})`;
      try {
        const errJson = await response.json();
        if (errJson?.error) errDetail = typeof errJson.error === 'string' ? errJson.error : errJson.error.message || errDetail;
      } catch {
        // ignore
      }
      throw new Error(errDetail);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let accumulated = '';
    let thinking = '';
    let doneReason = '';
    let gotFirstByte = false;
    const stats: GenerationStats = {};
    const streamStartedAt = Date.now();
    const num = (v: unknown): number | undefined =>
      typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
    const nsToMs = (v: unknown): number | undefined => {
      const n = num(v);
      return n === undefined ? undefined : Math.round(n / 1e6);
    };

    const processLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line) return;

      if (config.kind === 'ollama') {
        try {
          const parsed = JSON.parse(line) as {
            message?: { content?: string; thinking?: string };
            error?: string;
            done_reason?: string;
            prompt_eval_count?: number;
            eval_count?: number;
            load_duration?: number;
            prompt_eval_duration?: number;
            eval_duration?: number;
          };
          if (parsed.error) throw new Error(parsed.error);
          if (parsed.done_reason) doneReason = parsed.done_reason;
          const evalMs = nsToMs(parsed.eval_duration);
          stats.promptTokens = num(parsed.prompt_eval_count) ?? stats.promptTokens;
          stats.completionTokens = num(parsed.eval_count) ?? stats.completionTokens;
          stats.loadMs = nsToMs(parsed.load_duration) ?? stats.loadMs;
          stats.promptEvalMs = nsToMs(parsed.prompt_eval_duration) ?? stats.promptEvalMs;
          if (stats.completionTokens && evalMs) {
            stats.tokensPerSecond = Math.round((stats.completionTokens / (evalMs / 1000)) * 10) / 10;
          }
          if (parsed.message?.thinking) {
            thinking += parsed.message.thinking;
            onThinking?.(thinking);
          }
          if (parsed.message?.content) {
            accumulated += parsed.message.content;
            onToken(accumulated);
          }
        } catch (err) {
          if (err instanceof Error && line.includes('"error"')) {
            throw err;
          }
        }
      } else {
        if (!line.startsWith('data:')) return;
        const dataStr = line.slice(5).trim();
        if (dataStr === '[DONE]') return;
        try {
          const parsed = JSON.parse(dataStr) as {
            choices?: Array<{
              delta?: { content?: string; reasoning?: string; reasoning_content?: string };
              finish_reason?: string | null;
            }>;
            error?: { message?: string };
            usage?: { prompt_tokens?: number; completion_tokens?: number };
            timings?: {
              prompt_n?: number;
              prompt_ms?: number;
              predicted_n?: number;
              predicted_per_second?: number;
            };
          };
          if (parsed.error?.message) {
            throw new Error(parsed.error.message);
          }
          stats.promptTokens = num(parsed.usage?.prompt_tokens) ?? num(parsed.timings?.prompt_n) ?? stats.promptTokens;
          stats.completionTokens =
            num(parsed.usage?.completion_tokens) ?? num(parsed.timings?.predicted_n) ?? stats.completionTokens;
          stats.promptEvalMs = num(parsed.timings?.prompt_ms) ?? stats.promptEvalMs;
          const pps = num(parsed.timings?.predicted_per_second);
          if (pps) stats.tokensPerSecond = Math.round(pps * 10) / 10;
          const reasoning =
            parsed.choices?.[0]?.delta?.reasoning_content ?? parsed.choices?.[0]?.delta?.reasoning;
          if (reasoning) {
            thinking += reasoning;
            onThinking?.(thinking);
          }
          if (parsed.choices?.[0]?.finish_reason) doneReason = parsed.choices[0].finish_reason;
          const chunk = parsed.choices?.[0]?.delta?.content;
          if (chunk) {
            accumulated += chunk;
            onToken(accumulated);
          }
        } catch (err) {
          if (err instanceof Error && line.includes('"error"')) {
            throw err;
          }
        }
      }
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!gotFirstByte) {
        gotFirstByte = true;
        onFirstByte?.();
      }
      armWatchdog(idleTimeoutMs);
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        processLine(line);
      }
    }

    buffer += decoder.decode();
    if (buffer.trim()) {
      processLine(buffer);
    }

    if (stats.promptTokens !== undefined || stats.completionTokens !== undefined) {
      // Runtimes that only report counts (no eval timings): derive speed from wall-clock time.
      if (stats.tokensPerSecond === undefined && stats.completionTokens) {
        const seconds = (Date.now() - streamStartedAt - (stats.loadMs ?? 0) - (stats.promptEvalMs ?? 0)) / 1000;
        if (seconds > 0.2) stats.tokensPerSecond = Math.round((stats.completionTokens / seconds) * 10) / 10;
      }
      onStats?.(stats);
    }

    if (!accumulated.trim() && thinking.trim()) {
      if (doneReason === 'length' || !doneReason) {
        throw new Error(
          'The model used its entire token budget on reasoning and produced no answer. Increase "Max tokens" in Model Setup and retry.'
        );
      }
      throw new Error(
        'The model finished reasoning without producing a final answer. Try rephrasing or increasing "Max tokens" in Model Setup.'
      );
    }

    if (!accumulated.trim() && !thinking.trim() && config.reasoning === 'off' && config.kind === 'ollama') {
      throw new Error(
        'The model returned an empty answer with Reasoning turned off. Some Gemma builds need reasoning on: set Reasoning to "Auto" in Model Setup and retry.'
      );
    }

    return accumulated;
  } catch (err) {
    if (stalled) {
      throw new Error(
        'The local model stopped responding (no data received). Check that Ollama is running and the model fits in RAM, then retry.'
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
    externalSignal.removeEventListener('abort', onExternalAbort);
  }
}
