/**
 * Configuración del proveedor de IA. Todos hablan el formato de chat de OpenAI
 * (Gemini, OpenAI, Groq y Ollama lo exponen), así cambiar de proveedor es
 * cambiar variables de entorno, no código.
 */
export type AiProviderName = 'gemini' | 'openai' | 'groq' | 'ollama' | 'custom';

export interface AiConfig {
  enabled: boolean;
  provider: AiProviderName;
  baseUrl: string;
  apiKey: string | null;
  /** Modelo para chat, clasificación e insights. */
  model: string;
  /** Modelo con visión para tickets (por defecto, el mismo). */
  visionModel: string;
  timeoutMs: number;
  /** USD por millón de tokens, para estimar costo por consulta (0 = desconocido/gratis). */
  costInputPerMTok: number;
  costOutputPerMTok: number;
}

const PRESETS: Record<
  Exclude<AiProviderName, 'custom'>,
  { baseUrl: string; model: string }
> = {
  // Flash estable más reciente según la documentación de Gemini (consultada el 29/11/2026). Tiene capa gratuita.
  gemini: {
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-3.8-flash',
  },
  openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1-mini' },
  groq: {
    baseUrl: 'https://api.groq.com/openai/v1',
    model: 'llama-3.3-70b-versatile',
  },
  ollama: { baseUrl: 'http://localhost:11434/v1', model: 'llama3.1' },
};

export function loadAiConfig(env: NodeJS.ProcessEnv = process.env): AiConfig {
  const provider = (env.AI_PROVIDER ?? 'gemini') as AiProviderName;
  const preset = provider === 'custom' ? null : PRESETS[provider];
  const apiKey =
    env.AI_API_KEY ||
    (provider === 'gemini' ? env.GEMINI_API_KEY : undefined) ||
    null;
  const baseUrl = (env.AI_BASE_URL || preset?.baseUrl || '').replace(/\/$/, '');
  const model = env.AI_MODEL || preset?.model || '';
  // Ollama local no necesita clave; el resto sí.
  const enabled = !!baseUrl && !!model && (provider === 'ollama' || !!apiKey);
  return {
    enabled,
    provider,
    baseUrl,
    apiKey,
    model,
    visionModel: env.AI_VISION_MODEL || model,
    timeoutMs: Number(env.AI_TIMEOUT_MS) || 45_000,
    costInputPerMTok: Number(env.AI_COST_INPUT_PER_MTOK) || 0,
    costOutputPerMTok: Number(env.AI_COST_OUTPUT_PER_MTOK) || 0,
  };
}
