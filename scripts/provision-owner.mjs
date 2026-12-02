import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('../', import.meta.url));
const wrangler = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url));
const mode = process.argv[2];
if (mode !== '--local' && mode !== '--remote') {
  throw new Error('Specify --local or --remote.');
}

const local = mode === '--local';
const config = local ? 'wrangler.jsonc' : '.wrangler.production.json';
const source = JSON.parse(await readFile(join(repository, config), 'utf8'));
const database = source.d1_databases[0].database_name;

function runWrangler(args, failureMessage, exposeOutput = false) {
  const result = spawnSync(process.execPath, [wrangler, ...args, '--config', config], {
    cwd: repository,
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'OWNER_ACCESS_KEY')),
    stdio: exposeOutput ? 'inherit' : 'pipe',
  });
  if (result.status !== 0) {
    throw new Error(failureMessage);
  }
}

async function localKey() {
  const path = join(repository, '.wrangler', 'local-owner-key');
  await mkdir(join(repository, '.wrangler'), { recursive: true });
  try {
    await writeFile(path, randomBytes(32).toString('base64url'), { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
  }
  return readFile(path, 'utf8');
}

if (local) {
  runWrangler(['d1', 'migrations', 'apply', database, '--local'], 'Could not apply local D1 migrations.', true);
}

const accessKey = local ? await localKey() : process.env.OWNER_ACCESS_KEY;
if (!accessKey || !/^[A-Za-z0-9_-]{43}$/.test(accessKey)) {
  throw new Error('Provide a randomly generated 43-character owner access key.');
}

const keyHash = createHash('sha256').update(accessKey).digest('hex');
const organizationId = local ? 'local-workspace' : 'primary-workspace';
const userId = local ? 'local-owner' : 'primary-owner';
const organizationName = local ? 'Local workspace' : 'AI Business Hub';

const directory = await mkdtemp(join(tmpdir(), 'abh-provision-'));
try {
  const sqlPath = join(directory, 'provision.sql');
  await writeFile(sqlPath, `
INSERT INTO organizations (id, name)
VALUES ('${organizationId}', '${organizationName}') ON CONFLICT DO NOTHING;
INSERT INTO users (id, display_name)
VALUES ('${userId}', 'Workspace owner') ON CONFLICT DO NOTHING;
INSERT INTO organization_members (organization_id, user_id, role)
VALUES ('${organizationId}', '${userId}', 'owner') ON CONFLICT DO NOTHING;
INSERT INTO access_keys (key_hash, organization_id, user_id)
SELECT '${keyHash}', organization_id, user_id
FROM organization_members
WHERE organization_id = '${organizationId}' AND user_id = '${userId}' AND role = 'owner'
AND NOT EXISTS (
  SELECT 1 FROM access_keys
  WHERE organization_id = '${organizationId}' AND user_id = '${userId}'
    AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > unixepoch())
)
ON CONFLICT DO NOTHING;
`, { mode: 0o600 });
  runWrangler(['d1', 'execute', database, mode, '--file', sqlPath, '--yes'], 'Could not provision the owner in D1.');
} finally {
  await rm(directory, { recursive: true, force: true });
}
if (local) {
  console.log('Local owner access key is stored in the ignored .wrangler/local-owner-key file.');
} else {
  console.log('Owner provisioning applied. An existing active owner key was preserved.');
}
