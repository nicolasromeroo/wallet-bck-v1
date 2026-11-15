import { Injectable, Logger } from '@nestjs/common';
import { AiConfig, loadAiConfig } from './ai.config';

/** Mensajes en formato chat de OpenAI (lo hablan Gemini, OpenAI, Groq y Ollama). */
export type ChatContent =
  | string
  | Array<
      | { type: 'text'; text: string }
      | { type: 'image_url'; image_url: { url: string } }
    >;

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export type ChatMessage =
  | { role: 'system' | 'user'; content: ChatContent }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ChatRequest {
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  /** Salida estructurada: JSON Schema que la respuesta debe cumplir. */
  jsonSchema?: { name: string; schema: Record<string, unknown> };
  temperature?: number;
  maxTokens?: number;
  model?: string;
}

export interface ChatResponse {
  content: string | null;
  toolCalls: ToolCall[];
  usage: { inputTokens: number; outputTokens: number };
  model: string;
}

export class AiProviderError extends Error {
  constructor(
    message: string,
    readonly kind:
      | 'not_configured'
      | 'timeout'
      | 'rate_limited'
      | 'auth'
      | 'bad_response'
      | 'upstream',
    readonly status?: number,
  ) {
    super(message);
  }
}

/** Interfaz para poder sustituir el proveedor (y usar uno falso en tests). */
export abstract class LlmProvider {
  abstract readonly config: AiConfig;
  abstract chat(req: ChatRequest): Promise<ChatResponse>;
}

const RETRIES = 2;

/**
 * Cliente HTTP mínimo para el endpoint `/chat/completions` compatible con OpenAI.
 * Timeout por request, reintentos con backoff ante 429/5xx/timeouts, y errores
 * tipados. Nunca loguea el contenido de los mensajes (son datos financieros).
 */
@Injectable()
export class OpenAiCompatibleProvider extends LlmProvider {
  private readonly logger = new Logger('LlmProvider');
  readonly config = loadAiConfig();

  async chat(req: ChatRequest): Promise<ChatResponse> {
    if (!this.config.enabled) {
      throw new AiProviderError(
        'La IA no está configurada (falta AI_API_KEY).',
        'not_configured',
      );
    }
    const body: Record<string, unknown> = {
      model: req.model ?? this.config.model,
      messages: req.messages,
      temperature: req.temperature ?? 0.2,
      ...(req.maxTokens && { max_tokens: req.maxTokens }),
      ...(req.tools?.length && { tools: req.tools, tool_choice: 'auto' }),
      ...(req.jsonSchema && {
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: req.jsonSchema.name,
            schema: req.jsonSchema.schema,
            strict: true,
          },
        },
      }),
    };

    let lastError: AiProviderError | null = null;
    for (let attempt = 0; attempt <= RETRIES; attempt++) {
      if (attempt > 0)
        await sleep(800 * 2 ** (attempt - 1) + Math.random() * 300);
      try {
        return await this.once(body);
      } catch (e) {
        lastError =
          e instanceof AiProviderError
            ? e
            : new AiProviderError(String(e), 'upstream');
        const retryable = ['timeout', 'rate_limited', 'upstream'].includes(
          lastError.kind,
        );
        if (!retryable) throw lastError;
        this.logger.warn(
          `Reintento ${attempt + 1}/${RETRIES}: ${lastError.kind}`,
        );
      }
    }
    throw lastError!;
  }

  private async once(body: Record<string, unknown>): Promise<ChatResponse> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.config.timeoutMs);
    let res: Response;
    try {
      res = await fetch(`${this.config.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.config.apiKey && {
            Authorization: `Bearer ${this.config.apiKey}`,
          }),
        },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch (e) {
      throw new AiProviderError(
        (e as Error).name === 'AbortError'
          ? 'Tiempo de espera agotado'
          : 'No se pudo conectar',
        (e as Error).name === 'AbortError' ? 'timeout' : 'upstream',
      );
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      // El cuerpo del error del proveedor no incluye datos del usuario; se recorta igual.
      const detail = (await res.text().catch(() => '')).slice(0, 300);
      const kind =
        res.status === 429
          ? 'rate_limited'
          : res.status === 401 || res.status === 403
            ? 'auth'
            : res.status >= 500
              ? 'upstream'
              : 'bad_response';
      throw new AiProviderError(
        `Proveedor respondió ${res.status}: ${detail}`,
        kind,
        res.status,
      );
    }

    const json = (await res.json()) as {
      model?: string;
      choices?: {
        message?: { content?: string | null; tool_calls?: ToolCall[] };
      }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const msg = json.choices?.[0]?.message;
    if (!msg)
      throw new AiProviderError('Respuesta sin contenido', 'bad_response');
    return {
      content: msg.content ?? null,
      toolCalls: (msg.tool_calls ?? []).map((t, i) => ({
        ...t,
        id: t.id || `call_${i}`,
        type: 'function',
      })),
      usage: {
        inputTokens: json.usage?.prompt_tokens ?? 0,
        outputTokens: json.usage?.completion_tokens ?? 0,
      },
      model: json.model ?? String(body.model),
    };
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
