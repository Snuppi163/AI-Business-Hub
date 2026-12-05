import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { copyFile, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';
import { createLocalD1 } from '../support/runtime';

const execute = promisify(execFile);

test('rehearses recovery from an encrypted full D1 dump and refuses a different recovery passphrase', async () => {
  const db = await createLocalD1();
  try {
    await db.migrate();
    await db.seed();
    const sqlFile = join(db.folder, 'database.sql');
    const backup = join(db.folder, 'recovery.tar.gz.gpg');
    const config = join(db.folder, 'wrangler.jsonc');
    await copyFile(resolve('wrangler.jsonc'), config);
    await mkdir(join(db.folder, '.wrangler'));
    await symlink(db.persist, join(db.folder, '.wrangler', 'state'), 'dir');
    const env = { ...process.env, D1_BACKUP_PASSPHRASE: randomBytes(32).toString('hex'), WRANGLER_SEND_METRICS: 'false' };
    await execute(process.execPath, [resolve('node_modules/wrangler/bin/wrangler.js'), 'd1', 'export', 'DB',
      '--local', '--config', config, '--output', sqlFile], { env, timeout: 30_000 });
    const sql = await readFile(sqlFile);
    // Confirm the export contains a full schema and a populated fixture row rather than schema-only SQL.
    expect(sql.toString()).toContain('CREATE TABLE');
    expect(sql.toString()).toContain(db.fixtures.owner.organizationId);
    await writeFile(join(db.folder, 'manifest.json'), JSON.stringify({ version: 1,
      bookmark: '00000000-00000000-00000000-00000000000000000000000000000000',
      sqlSha256: createHash('sha256').update(sql).digest('hex'), sqlBytes: sql.length }), { mode: 0o600 });
    await execute('bash', ['scripts/d1-backup.sh', 'seal', db.folder, backup], { env, timeout: 30_000 });
    expect((await readFile(backup)).includes(db.fixtures.owner.organizationId)).toBe(false);
    const verified = await execute('bash', ['scripts/d1-backup.sh', 'verify', backup], { env, timeout: 30_000 });
    expect(verified.stdout).toContain('Workerd D1 import, integrity and foreign keys');
    await expect(execute('bash', ['scripts/d1-backup.sh', 'verify', backup], {
      env: { ...env, D1_BACKUP_PASSPHRASE: randomBytes(32).toString('hex') }, timeout: 30_000,
    })).rejects.toThrow('Decryption and integrity verification failed.');
    const corrupt = join(db.folder, 'wrong-sql-checksum.tar.gz.gpg');
    await writeFile(join(db.folder, 'manifest.json'), JSON.stringify({ version: 1,
      bookmark: '00000000-00000000-00000000-00000000000000000000000000000000',
      sqlSha256: '0'.repeat(64), sqlBytes: sql.length }));
    await execute('bash', ['scripts/d1-backup.sh', 'seal', db.folder, corrupt], { env, timeout: 30_000 });
    await expect(execute('bash', ['scripts/d1-backup.sh', 'verify', corrupt], { env, timeout: 30_000 }))
      .rejects.toThrow('SQL checksum and manifest failed.');
  } finally {
    await db.dispose();
  }
}, 85_000);

test('refuses production backup outside the authorized manual run on main', async () => {
  const env = { ...process.env, GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/1/merge',
    D1_BACKUP_PASSPHRASE: randomBytes(32).toString('hex') };
  await expect(execute('bash', ['scripts/d1-backup.sh', 'production'], { env, timeout: 10_000 }))
    .rejects.toThrow('Run production backup from the protected Actions workflow on main.');
});
