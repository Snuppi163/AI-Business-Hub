import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { agentConfigSchema, agentModel, agentRunDetailSchema, agentRunSchema, agentTools } from '../../packages/shared/src/agents';
import { leadListSchema, sourceSchema } from '../../packages/shared/src/intake';
import { startFixtureRuntime, type Fixtures } from '../support/runtime';

type Member = Fixtures['owner'] & { cookie: string };
type Run = ReturnType<typeof agentRunSchema.parse>;
let runtime: Awaited<ReturnType<typeof startFixtureRuntime>>;
let owner: Member;
let other: Member;
let viewer: Member;
let source: ReturnType<typeof sourceSchema.parse>;
let config: ReturnType<typeof agentConfigSchema.parse>;

async function call(path: string, method = 'GET', payload?: object, actor?: Member, extra?: HeadersInit) {
  const headers = new Headers(extra);
  if (method !== 'GET') headers.set('Origin', runtime.origin);
  if (payload !== undefined) headers.set('Content-Type', 'application/json');
  if (actor) {
    headers.set('Cookie', actor.cookie);
    headers.set('X-Workspace-Id', actor.organizationId);
    headers.set('X-Workspace-User', actor.userId);
  }
  return fetch(runtime.origin + path, { method, headers, body: payload === undefined ? undefined : JSON.stringify(payload) });
}
async function signIn(member: Fixtures['owner']) {
  const response = await call('/api/auth/login', 'POST', { accessKey: member.accessKey });
  expect(response.status).toBe(200);
  return { ...member, cookie: response.headers.get('set-cookie')!.split(';')[0]! };
}
function keyed(key = randomUUID()) {
  return { 'Idempotency-Key': key };
}
function api(path: string, method = 'GET', payload?: object, actor = owner, more?: HeadersInit) {
  return call('/api/agents' + path, method, payload, actor, more);
}
async function changeConfig(change: Partial<typeof config>) {
  const send = await api('/config', 'PATCH', { ...config, ...change });
  expect(send.status).toBe(200);
  config = agentConfigSchema.parse(await send.json());
}
async function lead(subject: string, message = 'Нужна помощь. Совпадение с другими данными проверяется в D1.') {
  const response = await call('/api/public/leads/' + source.id, 'POST', {
    name: 'Тестовый контакт', email: 'agent-test@example.test', subject,
    message, consent: true, formVersion: source.version,
  }, undefined, keyed());
  expect(response.status).toBe(201);
  expect((await call('/api/intake/events/process', 'POST', undefined, owner)).status).toBe(200);
  const list = await call('/api/intake/leads?q=' + encodeURIComponent(subject), 'GET', undefined, owner);
  const result = leadListSchema.parse(await list.json()).items.find((item) => item.subject === subject);
  expect(result?.status).toBe('processed');
  return result!;
}
async function begin(leadId: string, actor = owner) {
  const result = await api('/runs', 'POST', { leadId }, actor, keyed());
  expect(result.status).toBe(201);
  return agentRunSchema.parse(await result.json());
}
async function detail(run: Run) {
  const result = await api('/runs/' + run.id);
  expect(result.status).toBe(200);
  return agentRunDetailSchema.parse(await result.json());
}
function act(run: Run, operation = 'advance', body?: object, actor = owner) {
  return api(`/runs/${run.id}/${operation}`, 'POST', body, actor);
}
async function advance(run: Run) {
  const response = await act(run);
  expect(response.status).toBe(200);
}
async function ready(run: Run) {
  await runtime.query(`UPDATE agent_runs SET due_at = unixepoch() WHERE id = '${run.id}'`);
}

