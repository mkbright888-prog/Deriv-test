import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import type { LLMProvider } from './types.js';

export interface ProviderStats {
  provider: LLMProvider;
  configured: boolean;
  calls: number;
  failures: number;
  lastLatencyMs: number | null;
  lastError: string | null;
}

const providerStats: Record<Exclude<LLMProvider, 'QUANT_FALLBACK'>, ProviderStats> = {
  GEMINI: {
    provider: 'GEMINI',
    configured: Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY'),
    calls: 0,
    failures: 0,
    lastLatencyMs: null,
    lastError: null,
  },
  GROQ: {
    provider: 'GROQ',
    configured: Boolean(process.env.GROQ_API_KEY),
    calls: 0,
    failures: 0,
    lastLatencyMs: null,
    lastError: null,
  },
  NVIDIA: {
    provider: 'NVIDIA',
    configured: Boolean(process.env.NVIDIA_API_KEY),
    calls: 0,
    failures: 0,
    lastLatencyMs: null,
    lastError: null,
  },
};

let geminiClient: GoogleGenAI | null = null;

function getGeminiClient(): GoogleGenAI | null {
  const key = process.env.GEMINI_API_KEY;
  if (!key || key === 'MY_GEMINI_API_KEY') return null;
  if (!geminiClient) {
    geminiClient = new GoogleGenAI({
      apiKey: key,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return geminiClient;
}

let routerConfig = {
  llmEnabled: true,
  enableGemini: true,
  enableGroq: true,
  enableNvidia: true,
  llmTimeoutMs: 2500,
};

export function setLLMRouterConfig(cfg: Partial<typeof routerConfig>): void {
  routerConfig = { ...routerConfig, ...cfg };
  refreshConfiguredFlags();
}

function refreshConfiguredFlags(): void {
  providerStats.GEMINI.configured = Boolean(
    routerConfig.llmEnabled &&
      routerConfig.enableGemini &&
      process.env.GEMINI_API_KEY &&
      process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY'
  );
  providerStats.GROQ.configured = Boolean(
    routerConfig.llmEnabled && routerConfig.enableGroq && process.env.GROQ_API_KEY
  );
  providerStats.NVIDIA.configured = Boolean(
    routerConfig.llmEnabled && routerConfig.enableNvidia && process.env.NVIDIA_API_KEY
  );
}

export function getLLMRouterStatus(): ProviderStats[] {
  refreshConfiguredFlags();
  return [providerStats.GEMINI, providerStats.GROQ, providerStats.NVIDIA];
}

async function callGeminiJson<T>(systemInstruction: string, prompt: string): Promise<T> {
  const ai = getGeminiClient();
  if (!ai) throw new Error('GEMINI_API_KEY not configured');

  const t0 = Date.now();
  providerStats.GEMINI.calls++;
  try {
    const callPromise = ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: prompt,
      config: {
        systemInstruction,
        responseMimeType: 'application/json',
      },
    });
    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('Gemini timeout')), Math.max(1500, routerConfig.llmTimeoutMs))
    );
    const response = await Promise.race([callPromise, timeoutPromise]);
    const text = (response.text ?? '').trim();
    if (!text) throw new Error('Empty Gemini response');
    const cleaned = text.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
    const parsed = JSON.parse(cleaned) as T;
    providerStats.GEMINI.lastLatencyMs = Date.now() - t0;
    providerStats.GEMINI.lastError = null;
    return parsed;
  } catch (err) {
    providerStats.GEMINI.failures++;
    providerStats.GEMINI.lastError = err instanceof Error ? err.message : String(err);
    throw err;
  }
}

async function callOpenAICompatibleJson<T>(
  provider: 'GROQ' | 'NVIDIA',
  endpoint: string,
  apiKey: string,
  model: string,
  systemInstruction: string,
  prompt: string
): Promise<T> {
  const t0 = Date.now();
  providerStats[provider].calls++;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(2000, routerConfig.llmTimeoutMs));
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: `${systemInstruction}\nRespond ONLY with valid JSON.` },
          { role: 'user', content: prompt },
        ],
        response_format: { type: 'json_object' },
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (!resp.ok) {
      const errBody = await resp.text().catch(() => '');
      throw new Error(`${provider} HTTP ${resp.status}: ${errBody.slice(0, 140)}`);
    }

    const data = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const raw = data.choices?.[0]?.message?.content ?? '';
    if (!raw) throw new Error(`Empty ${provider} response`);
    const cleaned = raw.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
    const parsed = JSON.parse(cleaned) as T;
    providerStats[provider].lastLatencyMs = Date.now() - t0;
    providerStats[provider].lastError = null;
    return parsed;
  } catch (err) {
    providerStats[provider].failures++;
    providerStats[provider].lastError = err instanceof Error ? err.message : String(err);
    throw err;
  }
}

/**
 * Shared mutual-responsibility LLM router across Gemini, Groq, and Nvidia NIM.
 * Tries preferred provider first, then automatically fails over to other configured
 * providers with exponential backoff before gracefully yielding to deterministic fallback.
 */
export async function routeJsonPrompt<T>(
  preferredProvider: Exclude<LLMProvider, 'QUANT_FALLBACK'>,
  systemInstruction: string,
  prompt: string,
  deterministicFallback: () => T
): Promise<{ data: T; providerUsed: LLMProvider }> {
  refreshConfiguredFlags();

  const order: Array<Exclude<LLMProvider, 'QUANT_FALLBACK'>> = [
    preferredProvider,
    ...(['GEMINI', 'GROQ', 'NVIDIA'] as const).filter((p) => p !== preferredProvider),
  ];

  const activeOrder = order.filter((p) => providerStats[p].configured);

  for (let i = 0; i < activeOrder.length; i++) {
    const provider = activeOrder[i];
    try {
      if (provider === 'GEMINI') {
        const data = await callGeminiJson<T>(systemInstruction, prompt);
        return { data, providerUsed: 'GEMINI' };
      }
      if (provider === 'GROQ' && process.env.GROQ_API_KEY) {
        const data = await callOpenAICompatibleJson<T>(
          'GROQ',
          'https://api.groq.com/openai/v1/chat/completions',
          process.env.GROQ_API_KEY,
          'llama-3.3-70b-versatile',
          systemInstruction,
          prompt
        );
        return { data, providerUsed: 'GROQ' };
      }
      if (provider === 'NVIDIA' && process.env.NVIDIA_API_KEY) {
        const data = await callOpenAICompatibleJson<T>(
          'NVIDIA',
          'https://integrate.api.nvidia.com/v1/chat/completions',
          process.env.NVIDIA_API_KEY,
          'meta/llama-3.1-405b-instruct',
          systemInstruction,
          prompt
        );
        return { data, providerUsed: 'NVIDIA' };
      }
    } catch {
      // Exponential backoff briefly before failing over to mutual peer provider
      if (i < activeOrder.length - 1) {
        await new Promise((r) => setTimeout(r, 150 * Math.pow(2, i)));
      }
    }
  }

  return { data: deterministicFallback(), providerUsed: 'QUANT_FALLBACK' };
}
