import { expect, test, vi } from 'vitest';
import {
  AgentProtocolError,
  authorizeTool,
  parseAgentAction,
  supportedModel,
  toolIds,
  toolRegistry,
  WorkersAIProvider,
  type ProviderInput,
} from '../../packages/agent-runtime/src/index.js';

const validInput: ProviderInput = {
  model: supportedModel,
  messages: [
    { role: 'system', content: 'Return one JSON object following the agreed protocol.' },
    { role: 'user', content: 'Synthetic lead data.' },
  ],
  maxOutputTokens: 300,
};

function binding(response: Response | Promise<Response>) {
  const run = vi.fn(() => Promise.resolve(response));
  return { run, provider: new WorkersAIProvider({ run: run as unknown as Ai['run'] }, 50) };
}

function completion(content: string, finish = 'stop') {
  return {
    choices: [{ index: 0, finish_reason: finish, message: { role: 'assistant', content, reasoning_content: 'Omit this field' } }],
    usage: { prompt_tokens: 123, completion_tokens: 17, total_tokens: 140 },
  };
}

test('parses a fully validated, scoped action and rejects partial or out-of-protocol responses', () => {
  expect(parseAgentAction('{"kind":"tool","tool":"get_lead","args":{}}'))
    .toEqual({ kind: 'tool', tool: 'get_lead', args: {} });
  const rejected = [
    '{"kind":"tool","tool":"delete_all","args":{}}',
    '{"kind":"tool","tool":"get_lead","args":{"leadId":"another-lead"}}',
    '{"kind":"tool","tool":"get_lead","args":{"__proto__":{"role":"owner"}}}',
    '{"kind":"tool","tool":"get_linked_deal","args":{},"organizationId":"another-organization"}',
    '{"kind":"tool","tool":"classify_lead","args":{"category":"sales","priority":100}}',
    '{"kind":"tool","tool":"classify_lead","args":{"category":"sales","priority":"normal","role":"owner"}}',
    '{"kind":"tool","tool":"save_reply_draft","args":{"draft":"<script>mistake</script>"}}',
    '{"kind":"tool","tool":"save_reply_draft","args":{"draft":"Гарантируем доставку за 2 дня и 1000 руб."}}',
    JSON.stringify({ kind: 'tool', tool: 'save_reply_draft', args: { draft: 'x'.repeat(1201) } }),
    JSON.stringify({ kind: 'final', summary: 'x'.repeat(4097) }),
    '```json\n{"kind":"final","summary":"No extraction from fenced text."}\n```',
    '{"kind":"final","summary":"unfinished JSON"',
    '{"kind":"final","summary":"complete JSON followed by text"} extra',
    '{"kind":"final","summary":"first"}\n{"kind":"final","summary":"second"}',
  ];
  for (const value of rejected) expect(() => parseAgentAction(value)).toThrow(AgentProtocolError);

  expect(toolRegistry.get_lead.result.parse({ status: 'processed', hasMessage: true }))
    .toEqual({ status: 'processed', hasMessage: true });
  expect(toolRegistry.get_lead.result.safeParse({ status: 'processed', hasMessage: true, email: 'masked@example.test' }).success)
    .toBe(false);
  expect(toolRegistry.get_linked_deal.result.safeParse({ linked: false, stage: 'won' }).success).toBe(false);
});

test('intersects all three authorization dimensions and never accepts a role from an action', () => {
  const allowed = { tool: 'classify_lead', role: 'manager', allowedTools: toolIds, activeTools: toolIds, agentEnabled: true } as const;
  expect(authorizeTool(allowed)).toBe(true);
  expect(authorizeTool({ ...allowed, role: 'viewer' })).toBe(false);
  expect(authorizeTool({ ...allowed, role: null })).toBe(false);
  expect(authorizeTool({ ...allowed, agentEnabled: false })).toBe(false);
  expect(authorizeTool({ ...allowed, allowedTools: ['get_lead'] })).toBe(false);
  expect(authorizeTool({ ...allowed, activeTools: ['get_lead'] })).toBe(false);
  expect(authorizeTool({ ...allowed, tool: 'get_lead', role: 'viewer' })).toBe(true);
  expect(authorizeTool({ ...allowed, tool: 'get_lead', role: 'demo' })).toBe(false);
});