beforeAll(async () => {
  runtime = await startFixtureRuntime({ entry: 'tests/support/agent-worker.ts', scheduled: true });
  [owner, other, viewer] = await Promise.all([
    signIn(runtime.fixtures.owner), signIn(runtime.fixtures.secondOwner), signIn(runtime.fixtures.viewer),
  ]);
  expect(await (await api('')).json()).toEqual({ available: false, config: null });
  expect((await api('/smoke', 'POST', undefined, owner, { 'X-Test-Without-AI': '1' })).status).toBe(503);
  expect((await api('/smoke', 'POST', undefined, viewer)).status).toBe(403);
  expect((await api('/smoke', 'POST')).status).toBe(200);
  const setting = await api('/config', 'PATCH', {
    name: 'Lead Assistant', description: 'Сценарий теста', instructions: 'Уточняйте требования.',
    tools: agentTools, model: agentModel, maxSteps: 5, maxToolCalls: 8,
    contextBytes: 6000, outputTokens: 384, maxEstimatedUnits: 700,
    approvalRequired: true, enabled: true, autoEnabled: false, version: 0,
  });
  expect(setting.status).toBe(200);
  config = agentConfigSchema.parse(await setting.json());
  source = sourceSchema.parse(await (await call('/api/intake/sources', 'POST', {
    name: 'Форма агента', active: true, consentText: 'Согласен на обработку данных.',
  }, owner, keyed())).json());
}, 55_000);
afterAll(async () => { await runtime?.dispose(); });
beforeEach(async () => {
  // Each scenario receives an independent budget window in this disposable D1 fixture.
  await runtime.query('DELETE FROM agent_budget');
}, 15_000);

test('uses step budgets, strict single-use approval, stable links, and persistent trace', async () => {
  const input = await lead('normal');
  const key = randomUUID();
  const created = await Promise.all([
    api('/runs', 'POST', { leadId: input.id }, owner, keyed(key)),
    api('/runs', 'POST', { leadId: input.id }, owner, keyed(key)),
  ]);
  expect(created.map((response) => response.status).sort()).toEqual([200, 201]);
  const run = agentRunSchema.parse(await created[0]!.json());
  expect((await api('/runs', 'POST', { leadId: input.id }, owner, keyed())).status).toBe(409);
  expect((await api('/runs/' + run.id, 'GET', undefined, other)).status).toBe(404);
  expect((await api('/runs', 'POST', { leadId: input.id }, viewer, keyed())).status).toBe(403);
  expect((await api('/runs/' + run.id + '/advance', 'POST', undefined, owner, { 'X-Test-Without-AI': '1' })).status).toBe(503);
  let testedApproval = false;
  for (let count = 0; count < 16; count++) {
    const current = await detail(run);
    if (current.run.status === 'completed') break;
    if (current.run.status === 'waiting_approval') {
      const action = current.actions.find((entry) => entry.status === 'waiting_approval')!;
      expect(action.argsPreview).toBeTruthy();
      expect((await act(run, 'approve', { actionId: action.id, argsHash: '0'.repeat(64) })).status).toBe(409);
      expect((await act(run, 'approve', { actionId: action.id, argsHash: action.argsHash }, viewer)).status).toBe(403);
      expect((await act(run, 'approve', { actionId: action.id, argsHash: action.argsHash })).status).toBe(200);
      expect((await act(run, 'approve', { actionId: action.id, argsHash: action.argsHash })).status).toBe(409);
      testedApproval = true;
      continue;
    }
    await advance(run);
  }
  expect(testedApproval).toBe(true);
  const stored = await detail(run);
  expect(stored.run).toMatchObject({ status: 'completed', toolsUsed: 4, step: 4, leadId: input.id });
  expect(stored.run.estimatedUnits).toBeGreaterThan(0);
  expect(stored.calls).toHaveLength(4);
  expect(stored.calls.every((call) => call.inputTokens === 100 && call.outputTokens === 40)).toBe(true);
  expect(stored.actions.map((action) => action.tool)).toEqual(['get_lead', 'classify_lead', 'ensure_followup_task', 'save_reply_draft']);
  expect(stored.actions.every((action) => action.status === 'applied' && action.argsPreview === null)).toBe(true);
  expect(stored.output).toMatchObject({ category: 'sales', priority: 'normal', replyDraft: expect.stringContaining('Уточните') });
  expect(await runtime.query(`SELECT id FROM tasks WHERE lead_id = '${input.id}' AND origin = 'lead'`)).toHaveLength(1);
  expect(await runtime.query(`SELECT deal_id FROM leads WHERE id = '${input.id}'`)).toEqual([{ deal_id: input.dealId }]);
  expect(await runtime.query(`SELECT calls, estimated_units FROM agent_budget
    WHERE scope = 'organization' AND scope_id = '${owner.organizationId}' AND day_start = unixepoch() - unixepoch() % 86400`))
    .toEqual([{ calls: 4, estimated_units: stored.run.estimatedUnits }]);
  expect(await (await api('/metrics')).json()).toEqual({
    total: 1, completed: 1, failed: 0, active: 0, todayUnits: stored.run.estimatedUnits, todayCalls: 4, dailyLimit: 500,
  });
  expect(await (await api('/metrics', 'GET', undefined, other)).json()).toMatchObject({ total: 0, todayCalls: 0 });
  const retry = await api(`/runs/${run.id}/retry`, 'POST', undefined, owner, keyed());
  expect(retry.status).toBe(201);
  const next = agentRunSchema.parse(await retry.json());
  expect(next.retryOf).toBe(run.id);
  expect(await detail(run)).toEqual(stored);
  expect((await act(next, 'cancel')).status).toBe(200);
}, 35_000);

