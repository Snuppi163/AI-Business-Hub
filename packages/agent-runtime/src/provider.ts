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
  outputSchema?: Record<string, unknown>;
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

export const outputIssues = [
  'AI_OUTPUT_RESPONSE_JSON', 'AI_OUTPUT_TOO_LARGE', 'AI_OUTPUT_ENVELOPE', 'AI_OUTPUT_TRUNCATED',
  'AI_OUTPUT_REFUSED', 'AI_OUTPUT_NATIVE_TOOL', 'AI_OUTPUT_EMPTY', 'AI_OUTPUT_INVALID_JSON',
  'AI_OUTPUT_ACTION_SCHEMA', 'AI_OUTPUT_UNKNOWN_TOOL', 'AI_OUTPUT_ARGUMENTS',
  'AI_OUTPUT_REPEATED_TOOL', 'AI_OUTPUT_UNEXPECTED_ACTION', 'AI_OUTPUT_EARLY_COMPLETION',
] as const;
export const outputIssueSchema = z.enum(outputIssues);
export type OutputIssue = z.infer<typeof outputIssueSchema>;

export class InvalidAIOutputError extends AIProviderError {
  constructor(readonly issue: OutputIssue, readonly usage?: ProviderOutput['usage'], retryable = true) {
    super('AI_INVALID_OUTPUT', retryable);
    this.name = 'InvalidAIOutputError';
  }
}

const completionSchema = z.object({
  choices: z.array(z.object({
    index: z.literal(0),
    finish_reason: z.string(),
    message: z.unknown(),
  })).length(1),
});
const assistantSchema = z.object({
  role: z.literal('assistant'),
  content: z.string().nullable(),
  refusal: z.string().nullable().optional(),
  tool_calls: z.array(z.unknown()).optional(),
  function_call: z.unknown().optional(),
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
  if (!response.body) throw new InvalidAIOutputError('AI_OUTPUT_RESPONSE_JSON');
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
      if (size > limit) throw new InvalidAIOutputError('AI_OUTPUT_TOO_LARGE');
      try {
        text += decoder.decode(chunk.value, { stream: true });
      } catch {
        throw new InvalidAIOutputError('AI_OUTPUT_RESPONSE_JSON');
      }
    }
    complete = true;
    try {
      return JSON.parse(text + decoder.decode()) as unknown;
    } catch {
      throw new InvalidAIOutputError('AI_OUTPUT_RESPONSE_JSON');
    }
  } finally {
    if (!complete) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function decodeCompletion(payload: unknown): ProviderOutput {
  const reported = z.object({ usage: usageSchema.optional() }).safeParse(payload);
  const counts = reported.data?.usage;
  const usage = counts ? { inputTokens: counts.prompt_tokens, outputTokens: counts.completion_tokens } : undefined;
  const first = completionSchema.safeParse(payload).data?.choices[0];
  if (!first) throw new InvalidAIOutputError('AI_OUTPUT_ENVELOPE', usage);
  if (first.finish_reason === 'length') throw new InvalidAIOutputError('AI_OUTPUT_TRUNCATED', usage);
  if (first.finish_reason === 'content_filter') throw new InvalidAIOutputError('AI_OUTPUT_REFUSED', usage, false);
  if (first.finish_reason === 'tool_calls' || first.finish_reason === 'function_call') {
    throw new InvalidAIOutputError('AI_OUTPUT_NATIVE_TOOL', usage);
  }
  const message = assistantSchema.safeParse(first.message).data;
  if (first.finish_reason !== 'stop' || !message) throw new InvalidAIOutputError('AI_OUTPUT_ENVELOPE', usage);
  if (typeof message.refusal === 'string') throw new InvalidAIOutputError('AI_OUTPUT_REFUSED', usage, false);
  if (message.tool_calls?.length || message.function_call != null) throw new InvalidAIOutputError('AI_OUTPUT_NATIVE_TOOL', usage);
  if (!message.content?.trim()) throw new InvalidAIOutputError('AI_OUTPUT_EMPTY', usage);
  if (message.content.length > 4096) throw new InvalidAIOutputError('AI_OUTPUT_TOO_LARGE', usage);
  return usage ? { content: message.content, usage } : { content: message.content };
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
        response_format: input.outputSchema
          ? { type: 'json_schema', json_schema: { name: 'lead_assistant_step', schema: input.outputSchema, strict: true } }
          : { type: 'json_object' },
        chat_template_kwargs: { enable_thinking: false },
        temperature: 0,
        n: 1,
        store: false,
        stream: false,
      }, { returnRawResponse: true, signal }), signal);
      if (!response.ok) throw await untilAbort(providerFailure(response), signal);

      return decodeCompletion(await untilAbort(readJson(response, maxProviderBodyBytes), signal));
    } catch (error) {
      if (input.signal?.aborted) throw new AIProviderError('AI_CANCELLED', false);
      if (timeout.aborted) throw new AIProviderError('AI_TIMEOUT', false);
      if (error instanceof AIProviderError) throw error;
      throw new AIProviderError('AI_RESULT_UNKNOWN', false);
    }
  }
}
