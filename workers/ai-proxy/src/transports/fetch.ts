import type { ZodSchema } from 'zod';
import type { StructuredOutputContract } from '../../../../data/schema/structured-output-contract.js';
import { UpstreamHttpError } from './errors.js';
import type {
  Transport,
  TransportRequest,
  TransportResult,
  StreamChunk,
} from './types.js';

function toAnthropicMessages(messages: TransportRequest['messages']) {
  return messages.map((m) => ({
    role: m.role === 'assistant' ? 'assistant' : ('user' as const),
    content: m.content,
  }));
}

function mapAnthropicResponse(payload: Record<string, unknown>): TransportResult {
  const contentBlocks = (payload.content as Array<Record<string, unknown>> | undefined) ?? [];
  const usage = (payload.usage as Record<string, unknown> | undefined) ?? {};

  const content = contentBlocks
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => String(block.text))
    .join('');

  return {
    content,
    usage: {
      inputTokens: Number(usage.input_tokens ?? 0),
      outputTokens: Number(usage.output_tokens ?? 0),
    },
    finishReason: (payload.stop_reason as string | undefined) ?? 'stop',
    raw: payload,
  };
}

function mapOpenAIResponse(payload: Record<string, unknown>): TransportResult {
  const choices = (payload.choices as Array<Record<string, unknown>> | undefined) ?? [];
  const firstChoice = choices[0] ?? {};
  const message = (firstChoice.message as Record<string, unknown> | undefined) ?? {};
  const usage = (payload.usage as Record<string, unknown> | undefined) ?? {};

  return {
    content: (message.content as string | undefined) ?? '',
    usage: {
      inputTokens: Number(usage.prompt_tokens ?? 0),
      outputTokens: Number(usage.completion_tokens ?? 0),
    },
    finishReason: (firstChoice.finish_reason as string | undefined) ?? 'stop',
    raw: payload,
  };
}

export class FetchTransport implements Transport {
  readonly name = 'fetch';

  async complete(request: TransportRequest): Promise<TransportResult> {
    const isAnthropic = request.providerId === 'anthropic';

    if (isAnthropic) {
      return this.completeAnthropic(request);
    }
    return this.completeOpenAI(request);
  }

  async *stream(request: TransportRequest): AsyncGenerator<StreamChunk> {
    const isAnthropic = request.providerId === 'anthropic';

    // Anthropic streaming not implemented in fetch fallback — yield complete response
    if (isAnthropic) {
      const result = await this.completeAnthropic(request);
      yield { done: false, delta: result.content };
      yield { done: true, delta: '', usage: result.usage, finishReason: result.finishReason };
      return;
    }

    const messages = request.system
      ? [{ role: 'system', content: request.system }, ...request.messages]
      : request.messages;

    const response = await fetch(`${request.baseURL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${request.apiKey}`,
      },
      body: JSON.stringify({
        model: request.modelId,
        messages,
        max_tokens: request.maxTokens,
        temperature: request.temperature,
        response_format: request.responseFormat === 'json' ? { type: 'json_object' } : undefined,
        stream: true,
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new UpstreamHttpError(response.status, errorText, request.providerId, request.apiKey);
    }

    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error('No response body for streaming');
    }

    const decoder = new TextDecoder();
    let buffer = '';

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data: ')) continue;
          const data = trimmed.slice(6);
          if (data === '[DONE]') continue;

          try {
            const parsed = JSON.parse(data) as Record<string, unknown>;
            const choices = (parsed.choices as Array<Record<string, unknown>>) ?? [];
            const delta = (choices[0]?.delta as Record<string, unknown>) ?? {};
            const content = (delta.content as string) ?? '';
            if (content) {
              yield { done: false, delta: content };
            }
          } catch {
            // Skip malformed SSE lines
          }
        }
      }
    } finally {
      reader.releaseLock();
    }

    // Usage is not available from raw SSE streaming — the OpenAI-compatible
    // stream format doesn't reliably include usage in SSE events.
    yield { done: true, delta: '' };
  }

  async generateStructured<T>(
    request: TransportRequest,
    _schema: ZodSchema<T>,
    _contract?: StructuredOutputContract,
  ): Promise<TransportResult> {
    // FetchTransport doesn't have SDK-level structured generation.
    // Fall back to complete() with json response format — the client-side
    // ProxyAdapter.generateStructured() validates against the schema.
    return this.complete({ ...request, responseFormat: 'json' });
  }

  private async completeAnthropic(request: TransportRequest): Promise<TransportResult> {
    const response = await fetch(`${request.baseURL}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': request.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: request.modelId,
        system: request.system,
        messages: toAnthropicMessages(request.messages),
        max_tokens: request.maxTokens ?? 4096,
        temperature: request.temperature,
        stream: false,
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new UpstreamHttpError(response.status, errorText, request.providerId, request.apiKey);
    }

    const raw = (await response.json()) as Record<string, unknown>;
    return mapAnthropicResponse(raw);
  }

  private async completeOpenAI(request: TransportRequest): Promise<TransportResult> {
    const messages = request.system
      ? [{ role: 'system', content: request.system }, ...request.messages]
      : request.messages;

    const response = await fetch(`${request.baseURL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${request.apiKey}`,
      },
      body: JSON.stringify({
        model: request.modelId,
        messages,
        max_tokens: request.maxTokens,
        temperature: request.temperature,
        response_format: request.responseFormat === 'json' ? { type: 'json_object' } : undefined,
        stream: false,
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new UpstreamHttpError(response.status, errorText, request.providerId, request.apiKey);
    }

    const raw = (await response.json()) as Record<string, unknown>;
    return mapOpenAIResponse(raw);
  }
}
