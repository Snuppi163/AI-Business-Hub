import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';
import { createLocalD1 } from '../support/runtime';

test('applies and reapplies agent storage over an existing intake database without scheduling old leads', async () => {
  const d1 = await createLocalD1();
  try {
    const migrations = join(d1.folder, 'migrations');
    const config = join(d1.folder, 'wrangler.jsonc');
    const stage = (name: string) => copyFile(resolve('migrations', name), join(migrations, name));
    await mkdir(migrations);
    await writeFile(config, JSON.stringify({
      name: 'ai-hub-agent-upgrade-test', compatibility_date: '2026-11-29',
      d1_databases: [{ binding: 'DB', database_name: 'agent-upgrade-test', database_id: randomUUID(), migrations_dir: 'migrations' }],
    }));
    await Promise.all(['0001_auth.sql', '0002_crm.sql', '0003_public_intake.sql'].map(stage));
    await d1.migrate(config);
    await d1.seed(config);

    const { organizationId: org, userId: user } = d1.fixtures.owner;
    const [source, lead, event] = [randomUUID(), randomUUID(), randomUUID()];
    await d1.query(`
      INSERT INTO lead_sources (id, organization_id, name, company_enabled, utm_enabled, consent_text, active,
        created_by, request_key, request_hash, created_at, updated_at)
      VALUES ('${source}', '${org}', 'Исходная форма', 0, 0, 'Согласие', 1, '${user}',
        '${randomUUID()}', '${'a'.repeat(64)}', 100, 100);
      INSERT INTO leads (id, organization_id, source_id, name, email, subject, message, search_text,
        utm_json, consent_text, form_version, created_at, updated_at)
      VALUES ('${lead}', '${org}', '${source}', 'Контакт', 'legacy@example.test', 'Исходная заявка',
        'Сохранённый текст', 'сохранённый текст', '{}', 'Согласие', 1, 120, 121);
      INSERT INTO automation_events (id, organization_id, type, resource_id, correlation_id, next_attempt_at, created_at, updated_at)
      VALUES ('${event}', '${org}', 'lead.received', '${lead}', '${randomUUID()}', 120, 120, 121);
    `, config);
    const snapshot = () => d1.query(`
      SELECT l.id, l.subject, l.message, l.status AS lead_status, l.created_at, l.updated_at,
        e.id AS event, e.status AS event_status, e.next_attempt_at
      FROM leads l JOIN automation_events e ON e.organization_id = l.organization_id AND e.resource_id = l.id
      WHERE l.organization_id = '${org}'
    `, config);
    const previous = await snapshot();
    expect(previous).toEqual([{
      id: lead, subject: 'Исходная заявка', message: 'Сохранённый текст', lead_status: 'pending',
      created_at: 120, updated_at: 121, event, event_status: 'queued', next_attempt_at: 120,
    }]);

    await stage('0004_managed_agents.sql');
    await d1.migrate(config);
    await d1.migrate(config);
    expect(await snapshot()).toEqual(previous);
    expect(await d1.query(`
      SELECT (SELECT count(*) FROM agent_runs) AS runs,
        (SELECT count(*) FROM agent_configs) AS configurations, agent_enqueued_at AS enqueued
      FROM leads WHERE id = '${lead}'
    `, config)).toEqual([{ runs: 0, configurations: 0, enqueued: null }]);
  } finally {
    await d1.dispose();
  }
}, 80_000);