test('bounds invalid JSON, forbidden resource arguments, unknown tools and provider 429', async () => {
  for (const subject of ['malformed', 'unknown', 'scope', '429', 'timeout']) {
    const input = await lead(subject);
    const run = await begin(input.id);
    await advance(run);
    expect((await detail(run)).run.status).toBe('pending');
    await ready(run);
    await advance(run);
    const stored = await detail(run);
    expect(stored.run).toMatchObject({ status: 'failed', step: 0, toolsUsed: 0 });
    expect(stored.calls).toHaveLength(2);
    expect(stored.actions).toEqual([]);
    expect(stored.output).toBeNull();
  }
}, 45_000);

test('honors cancellation during inference and rejects expired claim tokens', async () => {
  const input = await lead('cancel');
  const run = await begin(input.id);
  const request = act(run);
  let running = false;
  for (let index = 0; index < 20 && !running; index++) {
    const current = await detail(run);
    running = current.run.status === 'running' && current.calls.some((call) => call.status === 'reserved');
    if (!running) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect(running).toBe(true);
  expect((await act(run, 'cancel')).status).toBe(200);
  await request;
  expect((await detail(run)).run.status).toBe('cancelled');
  expect((await detail(run)).calls).toMatchObject([{ status: 'interrupted', errorCode: 'AI_CANCELLED' }]);
  expect((await detail(run)).actions).toEqual([]);

  const stale = await begin(input.id);
  const claim = await (await call('/__agent/claim', 'POST', { organizationId: owner.organizationId, runId: stale.id })).json<{ id: string }>();
  await runtime.query(`UPDATE agent_runs SET lease_until = unixepoch() - 1 WHERE id = '${stale.id}'`);
  expect(await (await call('/__agent/process', 'POST', claim)).json()).toBe(false);
  await advance(stale);
  expect((await detail(stale)).calls).toHaveLength(1);
  expect((await act(stale, 'cancel')).status).toBe(200);
}, 30_000);

test('checks current tool policy and frozen configuration before applying a saved proposal', async () => {
  const input = await lead('policy');
  const run = await begin(input.id);
  const snapshot = config.version;
  await advance(run);
  expect((await detail(run)).actions[0]).toMatchObject({ tool: 'get_lead', status: 'pending' });
  await changeConfig({ tools: config.tools.filter((tool) => tool !== 'get_lead') });
  await advance(run);
  const stopped = await detail(run);
  expect(stopped.run).toMatchObject({ status: 'failed', toolsUsed: 0, configVersion: snapshot, errorCode: 'TOOL_DENIED' });
  await changeConfig({ tools: [...agentTools] });
  const revoked = await begin(input.id);
  await changeConfig({ enabled: false });
  await advance(revoked);
  expect((await detail(revoked)).run).toMatchObject({ status: 'failed', errorCode: 'AGENT_PERMISSION_REVOKED' });
  await changeConfig({ enabled: true });
});

test('reserves budget atomically, fails closed at the cap and leaves CRM intact', async () => {
  const input = await lead('budget');
  const run = await begin(input.id);
  await runtime.query(`INSERT INTO agent_budget (day_start, scope, scope_id, estimated_units, calls)
    VALUES (unixepoch() - unixepoch() % 86400, 'organization', '${owner.organizationId}', 500, 1)`);
  await advance(run);
  const result = await detail(run);
  expect(result.run).toMatchObject({ status: 'quota_exceeded', errorCode: 'AI_BUDGET_EXHAUSTED' });
  expect(result.calls).toEqual([]);
  expect(await runtime.query(`SELECT id FROM tasks WHERE lead_id = '${input.id}' AND origin = 'lead'`)).toHaveLength(1);
}, 20_000);

test('terminates an expired approval and rejects replay of the same action and hash', async () => {
  await changeConfig({ tools: ['classify_lead'] });
  const input = await lead('classify');
  const run = await begin(input.id);
  await advance(run);
  await advance(run);
  const [action] = (await detail(run)).actions;
  expect(action?.status).toBe('waiting_approval');
  const decision = { actionId: action!.id, argsHash: action!.argsHash };
  expect((await act(run, 'approve', decision)).status).toBe(200);
  await runtime.query(`UPDATE agent_actions SET approval_until = unixepoch() - 1 WHERE id = '${action!.id}'`);
  await advance(run);
  const after = await detail(run);
  expect(after.run).toMatchObject({ status: 'failed', errorCode: 'APPROVAL_EXPIRED', toolsUsed: 0 });
  expect(after.actions[0]?.status).toBe('rejected');
  expect(after.output).toBeNull();
  expect((await act(run, 'approve', decision)).status).toBe(409);
  await changeConfig({ tools: [...agentTools] });
}, 25_000);

test('keeps the reservation if D1 cannot save the model reply and never automatically repeats an uncertain call', async () => {
  const input = await lead('reply persistence failure');
  const run = await begin(input.id);
  await runtime.query(`
    CREATE TRIGGER test_agent_reply_failure BEFORE INSERT ON agent_actions WHEN NEW.run_id = '${run.id}'
    BEGIN SELECT RAISE(ABORT, 'TEST_REPLY_PERSISTENCE_FAILURE'); END
  `);
  try {
    expect((await act(run)).status).toBe(500);
    const abandoned = await detail(run);
    expect(abandoned.run.status).toBe('running');
    expect(abandoned.calls).toMatchObject([{ status: 'reserved', attempt: 1 }]);
    expect(abandoned.actions).toEqual([]);
  } finally {
    await runtime.query('DROP TRIGGER test_agent_reply_failure');
  }
  await runtime.query(`UPDATE agent_runs SET lease_until = unixepoch() - 1 WHERE id = '${run.id}'`);
  await advance(run);
  const stopped = await detail(run);
  expect(stopped.run).toMatchObject({ status: 'failed', errorCode: 'AI_RESULT_UNKNOWN', step: 0 });
  expect(stopped.calls).toMatchObject([{ status: 'interrupted', attempt: 1 }]);
  expect(stopped.run.estimatedUnits).toBe(stopped.calls[0]!.estimatedUnits);
  expect(stopped.output).toBeNull();
  expect(await runtime.query(`SELECT id FROM tasks WHERE lead_id = '${input.id}'`)).toHaveLength(1);
}, 25_000);

test('rolls back a failed tool transaction and allows one application when reclaiming a saved proposal', async () => {
  await changeConfig({ approvalRequired: false, tools: ['classify_lead'] });
  const input = await lead('classify');
  const first = await begin(input.id);
  await advance(first);
  await runtime.query(`
    CREATE TRIGGER test_agent_tool_failure BEFORE INSERT ON agent_lead_outputs WHEN NEW.run_id = '${first.id}'
    BEGIN SELECT RAISE(ABORT, 'TEST_TOOL_PERSISTENCE_FAILURE'); END
  `);
  try {
    await advance(first);
    const failed = await detail(first);
    expect(failed.run).toMatchObject({ status: 'failed', errorCode: 'TOOL_ERROR', toolsUsed: 0 });
    expect(failed.actions[0]?.status).toBe('rejected');
    expect(failed.output).toBeNull();
  } finally {
    await runtime.query('DROP TRIGGER test_agent_tool_failure');
  }

  const retry = await api(`/runs/${first.id}/retry`, 'POST', undefined, owner, keyed());
  expect(retry.status).toBe(201);
  const second = agentRunSchema.parse(await retry.json());
  await advance(second);
  const scoped = { organizationId: owner.organizationId, runId: second.id };
  const old = await (await call('/__agent/claim', 'POST', scoped)).json<{ token: string }>();
  expect(old.token).toBeTruthy();
  await runtime.query(`UPDATE agent_runs SET lease_until = unixepoch() - 1 WHERE id = '${second.id}'`);
  const live = await (await call('/__agent/claim', 'POST', scoped)).json<{ token: string }>();
  expect(live.token).not.toBe(old.token);
  expect(await (await call('/__agent/process', 'POST', old)).json()).toBe(false);
  const concurrent = await Promise.all([call('/__agent/process', 'POST', live), call('/__agent/process', 'POST', live)]);
  await Promise.all(concurrent.map((response) => response.json()));
  const result = await detail(second);
  expect(result.run).toMatchObject({ status: 'pending', step: 1, toolsUsed: 1 });
  expect(result.calls).toHaveLength(1);
  expect(result.output).toMatchObject({ category: 'sales', priority: 'high' });
  expect(result.actions.map((action) => action.status)).toEqual(['applied']);
  expect((await detail(first)).output).toBeNull();
  expect((await act(second, 'cancel')).status).toBe(200);
  await changeConfig({ approvalRequired: true, tools: [...agentTools] });
}, 30_000);

test('detects credential-shaped input, duplicate tool proposals, and step exhaustion', async () => {
  const sanitized = await begin((await lead('redaction',
    'Свяжитесь по test@example.test. Токен: synthetic-secret. Материалы https://example.test/path.')).id);
  await advance(sanitized);
  expect((await detail(sanitized)).actions).toMatchObject([{ status: 'pending', tool: 'get_lead' }]);
  expect((await act(sanitized, 'cancel')).status).toBe(200);

  const repeated = await begin((await lead('repeat')).id);
  await advance(repeated);
  await advance(repeated);
  await advance(repeated);
  const result = await detail(repeated);
  expect(result.run).toMatchObject({ status: 'pending', toolsUsed: 1, errorCode: 'AI_INVALID_OUTPUT' });
  expect(result.actions).toHaveLength(1);
  expect((await act(repeated, 'cancel')).status).toBe(200);

  await changeConfig({ maxSteps: 1 });
  const limited = await begin((await lead('one step')).id);
  await advance(limited);
  await advance(limited);
  const pending = (await detail(limited)).actions[0]!;
  expect(pending).toMatchObject({ tool: 'classify_lead', status: 'waiting_approval' });
  expect((await act(limited, 'approve', { actionId: pending.id, argsHash: pending.argsHash })).status).toBe(200);
  await advance(limited);
  await advance(limited);
  const stopped = await detail(limited);
  expect(stopped.run).toMatchObject({ status: 'failed', step: 1, toolsUsed: 1, errorCode: 'STEP_LIMIT' });
  expect(stopped.calls).toHaveLength(1);
  await changeConfig({ maxSteps: 5 });
});

test.each(['recovers', 'fails'])('diagnoses a third-step output failure and %s within the same attempt budget', async (outcome) => {
  const run = await begin((await lead(`third step ${outcome}`)).id);
  for (let count = 0; count < 4; count++) await advance(run);
  const classification = (await detail(run)).actions[1]!;
  expect(classification).toMatchObject({ tool: 'classify_lead', status: 'waiting_approval' });
  expect((await act(run, 'approve', { actionId: classification.id, argsHash: classification.argsHash })).status).toBe(200);
  await advance(run);

  await advance(run);
  const pending = await detail(run);
  expect(pending.run).toMatchObject({ status: 'pending', step: 2, errorCode: 'AI_INVALID_OUTPUT' });
  expect(pending.calls.at(-1)).toMatchObject({ step: 3, attempt: 1, errorCode: 'AI_OUTPUT_EARLY_COMPLETION', outputTokens: 183 });
  expect(pending.output).toMatchObject({ category: 'sales', priority: 'normal', recommendation: null, replyDraft: null });
  await ready(run);
  await advance(run);

  if (outcome === 'fails') {
    const failed = await detail(run);
    expect(failed.run).toMatchObject({ status: 'failed', step: 2, errorCode: 'AI_INVALID_OUTPUT' });
    expect(failed.calls.at(-1)).toMatchObject({ step: 3, attempt: 2, errorCode: 'AI_OUTPUT_ARGUMENTS', outputTokens: 20 });
    expect(failed.actions).toHaveLength(2);
    expect(failed.output).toEqual(pending.output);
    await expect.poll(runtime.getLogs).toContain('AI_OUTPUT_ARGUMENTS');
    expect(runtime.getLogs()).not.toContain('Классификация выполнена.');
    return;
  }

  for (const tool of ['ensure_followup_task', 'save_reply_draft']) {
    await advance(run);
    const action = (await detail(run)).actions.at(-1)!;
    expect(action).toMatchObject({ tool, status: 'waiting_approval' });
    expect((await act(run, 'approve', { actionId: action.id, argsHash: action.argsHash })).status).toBe(200);
    await advance(run);
    if (tool === 'ensure_followup_task') await advance(run);
  }
  await advance(run);
  const completed = await detail(run);
  expect(completed.run).toMatchObject({ status: 'completed', toolsUsed: 4 });
  expect(completed.calls.filter((call) => call.step === 3)).toMatchObject([
    { attempt: 1, status: 'failed' }, { attempt: 2, status: 'completed' },
  ]);
  expect(completed.output).toMatchObject({ recommendation: 'Уточнить требования.', replyDraft: expect.stringContaining('Уточните') });
}, 30_000);

test.each([
  { label: 'tight step limits', maxSteps: 3, maxToolCalls: 3, maxEstimatedUnits: 700, category: 'sales' },
  { label: 'tight unit budget', maxSteps: 5, maxToolCalls: 8, maxEstimatedUnits: 100, category: 'review' },
])('saves all three approved outputs before optional reads with $label', async (scenario) => {
  const { label, category, ...limits } = scenario;
  await changeConfig(limits);
  try {
    const run = await begin((await lead(label)).id);
    for (const tool of ['classify_lead', 'ensure_followup_task', 'save_reply_draft']) {
      await advance(run);
      await advance(run);
      const action = (await detail(run)).actions.at(-1)!;
      expect(action).toMatchObject({ tool, status: 'waiting_approval' });
      expect((await act(run, 'approve', { actionId: action.id, argsHash: action.argsHash })).status).toBe(200);
      await advance(run);
    }
    await advance(run);
    const completed = await detail(run);
    expect(completed.run).toMatchObject({
      status: 'completed', step: 3, toolsUsed: 3, errorCode: category === 'review' ? 'NEEDS_INFORMATION' : null,
    });
    expect(completed.calls).toHaveLength(3);
    expect(completed.output).toMatchObject({
      category, priority: 'normal', recommendation: 'Уточнить требования.', replyDraft: expect.stringContaining('Уточните'),
    });
  } finally {
    await changeConfig({ maxSteps: 5, maxToolCalls: 8, maxEstimatedUnits: 700 });
  }
}, 30_000);

test('honors a provider Retry-After beyond ten minutes', async () => {
  const run = await begin((await lead('long retry')).id);
  const now = Math.floor(Date.now() / 1000);
  await advance(run);
  const delayed = await detail(run);
  expect(delayed.run).toMatchObject({ status: 'pending', errorCode: 'AI_RATE_LIMIT' });
  expect(delayed.run.dueAt).toBeGreaterThanOrEqual(now + 3600);
  expect((await act(run)).status).toBe(409);
  expect((await act(run, 'cancel')).status).toBe(200);
});

test('uses current member privileges and isolates a manager from another initiator’s execution', async () => {
  const input = await lead('member access');
  await runtime.query(`UPDATE organization_members SET role = 'manager' WHERE user_id = '${viewer.userId}'`);
  try {
    const personal = await begin(input.id);
    expect((await act(personal, 'advance', undefined, viewer)).status).toBe(409);
    expect((await act(personal, 'cancel')).status).toBe(200);

    const started = await begin(input.id, viewer);
    await advance(started);
    await runtime.query(`UPDATE organization_members SET role = 'viewer' WHERE user_id = '${viewer.userId}'`);
    await advance(started);
    const denied = await detail(started);
    expect(denied.run).toMatchObject({ status: 'failed', toolsUsed: 0, errorCode: 'AGENT_PERMISSION_REVOKED' });
    expect(denied.actions[0]?.status).toBe('rejected');
    expect(denied.output).toBeNull();
  } finally {
    await runtime.query(`UPDATE organization_members SET role = 'viewer' WHERE user_id = '${viewer.userId}'`);
  }
}, 25_000);

test('schedules only leads created after explicit opt-in and stops when the provider verification expires', async () => {
  const old = await lead('before automatic opt-in');
  expect((await call('/__scheduled')).status).toBe(200);
  expect(await runtime.query(`SELECT id FROM agent_runs WHERE lead_id = '${old.id}'`)).toEqual([]);
  await changeConfig({ autoEnabled: true, tools: ['get_lead'], maxSteps: 1 });
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const fresh = await lead('needs info');
  expect((await call('/__scheduled')).status).toBe(200);
  const candidates = await runtime.query<{ id: string }>(`SELECT id FROM agent_runs WHERE lead_id = '${fresh.id}' AND source = 'automatic'`);
  expect(candidates).toHaveLength(1);
  expect(await runtime.query(`SELECT id FROM agent_runs WHERE lead_id = '${old.id}'`)).toEqual([]);
  expect((await call('/__scheduled')).status).toBe(200);
  const completedResponse = await api('/runs/' + candidates[0]!.id);
  const completed = agentRunDetailSchema.parse(await completedResponse.json());
  expect(completed.run).toMatchObject({ status: 'completed', errorCode: 'NEEDS_INFORMATION' });
  expect(completed.calls).toHaveLength(1);

  const active = await begin((await lead('expired verification')).id);
  await runtime.query(`UPDATE agent_provider_smokes SET created_at = unixepoch() - 8 * 86400
    WHERE organization_id = '${owner.organizationId}' AND status = 'verified'`);
  expect(await (await api('')).json()).toMatchObject({ available: false });
  expect((await act(active)).status).toBe(503);
  expect((await call('/__scheduled')).status).toBe(200);
  const stopped = await detail(active);
  expect(stopped.run).toMatchObject({ status: 'failed', errorCode: 'AI_UNAVAILABLE' });
  expect(stopped.calls).toHaveLength(0);
}, 25_000);