test('calls the documented Workers AI binding and returns only observed content and token usage', async () => {
  const content = '{"kind":"final","summary":"Проверка завершена."}';
  const { run, provider } = binding(Response.json(completion(content)));
  expect(await provider.run(validInput)).toEqual({ content, usage: { inputTokens: 123, outputTokens: 17 } });
  expect(run).toHaveBeenCalledOnce();
  expect(run).toHaveBeenCalledWith(
    supportedModel,
    expect.objectContaining({ max_completion_tokens: 300, response_format: { type: 'json_object' }, store: false, stream: false,
      chat_template_kwargs: { enable_thinking: false } }),
    expect.objectContaining({ returnRawResponse: true, signal: expect.any(AbortSignal) }),
  );

  const noUsage = binding(Response.json({ choices: completion(content).choices }));
  expect(await noUsage.provider.run(validInput)).toEqual({ content });
  const malformedUsage = binding(Response.json({ ...completion(content), usage: { prompt_tokens: -1 } }));
  expect(await malformedUsage.provider.run(validInput)).toEqual({ content });
});

test('fails closed for absent binding, unapproved model, native tool calls and truncated content', async () => {
  await expect(new WorkersAIProvider(undefined).run(validInput))
    .rejects.toMatchObject({ code: 'AI_UNAVAILABLE', retryable: false });
  const invalidModel = binding(Response.json(completion('unused')));
  await expect(invalidModel.provider.run({ ...validInput, model: '@unsupported/model' }))
    .rejects.toMatchObject({ code: 'AI_UNAVAILABLE', retryable: false });
  expect(invalidModel.run).not.toHaveBeenCalled();
  await expect(invalidModel.provider.run({ ...validInput, messages: [{ role: 'user', content: 'x'.repeat(17_000) }] }))
    .rejects.toMatchObject({ code: 'AI_PROVIDER_ERROR', retryable: false });
  expect(invalidModel.run).not.toHaveBeenCalled();

  const truncated = binding(Response.json(completion('{"kind":"final","summary":"Short."}', 'length')));
  await expect(truncated.provider.run(validInput)).rejects.toMatchObject({ code: 'AI_INVALID_OUTPUT', retryable: true });
  const nativeTool = Response.json({ choices: [{
    index: 0, finish_reason: 'stop',
    message: { role: 'assistant', content: '{"kind":"final","summary":"No."}', tool_calls: [{ type: 'function' }] },
  }] });
  await expect(binding(nativeTool).provider.run(validInput)).rejects.toMatchObject({ code: 'AI_INVALID_OUTPUT' });
  const giantBody = Response.json({ ...completion('too big'), unused: 'x'.repeat(25_000) });
  await expect(binding(giantBody).provider.run(validInput)).rejects.toMatchObject({ code: 'AI_INVALID_OUTPUT' });
});

test('separates transient rate limits and upstream failures from daily quota and billing errors', async () => {
  const rate = Response.json({ internalCode: 3040 }, { status: 429, headers: { 'Retry-After': '61' } });
  await expect(binding(rate).provider.run(validInput))
    .rejects.toMatchObject({ code: 'AI_RATE_LIMIT', retryable: true, retryAfterSeconds: 61 });
  const quota = Response.json({ errors: [{ code: 3036 }] }, { status: 429 });
  await expect(binding(quota).provider.run(validInput))
    .rejects.toMatchObject({ code: 'AI_QUOTA_EXCEEDED', retryable: false });
  await expect(binding(new Response('service unavailable', { status: 503 })).provider.run(validInput))
    .rejects.toMatchObject({ code: 'AI_TRANSIENT', retryable: true });
  const forbidden = Response.json({ internalCode: 5035 }, { status: 403 });
  await expect(binding(forbidden).provider.run(validInput))
    .rejects.toMatchObject({ code: 'AI_UNAVAILABLE', retryable: false });
});

test('aborts a timed-out invocation and honors cancellation independently', async () => {
  const neverCompletes = new Promise<Response>(() => undefined);
  const timed = binding(neverCompletes);
  await expect(timed.provider.run(validInput)).rejects.toMatchObject({ code: 'AI_TIMEOUT', retryable: false });

  const cancelled = binding(neverCompletes);
  const controller = new AbortController();
  const pending = cancelled.provider.run({ ...validInput, signal: controller.signal });
  controller.abort();
  await expect(pending).rejects.toMatchObject({ code: 'AI_CANCELLED', retryable: false });
  expect(cancelled.run).toHaveBeenCalledOnce();
});

test('keeps an unknown transport result terminal when the binding throws without an HTTP response', async () => {
  const run = vi.fn(async () => { throw new Error('Synthetic transport interruption'); });
  const provider = new WorkersAIProvider({ run: run as unknown as Ai['run'] });
  await expect(provider.run(validInput)).rejects.toMatchObject({ code: 'AI_RESULT_UNKNOWN', retryable: false });
  expect(run).toHaveBeenCalledOnce();
});
