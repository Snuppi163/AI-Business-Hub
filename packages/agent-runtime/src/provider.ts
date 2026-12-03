import { z } from 'zod';
import { agentModel } from '../../shared/src/agents.js';

export const supportedModel = agentModel;
const defaultTimeoutMs = 15_000;
const maxProviderInputBytes = 16_384;
const maxProviderBodyBytes = 24_576;

export interface AgentMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ProviderInput {
  model: string;
  messages: readonly AgentMessage[];
  maxOutputTokens: number;
  signal?: AbortSignal;
}

export interface ProviderOutput {
  content: string;
  usage?: { inputTokens: number; outputTokens: number };
}

export interface AIProvider {
  run(input: ProviderInput): Promise<ProviderOutput>;
}

export type AIErrorCode =
  | 'AI_UNAVAILABLE'
  | 'AI_QUOTA_EXCEEDED'
  | 'AI_RATE_LIMIT'
  | 'AI_TIMEOUT'
  | 'AI_RESULT_UNKNOWN'
  | 'AI_TRANSIENT'
  | 'AI_INVALID_OUTPUT'
  | 'AI_PROVIDER_ERROR'
  | 'AI_CANCELLED';

export class AIProviderError extends Error {
  constructor(
    readonly code: AIErrorCode,
    readonly retryable: boolean,
    readonly retryAfterSeconds?: number,
  ) {
    super(code);
    this.name = 'AIProviderError';
  }
}

const completionSchema = z.object({
  choices: z.array(z.object({
    index: z.literal(0),
    finish_reason: z.literal('stop'),
    message: z.object({
      role: z.literal('assistant'),
      content: z.string().min(1).max(4096),
      refusal: z.null().optional(),
      tool_calls: z.array(z.never()).max(0).optional(),
      function_call: z.null().optional(),
    }),
  })).length(1),
  usage: z.unknown().optional(),
});
const usageSchema = z.object({
  prompt_tokens: z.int().nonnegative(),
  completion_tokens: z.int().nonnegative(),
});

const internalErrorCode = z.union([z.number(), z.string()]).transform(String);
const errorSchema = z.object({
  internalCode: internalErrorCode.optional(),
  errors: z.array(z.object({ code: internalErrorCode })).max(20).optional(),
});

async function readJson(response: Response, limit: number): Promise<unknown> {
  if (!response.body) throw new AIProviderError('AI_INVALID_OUTPUT', true);
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let size = 0;
  let complete = false;

  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > limit) throw new AIProviderError('AI_INVALID_OUTPUT', true);
      text += decoder.decode(chunk.value, { stream: true });
    }
    complete = true;
    return JSON.parse(text + decoder.decode()) as unknown;
  } catch (error) {
    if (error instanceof AIProviderError) throw error;
    throw new AIProviderError('AI_INVALID_OUTPUT', true);
  } finally {
    if (!complete) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function retryAfter(response: Response) {
  const value = response.headers.get('Retry-After')?.trim();
  if (!value) return undefined;
  const seconds = /^\d+$/.test(value) ? Number(value) : Math.ceil((Date.parse(value) - Date.now()) / 1000);
  if (!Number.isFinite(seconds)) return undefined;
  return Math.max(0, seconds);
}

async function providerFailure(response: Response): Promise<AIProviderError> {
  const delay = retryAfter(response);
  if (response.status === 429) {
    const payload = errorSchema.safeParse(await readJson(response, 4096).catch(() => null));
    const code = payload.data?.internalCode ?? payload.data?.errors?.[0]?.code;
    if (code === '3036') return new AIProviderError('AI_QUOTA_EXCEEDED', false);
    return new AIProviderError('AI_RATE_LIMIT', true, delay);
  }

  await response.body?.cancel().catch(() => undefined);
  if (response.status === 408 || response.status === 504) return new AIProviderError('AI_TIMEOUT', true, delay);
  if (response.status >= 500) return new AIProviderError('AI_TRANSIENT', true, delay);
  if ([401, 403, 404, 410].includes(response.status)) return new AIProviderError('AI_UNAVAILABLE', false);
  return new AIProviderError('AI_PROVIDER_ERROR', false);
}

async function untilAbort<T>(operation: Promise<T>, signal: AbortSignal) {
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export class WorkersAIProvider implements AIProvider {
  constructor(
    private readonly binding: Pick<Ai, 'run'> | undefined,
    private readonly timeoutMs = defaultTimeoutMs,
  ) {}

  async run(input: ProviderInput): Promise<ProviderOutput> {
    if (!this.binding || input.model !== supportedModel) throw new AIProviderError('AI_UNAVAILABLE', false);
    if (input.signal?.aborted) throw new AIProviderError('AI_CANCELLED', false);
    if (!Number.isInteger(input.maxOutputTokens) || input.maxOutputTokens < 1 || input.maxOutputTokens > 1200) {
      throw new AIProviderError('AI_PROVIDER_ERROR', false);
    }
    if (input.messages.length === 0 || input.messages.length > 40
      || new TextEncoder().encode(JSON.stringify(input.messages)).length > maxProviderInputBytes) {
      throw new AIProviderError('AI_PROVIDER_ERROR', false);
    }

    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
    try {
      const response = await untilAbort(this.binding.run(supportedModel, {
        messages: [...input.messages],
        max_completion_tokens: input.maxOutputTokens,
        response_format: { type: 'json_object' },
        chat_template_kwargs: { enable_thinking: false },
        n: 1,
        store: false,
        stream: false,
      }, { returnRawResponse: true, signal }), signal);
      if (!response.ok) throw await untilAbort(providerFailure(response), signal);

      const parsed = completionSchema.safeParse(await untilAbort(readJson(response, maxProviderBodyBytes), signal));
      const first = parsed.data?.choices[0];
      if (!first) throw new AIProviderError('AI_INVALID_OUTPUT', true);

      const usage = usageSchema.safeParse(parsed.data?.usage);
      const output: ProviderOutput = { content: first.message.content };
      if (usage.success) output.usage = { inputTokens: usage.data.prompt_tokens, outputTokens: usage.data.completion_tokens };
      return output;
    } catch (error) {
      if (input.signal?.aborted) throw new AIProviderError('AI_CANCELLED', false);
      if (timeout.aborted) throw new AIProviderError('AI_TIMEOUT', false);
      if (error instanceof AIProviderError) throw error;
      throw new AIProviderError('AI_RESULT_UNKNOWN', false);
    }
  }
}
