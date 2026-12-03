import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { publicFormSchema, sourceSchema } from '../../packages/shared/src/intake';
import { startFixtureRuntime } from '../support/runtime';

let runtime: Awaited<ReturnType<typeof startFixtureRuntime>>;
let source: ReturnType<typeof sourceSchema.parse>;
const email = 'turnstile-fixture-contact@example.test';

function publicForm(mode?: string) {
  return fetch(`${runtime.origin}/api/public/leads/${source.id}`, { headers: mode ? { 'X-Test-Bindings': mode } : undefined });
}

function submit(token?: string, key = randomUUID(), mode?: string) {
  const headers = new Headers({ 'Content-Type': 'application/json', 'Idempotency-Key': key, Origin: runtime.origin });
  if (mode) headers.set('X-Test-Bindings', mode);
  return fetch(`${runtime.origin}/api/public/leads/${source.id}`, {
    method: 'POST', headers,
    body: JSON.stringify({
      name: 'Тестовый контакт', email, subject: 'Тестовая заявка',
      message: 'Синтетическое содержание заявки', consent: true, formVersion: source.version, turnstileToken: token,
    }),
  });
}

function counts() {
  return runtime.query(`SELECT
    (SELECT count(*) FROM leads) AS leads,
    (SELECT count(*) FROM public_lead_keys) AS keys,
    (SELECT count(*) FROM automation_events) AS events,
    (SELECT count(*) FROM intake_audit WHERE action = 'lead.received') AS audit`);
}

describe('public intake with production validation in local Workerd and D1', () => {
  beforeAll(async () => {
    runtime = await startFixtureRuntime({ entry: 'tests/support/turnstile-worker.ts' });
    const { owner } = runtime.fixtures;
    const headers = { Origin: runtime.origin, 'Content-Type': 'application/json' };
    const login = await fetch(runtime.origin + '/api/auth/login', {
      method: 'POST', headers, body: JSON.stringify({ accessKey: owner.accessKey }),
    });
    expect(login.status).toBe(200);
    const response = await fetch(runtime.origin + '/api/intake/sources', {
      method: 'POST',
      headers: {
        ...headers, 'Idempotency-Key': randomUUID(), Cookie: login.headers.get('set-cookie')!.split(';')[0]!,
        'X-Workspace-Id': owner.organizationId, 'X-Workspace-User': owner.userId,
      },
      body: JSON.stringify({ name: 'Turnstile fixture', active: true, consentText: 'Согласен на обработку тестовых данных.' }),
    });
    expect(response.status).toBe(201);
    source = sourceSchema.parse(await response.json());
  }, 55_000);

  afterAll(async () => { await runtime?.dispose(); });

  test('publishes the public widget key and fails closed when bindings are missing', async () => {
    const form = await publicForm();
    expect(form.status).toBe(200);
    expect(publicFormSchema.parse(await form.json()).siteKey).toBe('fixture-widget-sitekey');

    for (const mode of ['no-secret', 'no-site-key', 'no-limiter', 'no-edge-ip', 'broken-limiter']) {
      const get = await publicForm(mode);
      expect(get.status, mode).toBe(503);
      expect(await get.json()).toMatchObject({ error: { code: 'PUBLIC_INTAKE_UNAVAILABLE' } });
      const post = await submit(`fixture-valid:${source.id}`, undefined, mode);
      expect(post.status, mode).toBe(503);
    }
    for (const reason of ['turnstile_bindings_missing', 'rate_limiter_binding_missing', 'edge_ip_header_missing', 'rate_limiter_error']) {
      await expect.poll(runtime.getLogs).toContain(reason);
    }
  });

  test('rejects missing, expired and wrong-source tokens, and logs unavailable Siteverify without writing the submission', async () => {
    for (const token of [undefined, 'fixture-expired-token', `fixture-valid:${randomUUID()}`]) {
      const response = await submit(token);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: 'CHALLENGE_REQUIRED' } });
    }
    for (const token of ['fixture-invalid-widget', 'fixture-wrong-schema']) {
      const response = await submit(token);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        error: { code: 'PUBLIC_INTAKE_UNAVAILABLE', message: 'Public intake is temporarily unavailable.' },
      });
    }
    expect(await counts()).toEqual([{ leads: 0, keys: 0, events: 0, audit: 0 }]);
    await expect.poll(runtime.getLogs).toContain('siteverify_invalid_schema');
    const logs = runtime.getLogs();
    for (const expected of ['public_intake_failure', 'siteverify_http_error', 'siteverifyStatus', 'invalid-input-secret', 'unknown',
      'siteverify_identity_mismatch', 'timeout-or-duplicate']) expect(logs).toContain(expected);
    for (const excluded of [email, 'fixture-widget-secret', 'fixture-invalid-widget', 'fixture-expired-token',
      'sensitive-upstream@example.test', 'sensitive-limiter-details', 'private-cdata-value', 'Синтетическое содержание заявки']) {
      expect(logs).not.toContain(excluded);
    }
  }, 20_000);

  test('accepts a verified request in Workerd and replays it without an extra D1 write or a second challenge', async () => {
    const key = randomUUID();
    const response = await submit(`fixture-valid:${source.id}`, key);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ accepted: true });
    const repeated = await submit(undefined, key, 'no-secret');
    expect(repeated.status).toBe(200);
    expect(await repeated.json()).toEqual({ accepted: true });
    expect(await counts()).toEqual([{ leads: 1, keys: 1, events: 1, audit: 1 }]);
  }, 20_000);
});
