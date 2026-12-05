import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { agentModel, agentSettingsSchema, agentTools } from '../../packages/shared/src/agents';
import { clientSchema, dealSchema } from '../../packages/shared/src/index';
import { leadListSchema, sourceSchema } from '../../packages/shared/src/intake';
import {
  newWorkflowNode, workflowDefinition, workflowLimits, workflowRun, workflowRunDetail, workflowRunList,
  type WorkflowGraph, type WorkflowNode, type WorkflowRun,
} from '../../packages/shared/src/workflows';
import { startFixtureRuntime, type Fixtures } from '../support/runtime';

type Member = Fixtures['owner'] & { cookie: string };
let runtime: Awaited<ReturnType<typeof startFixtureRuntime>>;
let owner: Member;
let other: Member;
let viewer: Member;
const api = '/api/workflows';
const keyed = (key: string = randomUUID()) => ({ 'Idempotency-Key': key });

function request(path: string, method = 'GET', body?: object, actor?: Member, extra?: HeadersInit) {
  const headers = new Headers(extra);
  if (body) headers.set('Content-Type', 'application/json');
  if (method !== 'GET' && !headers.has('Origin')) headers.set('Origin', runtime.origin);
  if (actor) {
    headers.set('Cookie', actor.cookie);
    if (!headers.has('X-Workspace-Id')) headers.set('X-Workspace-Id', actor.organizationId);
    headers.set('X-Workspace-User', actor.userId);
  }
  return fetch(runtime.origin + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
}

async function login(member: Fixtures['owner']): Promise<Member> {
  const res = await request('/api/auth/login', 'POST', { accessKey: member.accessKey });
  expect(res.status).toBe(200);
  return { ...member, cookie: res.headers.get('set-cookie')!.split(';')[0]! };
}

const node = newWorkflowNode;
const task = (title = 'Задача сценария'): WorkflowNode => ({ ...node('task'), type: 'task', config: { title, description: '', priority: 'normal' } });
const start = (config: Extract<WorkflowNode, { type: 'start' }>['config'] = { source: 'manual', context: 'none' }): WorkflowNode =>
  ({ ...node('start'), type: 'start', config });
function chain(...nodes: WorkflowNode[]): WorkflowGraph {
  return { nodes, edges: nodes.slice(1).map((to, i) => ({ from: nodes[i]!.id, to: to.id, port: 'next' })) };
}

async function definition(graph: WorkflowGraph, activate = true) {
  const create = await request(api, 'POST', { name: 'Сценарий', graph }, owner, keyed());
  expect(create.status).toBe(201);
  const item = workflowDefinition.parse(await create.json());
  const publish = await request(`${api}/${item.id}/publish`, 'POST', { revision: item.revision }, owner);
  expect(publish.status, await publish.clone().text()).toBe(200);
  const published = workflowDefinition.parse(await publish.json());
  if (!activate) return published;
  const response = await request(`${api}/${item.id}/state`, 'POST', { revision: published.revision, operation: 'activate' }, owner);
  expect(response.status, await response.clone().text()).toBe(200);
  return workflowDefinition.parse(await response.json());
}

async function begin(item: { id: string; activeVersion: number | null }, target: object = { type: 'none' }, key?: string) {
  const response = await request(`${api}/${item.id}/runs`, 'POST', { version: item.activeVersion, target }, owner, keyed(key));
  expect(response.status, await response.clone().text()).toBe(201);
  return workflowRun.parse(await response.json());
}

async function detail(run: WorkflowRun) {
  const response = await request(`${api}/runs/${run.id}`, 'GET', undefined, owner);
  expect(response.status, await response.clone().text()).toBe(200);
  return workflowRunDetail.parse(await response.json());
}
const act = (run: WorkflowRun, suffix: string, body?: object, actor = owner) =>
  request(`${api}/runs/${run.id}/${suffix}`, 'POST', body, actor);
async function advance(run: WorkflowRun) {
  const response = await act(run, 'advance');
  expect(response.status, await response.clone().text()).toBe(200);
  return workflowRun.parse(await response.json());
}
async function ready(run: WorkflowRun) {
  await runtime.query(`UPDATE workflow_runs SET due_at = unixepoch() WHERE id = '${run.id}' AND finished_at IS NULL`);
}

async function history(item: { id: string }) {
  return workflowRunList.parse(await (await request(`${api}/runs?workflowId=${item.id}`, 'GET', undefined, owner)).json()).items;
}

async function acceptLead(subject: string) {
  const source = sourceSchema.parse(await (await request('/api/intake/sources', 'POST', {
    name: 'Форма автоматизации', active: true, consentText: 'Согласен на обработку тестовых данных.',
  }, owner, keyed())).json());
  expect((await request(`/api/public/leads/${source.id}`, 'POST', {
    name: 'Синтетическая заявка', email: 'workflow-fixture@example.test', subject, message: 'Нужна консультация.',
    consent: true, formVersion: source.version,
  }, undefined, keyed())).status).toBe(201);
}

async function createDeal() {
  const client = clientSchema.parse(await (await request('/api/crm/clients', 'POST', { name: 'CRM Workflow' }, owner, keyed())).json());
  const result = await request('/api/crm/deals', 'POST', { clientId: client.id, amount: 0, title: 'Сделка автоматизации' }, owner, keyed());
  return dealSchema.parse(await result.json());
}

async function enableAgent() {
  const result = agentSettingsSchema.parse(await (await request('/api/agents', 'GET', undefined, owner)).json());
  if (!result.available) expect((await request('/api/agents/smoke', 'POST', undefined, owner)).status).toBe(200);
  if (result.config?.enabled) return;
  const configured = await request('/api/agents/config', 'PATCH', {
    name: 'Lead Assistant', description: '', instructions: '', tools: agentTools, model: agentModel,
    version: result.config?.version ?? 0, maxSteps: 5, maxToolCalls: 8, contextBytes: 6000, outputTokens: 384,
    maxEstimatedUnits: 500, approvalRequired: false, enabled: true, autoEnabled: false,
  }, owner);
  expect(configured.status).toBe(200);
}

beforeAll(async () => {
  runtime = await startFixtureRuntime({ entry: 'tests/support/workflow-worker.ts', scheduled: true });
  [owner, other, viewer] = await Promise.all([login(runtime.fixtures.owner), login(runtime.fixtures.secondOwner), login(runtime.fixtures.viewer)]);
}, 55_000);
afterAll(async () => { await runtime?.dispose(); });
beforeEach(async () => {
  await runtime.query("UPDATE workflows SET active_version = NULL, activated_by = NULL WHERE active_version IS NOT NULL");
  await runtime.query("UPDATE workflow_events SET created_at = created_at - 120 WHERE source = 'manual'");
}, 15_000);

test('publishes, rejects a stale draft, replays an intentional launch once and executes the pinned version', async () => {
  const graph = chain(start(), task('Первая задача'), node('end'));
  const item = await definition(graph);
  const key = randomUUID();
  const run = await begin(item, { type: 'none' }, key);
  const replay = await request(`${api}/${item.id}/runs`, 'POST', { version: item.activeVersion, target: { type: 'none' } }, owner, keyed(key));
  expect(replay.status).toBe(200);
  expect(workflowRun.parse(await replay.json()).id).toBe(run.id);
  expect((await request(`${api}/${item.id}/runs`, 'POST', { version: 2, target: { type: 'none' } }, owner, keyed(key))).status).toBe(409);
  await advance(run);

  const replacement = chain(start(), task('Вторая версия'), node('end'));
  const save = await request(`${api}/${item.id}/draft`, 'PATCH', { name: 'Новый черновик', graph: replacement, revision: item.revision }, owner);
  expect(save.status).toBe(200);
  const draft = workflowDefinition.parse(await save.json());
  expect((await request(`${api}/${item.id}/draft`, 'PATCH', { name: 'Старый черновик', graph, revision: item.revision }, owner)).status).toBe(409);
  const second = await request(`${api}/${item.id}/publish`, 'POST', { revision: draft.revision }, owner);
  expect(workflowDefinition.parse(await second.json())).toMatchObject({ publishedVersion: 2, activeVersion: 1 });

  for (let i = 0; i < 2; i++) await advance(run);
  const history = await detail(run);
  expect(history.run).toMatchObject({ status: 'completed', version: 1 });
  expect(history.steps.map((step) => step.type)).toEqual(['start', 'task', 'end']);
  expect(await runtime.query("SELECT title, origin FROM tasks WHERE title IN ('Первая задача','Вторая версия')"))
    .toEqual([{ title: 'Первая задача', origin: 'manual' }]);
  expect(await runtime.query(`SELECT action FROM workflow_audit WHERE run_id = '${run.id}'`)).toEqual([{ action: 'task.created' }]);
  expect((await act(run, 'advance')).status).toBe(409);
}, 25_000);

test('checks graph, origin, expected workspace and tenant even on direct requests', async () => {
  const graph = { ...chain(start(), node('end')), edges: [] };
  const response = await request(api, 'POST', { name: 'Неполный', graph }, owner, keyed());
  const item = workflowDefinition.parse(await response.json());
  const published = await request(`${api}/${item.id}/publish`, 'POST', { revision: item.revision }, owner);
  expect(published.status).toBe(422);
  expect(await published.json()).toMatchObject({ issues: [{ code: 'PORT_MISSING', nodeId: graph.nodes[0]!.id }] });
  expect((await request(`${api}/${item.id}`, 'GET', undefined, other)).status).toBe(404);
  expect((await request(`${api}/${item.id}/publish`, 'POST', { revision: item.revision }, viewer)).status).toBe(403);
  expect((await request(`${api}/${item.id}/publish`, 'POST', { revision: item.revision }, owner, { Origin: 'https://unrelated.invalid' })).status).toBe(403);
  expect((await request(`${api}/${item.id}/publish`, 'POST', { revision: item.revision }, owner, { 'X-Workspace-Id': other.organizationId })).status).toBe(409);
});

test('restores an interrupted attempt after restart and fences parallel and outdated workers', async () => {
  const effect = task('Без дублей');
  const end = node('end');
  const item = await definition(chain(start(), effect, end));
  const run = await begin(item);
  await advance(run);
  const scope = { organizationId: owner.organizationId, id: run.id, userId: owner.userId };
  const claims = await Promise.all([request('/__workflow/claim', 'POST', scope), request('/__workflow/claim', 'POST', scope)]);
  const [old] = (await Promise.all(claims.map((value) => value.json<{ token: string } | null>()))).filter(Boolean);
  expect(old?.token).toBeTruthy();
  expect(await (await request('/__workflow/begin', 'POST', old!)).json()).toBe(1);
  await runtime.restart();
  await runtime.query(`UPDATE workflow_runs SET due_at = unixepoch() - 1, lease_until = unixepoch() - 1 WHERE id = '${run.id}'`);
  const current = await (await request('/__workflow/claim', 'POST', scope)).json<{ token: string }>();
  expect(current.token).not.toBe(old!.token);
  expect(await (await request('/__workflow/process', 'POST', old!)).json()).toBe(false);
  expect(await (await request('/__workflow/write', 'POST', { claim: old, node: effect, next: end.id })).json()).toBe(false);
  await request('/__workflow/process', 'POST', current);
  expect(await (await request('/__workflow/process', 'POST', current)).json()).toBe(false);
  await advance(run);
  expect((await detail(run)).attempts.map((attempt) => attempt.status)).toContain('interrupted');
  expect(await runtime.query("SELECT count(*) AS n FROM tasks WHERE title = 'Без дублей'")).toEqual([{ n: 1 }]);
}, 38_000);

test('waits durably, validates approval once, and keeps already applied effects when cancelled', async () => {
  const approval = node('approval');
  const graph = chain(start(), node('wait'), approval, task('После одобрения'), node('end'));
  const item = await definition(graph);
  const run = await begin(item);
  await advance(run);
  expect((await advance(run)).status).toBe('delayed');
  expect((await act(run, 'advance')).status).toBe(409);
  await ready(run);
  await advance(run);
  expect((await advance(run)).status).toBe('waiting_approval');
  const pending = (await detail(run)).approval!;
  const action = { nodeId: pending.nodeId, hash: pending.hash };
  expect((await act(run, 'approve', action, other)).status).toBe(404);
  expect((await act(run, 'approve', action, viewer)).status).toBe(403);
  expect((await act(run, 'approve', { ...action, hash: '0'.repeat(64) })).status).toBe(409);
  expect((await act(run, 'approve', action)).status).toBe(200);
  expect((await act(run, 'approve', action)).status).toBe(409);
  await advance(run);
  await advance(run);
  expect((await act(run, 'cancel')).status).toBe(200);
  expect((await act(run, 'cancel')).status).toBe(409);
  const cancelled = await detail(run);
  expect(cancelled.run.status).toBe('cancelled');
  expect(cancelled.steps.find((step) => step.type === 'task')?.status).toBe('completed');
  expect(cancelled.audit.map((entry) => entry.action)).toEqual(['action.approved', 'task.created', 'run.cancelled']);
  expect(await runtime.query(`SELECT status FROM workflow_approvals WHERE run_id = '${run.id}'`)).toEqual([{ status: 'consumed' }]);
  expect((await request(`${api}/runs/${run.id}`, 'GET', undefined, other)).status).toBe(404);
}, 25_000);

test('rejects expired approval and rolls back a task and audit if effect persistence fails', async () => {
  const item = await definition(chain(start(), node('approval'), task('Запрещённая задача'), node('end')));
  const expired = await begin(item);
  await advance(expired);
  await advance(expired);
  const pending = (await detail(expired)).approval!;
  await runtime.query(`UPDATE workflow_approvals SET expires_at = unixepoch() - 1 WHERE run_id = '${expired.id}'`);
  expect((await act(expired, 'approve', { nodeId: pending.nodeId, hash: pending.hash })).status).toBe(409);
  await ready(expired);
  expect(await advance(expired)).toMatchObject({ status: 'failed', errorCode: 'APPROVAL_EXPIRED' });

  const simple = await definition(chain(start(), task('Сбой сохранения результата'), node('end')));
  const run = await begin(simple);
  await advance(run);
  await runtime.query(`
    CREATE TRIGGER workflow_test_fail_result BEFORE INSERT ON workflow_results WHEN NEW.run_id = '${run.id}'
    BEGIN SELECT RAISE(ABORT,'SQLITE_BUSY controlled fixture'); END
  `);
  try {
    expect(await advance(run)).toMatchObject({ status: 'retry', errorCode: 'TEMPORARY_D1' });
    expect(await runtime.query("SELECT id FROM tasks WHERE title = 'Сбой сохранения результата'")).toEqual([]);
    expect(await runtime.query(`SELECT action FROM workflow_audit WHERE run_id = '${run.id}'`)).toEqual([]);
  } finally {
    await runtime.query('DROP TRIGGER workflow_test_fail_result');
  }
  await ready(run);
  await advance(run);
  await advance(run);
  expect((await detail(run)).steps.find((step) => step.type === 'task')).toMatchObject({ attempts: 2, status: 'completed' });
  expect(await runtime.query("SELECT count(*) AS n FROM tasks WHERE title = 'Сбой сохранения результата'")).toEqual([{ n: 1 }]);
}, 25_000);

test('captures the processed lead and waits for Lead Assistant before selecting its outcome', async () => {
  await enableAgent();
  const condition: WorkflowNode = { ...node('condition'), type: 'condition', config: { field: 'agentOutcome', operator: 'eq', value: 'completed' } };
  const branch = task('Дополнительная AI задача');
  const end = node('end');
  const graph = chain(start({ source: 'lead_processed' }), node('agent'), condition);
  graph.nodes.push(branch, end);
  graph.edges.push({ from: condition.id, port: 'yes', to: branch.id }, { from: condition.id, port: 'no', to: end.id }, { from: branch.id, port: 'next', to: end.id });
  const item = await definition(graph);
  await acceptLead('Workflow AI');
  expect(await runtime.query(`SELECT id FROM workflow_runs WHERE workflow_id = '${item.id}'`)).toEqual([]);
  expect((await request('/api/intake/events/process', 'POST', undefined, owner)).status).toBe(200);
  expect((await request('/api/intake/events/process', 'POST', undefined, owner)).status).toBe(200);

  const leads = leadListSchema.parse(await (await request('/api/intake/leads', 'GET', undefined, owner)).json());
  const lead = leads.items.find((entry) => entry.subject === 'Workflow AI')!;
  const runs = await (await request(`${api}/runs?workflowId=${item.id}`, 'GET', undefined, owner)).json<{ items: WorkflowRun[] }>();
  expect(runs.items).toHaveLength(1);
  const run = runs.items[0]!;
  expect(run).toMatchObject({ source: 'lead_processed', leadId: lead.id });
  await advance(run);
  expect((await advance(run)).status).toBe('waiting_agent');
  const waiting = await detail(run);
  expect(waiting.agentRunId).toBeTruthy();
  for (let i = 0; i < 10; i++) {
    const result = await request(`/api/agents/runs/${waiting.agentRunId}/advance`, 'POST', undefined, owner);
    if (result.status === 409) break;
    expect(result.status).toBe(200);
  }
  await ready(run);
  for (let i = 0; i < 4; i++) await advance(run);
  const finished = await detail(run);
  expect(finished.run).toMatchObject({ status: 'completed', agentOutcome: 'completed' });
  expect(finished.steps.find((step) => step.type === 'condition')?.result).toEqual({ kind: 'condition', port: 'yes', missing: false });
  expect(await runtime.query(`SELECT origin FROM tasks WHERE lead_id = '${lead.id}' ORDER BY origin`)).toEqual([{ origin: 'lead' }, { origin: 'manual' }]);
  expect(await runtime.query(`SELECT count(*) AS n FROM agent_runs WHERE lead_id = '${lead.id}'`)).toEqual([{ n: 1 }]);
  expect(runtime.getLogs()).not.toContain('workflow-fixture@example.test');
  expect(runtime.getLogs()).not.toContain('Нужна консультация.');
}, 40_000);

test('captures a stage change once and does not republish the workflow’s stage change as a CRM event', async () => {
  const item = await definition(chain(start({ source: 'deal_stage_changed' }), node('approval'),
    { ...node('stage'), type: 'stage', config: { stage: 'proposal' } }, node('end')));
  const deal = await createDeal();
  const route = `/api/crm/deals/${deal.id}`;
  const payload = { stage: 'qualified', version: 1 };
  expect((await request(route, 'PATCH', payload, owner)).status).toBe(200);
  expect((await request(route, 'PATCH', payload, owner)).status).toBe(409);
  const [run] = await history(item);
  expect(run).toMatchObject({ dealId: deal.id, dealVersion: 2, source: 'deal_stage_changed' });
  await advance(run!);
  await advance(run!);
  const approval = (await detail(run!)).approval!;
  expect((await act(run!, 'approve', { nodeId: approval.nodeId, hash: approval.hash })).status).toBe(200);
  await advance(run!);
  await advance(run!);
  await advance(run!);
  expect(await runtime.query(`SELECT stage, version FROM deals WHERE id = '${deal.id}'`)).toEqual([{ stage: 'proposal', version: 3 }]);
  expect(await runtime.query(`SELECT action FROM workflow_audit WHERE run_id = '${run!.id}' ORDER BY action`))
    .toEqual([{ action: 'action.approved' }, { action: 'deal.stage_changed' }]);
  expect((await history(item)).map((result) => result.id)).toEqual([run!.id]);
}, 35_000);

test('declines an approved task when the bound deal version changed, and preserves the audit', async () => {
  const item = await definition(chain(start({ source: 'manual', context: 'deal' }), node('approval'), task('Прив-версия'), node('end')));
  const deal = await createDeal();
  const run = await begin(item, { type: 'deal', id: deal.id });
  await advance(run);
  await advance(run);
  const approval = (await detail(run)).approval!;
  expect((await act(run, 'approve', { nodeId: approval.nodeId, hash: approval.hash })).status).toBe(200);
  await advance(run);
  expect((await request(`/api/crm/deals/${deal.id}`, 'PATCH', { title: 'Обновлённое название', version: 1 }, owner)).status).toBe(200);
  expect(await advance(run)).toMatchObject({ status: 'failed', errorCode: 'VERSION_CONFLICT' });
  expect(await runtime.query(`SELECT id FROM tasks WHERE deal_id = '${deal.id}'`)).toEqual([]);
  expect(await runtime.query(`SELECT action FROM workflow_audit WHERE run_id = '${run.id}'`)).toEqual([{ action: 'action.approved' }]);
}, 30_000);

test('rechecks policy and role after claim, including when cron races with manual advancement', async () => {
  const item = await definition(chain(start(), task('Действие отозвано'), node('end')));
  const run = await begin(item);
  await Promise.all([request('/__scheduled'), act(run, 'advance')]);
  const advanced = await detail(run);
  expect(advanced.steps[0]).toMatchObject({ type: 'start', attempts: 1 });
  if (advanced.steps[1]) {
    // Both queue consumers may commit different ready nodes in sequence. Use a fresh run for the revocation case.
    expect(advanced.steps[1]).toMatchObject({ type: 'task', attempts: 1 });
  }
  const blocked = await begin(item);
  await advance(blocked);
  const scope = { organizationId: owner.organizationId, id: blocked.id, userId: owner.userId };
  const claim = await (await request('/__workflow/claim', 'POST', scope)).json<{ token: string }>();
  expect(await (await request('/__workflow/begin', 'POST', claim)).json()).toBe(1);
  expect((await request(`${api}/${item.id}/policy`, 'PATCH', { revision: item.revision, blocked: ['task'] }, owner)).status).toBe(200);
  await request('/__workflow/process', 'POST', claim);
  expect((await detail(blocked)).run).toMatchObject({ status: 'failed', errorCode: 'ACTION_DISABLED' });
  expect(await runtime.query(`SELECT action FROM workflow_audit WHERE run_id = '${blocked.id}'`)).toEqual([]);

  const effect = task('Роль отозвана');
  const end = node('end');
  const replacement = await definition(chain(start(), effect, end));
  const revoked = await begin(replacement);
  await advance(revoked);
  const pending = await (await request('/__workflow/claim', 'POST', { ...scope, id: revoked.id })).json<{ token: string }>();
  expect(await (await request('/__workflow/begin', 'POST', pending)).json()).toBe(1);
  await runtime.query(`UPDATE organization_members SET role = 'viewer' WHERE organization_id = '${owner.organizationId}' AND user_id = '${owner.userId}'`);
  try {
    expect(await (await request('/__workflow/write', 'POST', { claim: pending, node: effect, next: end.id })).json()).toBe(false);
    await request('/__workflow/process', 'POST', pending);
  } finally {
    await runtime.query(`UPDATE organization_members SET role = 'owner' WHERE organization_id = '${owner.organizationId}' AND user_id = '${owner.userId}'`);
  }
  expect((await detail(revoked)).run).toMatchObject({ status: 'failed', errorCode: 'PERMISSION_REVOKED' });
  expect(await runtime.query("SELECT id FROM tasks WHERE title = 'Роль отозвана'")).toEqual([]);
}, 45_000);

test('reuses an autonomous run with unknown outcome without enqueuing a second costly request', async () => {
  await enableAgent();
  const item = await definition(chain(start({ source: 'lead_processed' }), node('agent'), node('end')));
  await acceptLead('Результат вызова неизвестен');
  expect((await request('/api/intake/events/process', 'POST', undefined, owner)).status).toBe(200);
  const [run] = await history(item);
  const automatic = randomUUID();
  await runtime.query(`INSERT INTO agent_runs (id, organization_id, agent_id, config_version, lead_id, initiator_id, source,
    status, due_at, error_code, created_at, updated_at, finished_at, estimated_units)
    SELECT '${automatic}', organization_id, id, version, '${run!.leadId}', updated_by, 'automatic', 'failed', unixepoch(),
      'AI_RESULT_UNKNOWN', unixepoch(), unixepoch(), unixepoch(), 32 FROM agent_configs WHERE organization_id = '${owner.organizationId}'`);
  await advance(run!);
  expect(await advance(run!)).toMatchObject({ status: 'waiting_agent' });
  expect((await detail(run!)).agentRunId).toBe(automatic);
  await ready(run!);
  expect(await advance(run!)).toMatchObject({ status: 'failed', errorCode: 'OUTCOME_UNKNOWN' });
  expect(await runtime.query(`SELECT id, estimated_units AS units FROM agent_runs WHERE lead_id = '${run!.leadId}'`)).toEqual([{ id: automatic, units: 32 }]);
}, 32_000);

test('caps operations and rejects new manual receipts at the daily limit while keeping existing replays', async () => {
  const item = await definition(chain(start(), task('Не расходовать сверх лимита'), node('end')));
  const key = randomUUID();
  const run = await begin(item, { type: 'none' }, key);
  const scope = `day_start = unixepoch() / 86400 * 86400 AND scope_id = '${owner.organizationId}'`;
  await runtime.query(`UPDATE workflow_daily SET admissions = ${workflowLimits.dailyRunsOrganization}, operations = ${workflowLimits.dailyOperationsOrganization} WHERE ${scope}`);
  try {
    const body = { version: item.activeVersion, target: { type: 'none' } };
    const replay = await request(`${api}/${item.id}/runs`, 'POST', body, owner, keyed(key));
    expect(workflowRun.parse(await replay.json()).id).toBe(run.id);
    expect((await request(`${api}/${item.id}/runs`, 'POST', body, owner, keyed())).status).toBe(429);
    expect(await advance(run)).toMatchObject({ status: 'quota_exceeded', errorCode: 'OPERATION_LIMIT' });
    expect(await runtime.query(`SELECT count(*) AS n FROM workflow_events WHERE workflow_id = '${item.id}'`)).toEqual([{ n: 1 }]);
    expect((await detail(run)).steps).toEqual([]);
  } finally {
    await runtime.query(`UPDATE workflow_daily SET admissions = 0, operations = 0 WHERE ${scope}`);
  }
}, 25_000);

test('a cancellation between claim and write fences the old attempt while preserving its trace', async () => {
  const item = await definition(chain(start(), task('Запоздалое действие'), node('end')));
  const untouched = await begin(item);
  expect((await act(untouched, 'cancel')).status).toBe(200);
  expect(await detail(untouched)).toMatchObject({ steps: [], audit: [{ nodeId: null, action: 'run.cancelled' }] });
  const run = await begin(item);
  await advance(run);
  const scope = { organizationId: owner.organizationId, id: run.id, userId: owner.userId };
  const claim = await (await request('/__workflow/claim', 'POST', scope)).json<{ token: string }>();
  expect(await (await request('/__workflow/begin', 'POST', claim)).json()).toBe(1);
  expect((await act(run, 'cancel')).status).toBe(200);
  expect(await (await request('/__workflow/process', 'POST', claim)).json()).toBe(false);
  const saved = await detail(run);
  expect(saved.run.status).toBe('cancelled');
  expect(saved.attempts.find((attempt) => attempt.nodeId === saved.run.currentNode)).toMatchObject({ status: 'cancelled', attempt: 1 });
  expect(saved.audit.map((entry) => entry.action)).toEqual(['run.cancelled']);
  expect(await runtime.query("SELECT id FROM tasks WHERE title = 'Запоздалое действие'")).toEqual([]);
}, 25_000);

test('a workflow with unavailable AI preserves the processed lead, deal and base task', async () => {
  const item = await definition(chain(start({ source: 'lead_processed' }), node('agent'), task('Недоступная ветвь AI'), node('end')));
  await acceptLead('Отключённая AI привязка');
  expect((await request('/api/intake/events/process', 'POST', undefined, owner)).status).toBe(200);
  const [run] = await history(item);
  await advance(run!);
  const claim = await (await request('/__workflow/claim', 'POST', { organizationId: owner.organizationId, id: run!.id, userId: owner.userId })).json<{ token: string }>();
  await request('/__workflow/process', 'POST', claim, undefined, { 'X-Workflow-Fixture-AI': 'missing' });
  expect((await detail(run!)).run).toMatchObject({ status: 'failed', errorCode: 'AI_UNAVAILABLE' });
  expect(await runtime.query(`SELECT l.status, l.deal_id, t.origin FROM leads l JOIN tasks t ON t.organization_id = l.organization_id AND t.lead_id = l.id
    WHERE l.id = '${run!.leadId}'`)).toEqual([{ status: 'processed', deal_id: run!.dealId, origin: 'lead' }]);
  expect(await runtime.query(`SELECT id FROM agent_runs WHERE lead_id = '${run!.leadId}'`)).toEqual([]);
}, 30_000);

test('caps rejected automatic deliveries without discarding the underlying CRM write or future eligible events', async () => {
  const item = await definition(chain(start({ source: 'deal_stage_changed' }), node('end')));
  const second = await definition(chain(start({ source: 'deal_stage_changed' }), node('end')));
  const deal = await createDeal();
  const scope = `day_start = unixepoch() / 86400 * 86400 AND scope_id = '${owner.organizationId}'`;
  await runtime.query(`INSERT INTO workflow_daily (day_start, scope_id, admissions, rejected_receipts)
    VALUES (unixepoch() / 86400 * 86400, '${owner.organizationId}', ${workflowLimits.dailyRunsOrganization}, ${workflowLimits.rejectedReceiptsOrganization - 1})
    ON CONFLICT (day_start, scope_id) DO UPDATE SET admissions = excluded.admissions, rejected_receipts = excluded.rejected_receipts`);
  try {
    const route = `/api/crm/deals/${deal.id}`;
    expect((await request(route, 'PATCH', { stage: 'qualified', version: 1 }, owner)).status).toBe(200);
    expect((await request(route, 'PATCH', { stage: 'proposal', version: 2 }, owner)).status).toBe(200);
    expect(await runtime.query(`SELECT status, error_code FROM workflow_runs WHERE workflow_id IN ('${item.id}','${second.id}')`))
      .toEqual([{ status: 'quota_exceeded', error_code: 'ADMISSION_LIMIT' }]);
    await runtime.query(`UPDATE workflow_daily SET admissions = 0 WHERE ${scope}`);
    expect((await request(route, 'PATCH', { stage: 'qualified', version: 3 }, owner)).status).toBe(200);
    expect(await runtime.query(`SELECT version, stage FROM deals WHERE id = '${deal.id}'`)).toEqual([{ version: 4, stage: 'qualified' }]);
    expect(await runtime.query(`SELECT count(*) AS n FROM workflow_runs WHERE workflow_id IN ('${item.id}','${second.id}') AND status = 'queued'`))
      .toEqual([{ n: 2 }]);
  } finally {
    await runtime.query(`UPDATE workflow_daily SET admissions = 0, rejected_receipts = 0 WHERE ${scope}`);
  }
}, 32_000);
