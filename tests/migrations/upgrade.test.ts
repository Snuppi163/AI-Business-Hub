import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { expect, test } from 'vitest'
import { createLocalD1, digest } from '../support/runtime'

test('upgrades a prior D1 schema with existing records and leaves it intact on reapply', async () => {
  const d1 = await createLocalD1()
  try {
    const migrationSource = resolve('migrations')
    const staged = join(d1.folder, 'migrations')
    const config = join(d1.folder, 'wrangler.jsonc')
    const available = (await readdir(migrationSource)).filter((file) => file.endsWith('.sql')).sort()
    const legacy = '0001_auth.sql'
    expect(available).toContain(legacy)
    await mkdir(staged)
    await writeFile(config, JSON.stringify({
      name: 'ai-business-hub-migration-test',
      compatibility_date: '2026-12-01',
      d1_databases: [{
        binding: 'DB',
        database_name: 'migration-test',
        database_id: randomUUID(),
        migrations_dir: 'migrations',
      }],
    }))
    await copyFile(join(migrationSource, legacy), join(staged, legacy))
    await d1.migrate(config)
    await d1.seed(config)

    type Member = { organization_id: string; role: string; key_hash: string }
    const readMembers = () => d1.query<Member>(
      `SELECT m.organization_id, m.role, k.key_hash
       FROM organization_members m
       JOIN access_keys k USING (organization_id, user_id)
       ORDER BY k.key_hash`,
      config,
    )
    const before = await readMembers()
    expect(before).toHaveLength(3)
    expect(before).toContainEqual({
      organization_id: d1.fixtures.owner.organizationId,
      role: 'owner',
      key_hash: digest(d1.fixtures.owner.accessKey),
    })
    expect(await d1.query("SELECT name FROM sqlite_schema WHERE name = 'clients'", config)).toEqual([])

    await Promise.all(available.map((file) => copyFile(join(migrationSource, file), join(staged, file))))
    await d1.migrate(config)
    expect(await readMembers()).toEqual(before)
    expect((await d1.query<{ name: string }>('SELECT name FROM d1_migrations ORDER BY id', config))
      .map((row) => row.name)).toEqual(available)

    const org = d1.fixtures.owner.organizationId
    const otherOrg = d1.fixtures.secondOwner.organizationId
    const client = randomUUID()
    await d1.query(`
      INSERT INTO clients (id, organization_id, name, search_text, created_at, updated_at)
      VALUES ('${client}', '${org}', 'Контакт до повтора', 'контакт до повтора', unixepoch(), unixepoch())
    `, config)
    await expect(d1.query(`
      INSERT INTO deals (id, organization_id, client_id, title, search_text, amount_minor, stage, created_at, updated_at)
      VALUES ('${randomUUID()}', '${otherOrg}', '${client}', 'Недопустимая связь', 'недопустимая связь', 0, 'new', unixepoch(), unixepoch())
    `, config)).rejects.toThrow(/FOREIGN KEY/i)

    await d1.migrate(config)
    expect(await readMembers()).toEqual(before)
    expect(await d1.query(`SELECT id, name FROM clients WHERE organization_id = '${org}'`, config))
      .toEqual([{ id: client, name: 'Контакт до повтора' }])
    expect(await d1.query(`SELECT total FROM crm_metrics WHERE organization_id = '${org}' AND metric = 'clients'`, config))
      .toEqual([{ total: 1 }])
  } finally {
    await d1.dispose()
  }
}, 70_000)
