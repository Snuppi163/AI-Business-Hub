import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  eventListSchema, intakeMetricsSchema, leadListSchema, leadSchema, publicFormSchema, sourceSchema, taskListSchema, taskSchema,
} from '../../packages/shared/src/intake';
import { startFixtureRuntime, type Fixtures } from '../support/runtime';

type FixtureMember = Fixtures['owner'];
type Actor = FixtureMember & { cookie: string };
let runtime: Awaited<ReturnType<typeof startFixtureRuntime>>;
let owner: Actor;
let other: Actor;
let observer: Actor;
let source: ReturnType<typeof sourceSchema.parse>;

const consentText = 'Согласен на обработку данных для ответа на заявку.';
const intake = '/api/intake';

async function call(path: string, method = 'GET', body?: object | string, actor?: Actor, extra?: HeadersInit) {
  const headers = new Headers(extra);
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  if (!['GET', 'HEAD'].includes(method) && !headers.has('Origin')) headers.set('Origin', runtime.origin);
  if (actor) {
    headers.set('Cookie', actor.cookie);
    headers.set('X-Workspace-Id', actor.organizationId);
    headers.set('X-Workspace-User', actor.userId);
  }
  return fetch(runtime.origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

async function login(member: FixtureMember): Promise<Actor> {
  const result = await call('/api/auth/login', 'POST', { accessKey: member.accessKey });
  expect(result.status).toBe(200);
  return { ...member, cookie: result.headers.get('set-cookie')!.split(';')[0]! };
}

function create(path: string, body: object, actor: Actor, key = randomUUID()) {
  return call(intake + path, 'POST', body, actor, { 'Idempotency-Key': key });
}

function form(subject: string, extra: Record<string, unknown> = {}) {
  return { name: 'Первый контакт', email: 'client@example.test', subject, message: 'Уточните подробности.', consent: true,
    formVersion: source.version, ...extra };
}

const pub = (id = source.id) => `/api/public/leads/${id}`;
function submit(body: object, key = randomUUID(), id = source.id) {
  return call(pub(id), 'POST', body, undefined, { 'Idempotency-Key': key });
}
async function leads() {
  return leadListSchema.parse(await (await call(intake + '/leads', 'GET', undefined, owner)).json()).items;
}
async function listTasks() {
  return taskListSchema.parse(await (await call(intake + '/tasks', 'GET', undefined, owner)).json()).items;
}
async function events() {
  return eventListSchema.parse(await (await call(intake + '/events', 'GET', undefined, owner)).json()).items;
}
async function processQueue() {
  return call(intake + '/events/process', 'POST', undefined, owner);
}

describe('Stage 2 intake against local Wrangler and D1', () => {
  beforeAll(async () => {
    runtime = await startFixtureRuntime({ entry: 'tests/support/fence-worker.ts', scheduled: true });
    [owner, other, observer] = await Promise.all([
      login(runtime.fixtures.owner), login(runtime.fixtures.secondOwner), login(runtime.fixtures.viewer),
    ]);
    const result = await create('/sources', {
      name: 'Портал обращений', active: true, consentText, utmEnabled: true,
    }, owner);
    expect(result.status).toBe(201);
    source = sourceSchema.parse(await result.json());
  }, 55_000);
  afterAll(async () => { await runtime?.dispose(); });

  test('publishes safe metadata and atomically accepts an idempotent submission without exposing private data', async () => {
    const publicPage = await call(pub());
    expect(publicFormSchema.parse(await publicPage.json())).toEqual({
      id: source.id, name: source.name,
      companyEnabled: true, utmEnabled: true, consentText, formVersion: 1, siteKey: null,
    });
    const key = randomUUID();
    const payload = form('Первичная заявка', { email: ' CLIENT@EXAMPLE.TEST ', utm: { source: 'direct', campaign: 'autumn' } });
    const replies = await Promise.all([submit(payload, key), submit(payload, key)]);
    expect(replies.map((res) => res.status).sort()).toEqual([200, 201]);
    for (const response of replies) expect(await response.json()).toEqual({ accepted: true });
    expect((await submit({ ...payload, email: 'client@example.test' }, key)).status).toBe(200);
    expect((await submit({ ...payload, subject: 'Другое содержание' }, key)).status).toBe(409);

    const accepted = await leads();
    expect(accepted).toHaveLength(1);
    expect(accepted[0]).toMatchObject({ status: 'pending', clientId: null, dealId: null, consentText, email: 'client@example.test' });
    expect((await events())[0]).toMatchObject({ status: 'queued', resourceId: accepted[0]!.id, attempts: 0 });
    expect(await runtime.query('SELECT actor_kind, actor_id, action FROM intake_audit WHERE action = \'lead.received\'')).toEqual([
      { actor_kind: 'public', actor_id: null, action: 'lead.received' },
    ]);
    expect((await call(intake + '/leads/' + accepted[0]!.id, 'GET', undefined, other)).status).toBe(404);
    expect((await call(intake + '/leads')).status).toBe(401);
  }, 20_000);

  test('creates separate deals and tasks once per lead while concurrent processing shares an email contact', async () => {
    expect((await submit(form('Вторая заявка', { name: 'Другое имя' }))).status).toBe(201);
    const turns = await Promise.all([processQueue(), processQueue()]);
    for (const result of turns) expect(result.status).toBe(200);
    const processed = await leads();
    expect(processed).toHaveLength(2);
    expect(processed.every((lead) => lead.status === 'processed')).toBe(true);
    expect(new Set(processed.map((lead) => lead.clientId)).size).toBe(1);
    expect(new Set(processed.map((lead) => lead.dealId)).size).toBe(2);
    expect(await listTasks()).toHaveLength(2);
    expect(await (await processQueue()).json()).toEqual({ claimed: 0 });
    const crm = await (await call('/api/crm/summary', 'GET', undefined, owner)).json();
    expect(crm).toMatchObject({ clients: 1, deals: 2, byStage: { new: 2 } });
    expect(await (await call(intake + '/metrics', 'GET', undefined, owner)).json()).toEqual({
      accepted: 2, processed: 2, review: 0, pending: 0, failed: 0, createdDeals: 2, openTasks: 2, completedTasks: 0,
    });

    expect((await submit(form('Повторный интерес', { name: 'Непроверенное имя' }))).status).toBe(201);
    const scheduled = await call('/__scheduled');
    expect(scheduled.status).toBe(200);
    expect((await leads()).find((lead) => lead.subject === 'Повторный интерес')).toMatchObject({
      status: 'processed', clientId: processed[0]!.clientId,
    });
    const customers = await (await call('/api/crm/clients', 'GET', undefined, owner)).json();
    expect(customers).toMatchObject({ items: [{ name: expect.not.stringMatching('Непроверенное имя') }] });
  });

  test('routes contradictory contact matches to review without touching matches or creating a duplicate deal', async () => {
    for (const record of [
      { name: 'Покупатель А', email: 'review-a@example.test', phone: '+1 (312) 555-0191' },
      { name: 'Покупатель Б', email: 'review-b@example.test', phone: '+1 (312) 555-0192' },
    ]) {
      expect((await call('/api/crm/clients', 'POST', record, owner, { 'Idempotency-Key': randomUUID() })).status).toBe(201);
    }
    expect((await submit(form('Проверка связи', { email: 'review-a@example.test', phone: '+1 312 555 0192' }))).status).toBe(201);
    expect((await processQueue()).status).toBe(200);
    const lead = (await leads()).find((item) => item.subject === 'Проверка связи');
    expect(lead).toMatchObject({ status: 'review', clientId: null, dealId: null });
    expect((await listTasks()).find((task) => task.leadId === lead!.id)).toMatchObject({
      origin: 'lead', priority: 'high', clientId: null, dealId: null,
    });
  });

  test('rolls back on the second half of admission and accepts a safe repeat after recovery', async () => {
    const key = randomUUID();
    const payload = form('Сбой записи');
    await runtime.query(`
      CREATE TRIGGER test_intake_atomic BEFORE INSERT ON automation_events
      WHEN EXISTS (SELECT 1 FROM leads WHERE id = NEW.resource_id AND subject = 'Сбой записи')
      BEGIN SELECT RAISE(ABORT, 'TEST_INTAKE_FAILURE'); END
    `);
    try {
      expect((await submit(payload, key)).status).toBe(500);
      expect((await leads()).some((item) => item.subject === payload.subject)).toBe(false);
      expect(await runtime.query(`SELECT lead_id FROM public_lead_keys WHERE request_key = '${key}'`)).toEqual([]);
    } finally {
      await runtime.query('DROP TRIGGER test_intake_atomic');
    }
    expect((await submit(payload, key)).status).toBe(201);
    expect((await processQueue()).status).toBe(200);
  }, 25_000);

  test('reclaims expired leases and prevents an old token from creating or modifying CRM records', async () => {
    expect((await submit(form('Контроль аренды'))).status).toBe(201);
    const job = await (await call('/__fence/claim', 'POST', owner.organizationId)).json<{
      id: string; resourceId: string; token: string;
    }>();
    expect(job.token).toBeTruthy();
    await runtime.query(`UPDATE automation_events SET lease_until = unixepoch() - 1 WHERE id = '${job.id}'`);
    const next = await (await call('/__fence/claim', 'POST', owner.organizationId)).json<{ id: string; token: string }>();
    expect(next.id).toBe(job.id);
    expect(next.token).not.toBe(job.token);
    expect(await (await call('/__fence/process', 'POST', job)).json()).toBe(false);
    expect(leadSchema.parse(await (await call(intake + '/leads/' + job.resourceId, 'GET', undefined, owner)).json())).toMatchObject({
      status: 'pending', clientId: null, dealId: null,
    });
    const races = await Promise.all([call('/__fence/process', 'POST', next), call('/__fence/process', 'POST', next)]);
    const processed = await Promise.all(races.map((response) => response.json()));
    expect(processed.sort()).toEqual([false, true]);
    expect((await listTasks()).filter((task) => task.leadId === job.resourceId)).toHaveLength(1);
    expect(await runtime.query(`SELECT action FROM intake_audit WHERE resource_id = '${job.resourceId}' ORDER BY action`))
      .toEqual([{ action: 'lead.processed' }, { action: 'lead.received' }]);
  }, 25_000);

  test('recovers a terminal expired job through authorized manual retry', async () => {
    expect((await submit(form('Ручной повтор'))).status).toBe(201);
    const job = await (await call('/__fence/claim', 'POST', owner.organizationId)).json<{ id: string }>();
    await runtime.query(`UPDATE automation_events SET lease_until = unixepoch() - 1, attempts = 4 WHERE id = '${job.id}'`);
    expect((await processQueue()).status).toBe(200);
    expect((await events()).find((row) => row.id === job.id)).toMatchObject({ status: 'failed', lastError: 'LEASE_EXPIRED' });
    expect((await call(intake + `/events/${job.id}/retry`, 'POST', undefined, observer)).status).toBe(403);
    expect((await call(intake + `/events/${job.id}/retry`, 'POST', undefined, owner)).status).toBe(200);
    expect((await processQueue()).status).toBe(200);
    expect((await events()).find((row) => row.id === job.id)).toMatchObject({ status: 'completed', attempts: 1 });
  }, 25_000);

  test('keeps the original lead and rolls back all CRM effects when a task write fails', async () => {
    const payload = form('Сбой создания задачи', { email: 'new-failure@example.test' });
    const original = await intakeMetricsSchema.parseAsync(await (await call(intake + '/metrics', 'GET', undefined, owner)).json());
    expect((await submit(payload)).status).toBe(201);
    await runtime.query(`
      CREATE TRIGGER test_task_atomic BEFORE INSERT ON tasks WHEN NEW.title = 'Сбой создания задачи'
      BEGIN SELECT RAISE(ABORT, 'TEST_TASK_FAILURE'); END
    `);
    try {
      expect((await processQueue()).status).toBe(200);
      const lead = (await leads()).find((item) => item.subject === payload.subject);
      expect(lead).toMatchObject({ status: 'pending', clientId: null, dealId: null });
      const job = (await events()).find((event) => event.resourceId === lead!.id);
      expect(job).toMatchObject({ status: 'queued', attempts: 1, lastError: 'PROCESSING_ERROR' });
      expect(await runtime.query("SELECT id FROM clients WHERE email = 'new-failure@example.test'")).toEqual([]);
      expect(await runtime.query("SELECT id FROM deals WHERE title = 'Сбой создания задачи'")).toEqual([]);
      expect(await (await call(intake + '/metrics', 'GET', undefined, owner)).json()).toMatchObject({
        accepted: original.accepted + 1, createdDeals: original.createdDeals, openTasks: original.openTasks,
      });
      await runtime.query(`UPDATE automation_events SET next_attempt_at = unixepoch() WHERE id = '${job!.id}'`);
    } finally {
      await runtime.query('DROP TRIGGER test_task_atomic');
    }
    expect((await processQueue()).status).toBe(200);
    expect((await leads()).find((item) => item.subject === payload.subject)?.status).toBe('processed');
  }, 25_000);

  test('limits requests and rejects service fields, invalid body, cross-site requests and disabled sources', async () => {
    expect((await submit(form('Подмена', { organization_id: other.organizationId }))).status).toBe(400);
    expect((await submit(form('Нет контакта', { email: null }))).status).toBe(400);
    expect((await submit(form('Текст', { message: 'a'.repeat(2001) }))).status).toBe(400);
    expect((await submit(form('Текст', { message: 'a'.repeat(17000) }))).status).toBe(413);
    expect((await submit(form('Разметка', { name: '<strong>Имя</strong>' }))).status).toBe(400);
    expect((await call(pub(), 'POST', form('Внешний запрос'), undefined, { Origin: 'https://outside.example', 'Idempotency-Key': randomUUID() })).status).toBe(403);
    expect((await call(pub(), 'POST', undefined, undefined, { 'Content-Type': 'text/plain', 'Idempotency-Key': randomUUID() })).status).toBe(415);
    await runtime.query(`UPDATE intake_limits SET accepted = 39 WHERE scope = 'source' AND scope_id = '${source.id}'`);
    const quota = await Promise.all([submit(form('Последнее место')), submit(form('Гонка лимита'))]);
    expect(quota.map((result) => result.status).sort()).toEqual([201, 429]);
    expect(Number(quota.find((result) => result.status === 429)?.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect((await call(intake + '/sources/' + source.id, 'PATCH', { version: source.version, active: false }, owner)).status).toBe(200);
    expect((await call(pub())).status).toBe(404);
    expect((await submit(form('Источник выключен'))).status).toBe(404);
  }, 25_000);

  test('validates task ownership and assignees, filters overdue work, and detects stale versions', async () => {
    const denied = await create('/tasks', { title: 'Запрещено' }, observer);
    expect(denied.status).toBe(403);
    expect((await create('/tasks', { title: 'Чужой сотрудник', assigneeId: other.userId }, owner)).status).toBe(400);
    expect((await create('/tasks', { title: 'Наблюдатель', assigneeId: observer.userId }, owner)).status).toBe(400);
    const payload = { title: 'Связаться с клиентом', assigneeId: owner.userId, dueAt: 900, priority: 'high' };
    const key = randomUUID();
    const response = await create('/tasks', payload, owner, key);
    expect(response.status).toBe(201);
    const task = taskSchema.parse(await response.json());
    expect((await create('/tasks', payload, owner, key)).status).toBe(200);
    expect((await call(intake + '/tasks/' + task.id, 'GET', undefined, other)).status).toBe(404);
    expect((await call(intake + '/tasks/' + task.id, 'PATCH', { version: task.version, status: 'completed' }, observer)).status).toBe(403);
    const filtered = await call(intake + '/tasks?overdue=true&priority=high&q=' + encodeURIComponent('СВЯЗАТЬСЯ'), 'GET', undefined, owner);
    expect(taskListSchema.parse(await filtered.json()).items.map((item) => item.id)).toEqual([task.id]);
    const versions = await Promise.all([
      call(intake + '/tasks/' + task.id, 'PATCH', { version: task.version, status: 'completed' }, owner),
      call(intake + '/tasks/' + task.id, 'PATCH', { version: task.version, status: 'completed' }, owner),
    ]);
    expect(versions.map((result) => result.status).sort()).toEqual([200, 409]);
    expect(intakeMetricsSchema.parse(await (await call(intake + '/metrics', 'GET', undefined, owner)).json()).completedTasks).toBe(1);
  });
});
