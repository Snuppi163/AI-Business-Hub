import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';
import { createLocalD1 } from '../support/runtime';

test('upgrades populated stage 3 D1 twice without recreating CRM, workflow events or agent history', async () => {
  const d1 = await createLocalD1();
  try {
    const directory = join(d1.folder, 'migrations');
    const config = join(d1.folder, 'wrangler.jsonc');
    const stage = (name: string) => copyFile(resolve('migrations', name), join(directory, name));
    await mkdir(directory);
    await writeFile(config, JSON.stringify({
      name: 'ai-hub-workflow-upgrade-test', compatibility_date: '2026-11-29',
      d1_databases: [{ binding: 'DB', database_name: 'workflow-upgrade-test', database_id: randomUUID(), migrations_dir: 'migrations' }],
    }));
    await Promise.all(['0001_auth.sql', '0002_crm.sql', '0003_public_intake.sql', '0004_managed_agents.sql'].map(stage));
    await d1.migrate(config);
    await d1.seed(config);
    const { organizationId: org, userId: user } = d1.fixtures.owner;
    const [client, deal, source, lead, agent, run, workflow, start] = Array.from({ length: 8 }, () => randomUUID());
    await d1.query(`
      INSERT INTO clients (id, organization_id, name, search_text, created_at, updated_at)
        VALUES ('${client}', '${org}', 'Existing client', 'existing client', 90, 91);
      INSERT INTO deals (id, organization_id, client_id, title, search_text, amount_minor, stage, version, created_at, updated_at)
        VALUES ('${deal}', '${org}', '${client}', 'Existing deal', 'existing deal', 4900, 'qualified', 2, 91, 92);
      INSERT INTO lead_sources (id, organization_id, name, company_enabled, utm_enabled, consent_text, active,
        created_by, request_key, request_hash, created_at, updated_at)
        VALUES ('${source}', '${org}', 'Previous form', 0, 0, 'Consent', 1, '${user}', '${randomUUID()}', '${'a'.repeat(64)}', 95, 95);
      INSERT INTO leads (id, organization_id, source_id, name, email, subject, message, search_text, status, client_id, deal_id,
        utm_json, consent_text, form_version, created_at, updated_at)
        VALUES ('${lead}', '${org}', '${source}', 'Contact', 'stage3@example.test', 'Original subject', 'Retained message', 'fixture',
          'processed', '${client}', '${deal}', '{}', 'Consent', 1, 100, 101);
      INSERT INTO agent_configs (id, organization_id, version, updated_at, updated_by) VALUES ('${agent}', '${org}', 1, 105, '${user}');
      INSERT INTO agent_versions (organization_id, agent_id, version, config_json, created_at) VALUES ('${org}', '${agent}', 1, '{}', 105);
      INSERT INTO agent_runs (id, organization_id, agent_id, config_version, lead_id, initiator_id, source, status, estimated_units,
        due_at, created_at, updated_at, finished_at)
        VALUES ('${run}', '${org}', '${agent}', 1, '${lead}', '${user}', 'manual', 'completed', 128, 106, 106, 107, 107);
    `, config);
    const legacy = () => d1.query(`
      SELECT l.message, l.status, l.agent_enqueued_at, d.amount_minor, d.version, d.stage, a.id AS run_id, a.estimated_units
      FROM leads l JOIN deals d ON d.organization_id = l.organization_id AND d.id = l.deal_id
      JOIN agent_runs a ON a.organization_id = l.organization_id AND a.lead_id = l.id WHERE l.id = '${lead}'
    `, config);
    const previous = await legacy();
    expect(previous).toEqual([{ message: 'Retained message', status: 'processed', agent_enqueued_at: 106,
      amount_minor: 4900, version: 2, stage: 'qualified', run_id: run, estimated_units: 128 }]);

    await stage('0005_workflow_engine.sql');
    await d1.migrate(config);
    await d1.migrate(config);
    expect(await legacy()).toEqual(previous);
    expect(await d1.query('SELECT id FROM workflow_events', config)).toEqual([]);
    expect(await d1.query('PRAGMA foreign_key_check', config)).toEqual([]);
    await d1.query(`INSERT INTO workflows (id, organization_id, name, created_by, create_key, create_hash, draft_json, created_at, updated_at)
        VALUES ('${workflow}', '${org}', 'Workflow', '${user}', '${randomUUID()}', '${'b'.repeat(64)}', '{"nodes":[],"edges":[]}', 200, 200);
      INSERT INTO workflow_versions (organization_id, workflow_id, version, name, source_revision, graph_json,
        trigger_kind, manual_context, entry_node, published_by, created_at)
        VALUES ('${org}', '${workflow}', 1, 'Workflow v1', 1, '{"nodes":[],"edges":[]}', 'manual', 'lead', '${start}', '${user}', 201);
    `, config);
    await expect(d1.query(`UPDATE workflow_versions SET name = 'Changed' WHERE workflow_id = '${workflow}'`, config))
      .rejects.toThrow('WORKFLOW_VERSION_IMMUTABLE');
    await expect(d1.query(`INSERT INTO workflow_events (organization_id, workflow_id, version, source, source_key, initiator_id, request_hash, created_at)
      VALUES ('${d1.fixtures.secondOwner.organizationId}', '${workflow}', 1, 'manual', '${randomUUID()}', '${user}', '${'c'.repeat(64)}', 201)`, config))
      .rejects.toThrow('FOREIGN KEY constraint failed');
  } finally {
    await d1.dispose();
  }
}, 80_000);
