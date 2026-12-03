import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';
import { createLocalD1 } from '../support/runtime';

const baseline = ['0001_auth.sql', '0002_crm.sql'];
const intake = '0003_public_intake.sql';

test('upgrades the stage-one CRM database, preserving CRM records, counts and new intake on reapply', async () => {
  const d1 = await createLocalD1();
  try {
    const directory = join(d1.folder, 'migrations');
    const config = join(d1.folder, 'wrangler.jsonc');
    const stageMigration = (file: string) => copyFile(resolve('migrations', file), join(directory, file));
    await mkdir(directory);
    await writeFile(config, JSON.stringify({
      name: 'ai-business-hub-intake-upgrade-test',
      compatibility_date: '2026-11-29',
      d1_databases: [{
        binding: 'DB',
        database_name: 'intake-upgrade-test',
        database_id: randomUUID(),
        migrations_dir: 'migrations',
      }],
    }));
    await Promise.all(baseline.map(stageMigration));
    await d1.migrate(config);
    await d1.seed(config);

    const org = d1.fixtures.owner.organizationId;
    const user = d1.fixtures.owner.userId;
    const client = randomUUID();
    const deal = randomUUID();
    await d1.query(`
      INSERT INTO clients (id, organization_id, name, email, phone, company, search_text, version, created_at, updated_at)
      VALUES ('${client}', '${org}', 'Елена', 'elena@example.test', '+7 (900) 000-12-34',
              'Пример', 'елена', 2, 100, 110);
      INSERT INTO deals (id, organization_id, client_id, title, search_text, amount_minor, stage, version, created_at, updated_at)
      VALUES ('${deal}', '${org}', '${client}', 'Существующая сделка', 'существующая сделка', 123456,
              'qualified', 3, 120, 130);
    `, config);

    async function crmSnapshot() {
      const [snapshot] = await d1.query<{ data: string }>(`
        SELECT json_object(
          'client', (SELECT json_object('id', id, 'org', organization_id, 'name', name, 'email', email,
            'phone', phone, 'company', company, 'version', version, 'created', created_at, 'updated', updated_at)
            FROM clients WHERE id = '${client}'),
          'deal', (SELECT json_object('id', id, 'org', organization_id, 'client', client_id, 'title', title, 'stage', stage,
            'amount', amount_minor, 'version', version, 'created', created_at, 'updated', updated_at)
            FROM deals WHERE id = '${deal}'),
          'counts', (SELECT json_group_object(metric, total) FROM crm_metrics WHERE organization_id = '${org}')
        ) AS data
      `, config);
      return JSON.parse(snapshot.data) as unknown;
    }

    const original = await crmSnapshot();
    expect(original).toMatchObject({
      client: { id: client, phone: '+7 (900) 000-12-34', version: 2 },
      deal: { id: deal, client, amount: 123456, stage: 'qualified', version: 3 },
      counts: { clients: 1, qualified: 1 },
    });

    await stageMigration(intake);
    await d1.migrate(config);
    expect(await d1.query(`SELECT phone_key FROM clients WHERE id = '${client}'`, config))
      .toEqual([{ phone_key: '79000001234' }]);

    const source = randomUUID();
    const lead = randomUUID();
    await d1.query(`
      INSERT INTO lead_sources (id, organization_id, name, company_enabled, utm_enabled, consent_text, active,
        created_by, request_key, request_hash, created_at, updated_at)
      VALUES ('${source}', '${org}', 'Тестовая форма', 0, 0, 'Согласие', 1,
        '${user}', '${randomUUID()}', '${'a'.repeat(64)}', unixepoch(), unixepoch());
      INSERT INTO leads (id, organization_id, source_id, name, email, subject, message, search_text,
        utm_json, consent_text, form_version, created_at, updated_at)
      VALUES ('${lead}', '${org}', '${source}', 'Тест', 'test@example.test', 'Вопрос', 'Текст', 'тест',
        '{}', 'Согласие', 1, unixepoch(), unixepoch());
    `, config);

    await d1.migrate(config);
    expect(await crmSnapshot()).toEqual(original);
    expect(await d1.query(`
      SELECT (SELECT group_concat(name, ',') FROM (SELECT name FROM d1_migrations ORDER BY id)) AS migrations,
        (SELECT count(*) FROM leads WHERE id = '${lead}' AND source_id = '${source}') AS leads,
        (SELECT accepted FROM intake_limits WHERE scope = 'organization' AND scope_id = '${org}') AS accepted
    `, config)).toEqual([{ migrations: [...baseline, intake].join(','), leads: 1, accepted: 1 }]);
  } finally {
    await d1.dispose();
  }
}, 80_000);
