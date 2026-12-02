import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const output = await readFile(process.argv[2], 'utf8');
const results = output.trim().split('\n').map((line) => JSON.parse(line));
const deploy = results.findLast((result) => result.type === 'deploy' && result.version === 1);
const target = deploy?.targets?.find((value) => /^https:\/\/[-a-z0-9.]+\.workers\.dev\/?$/i.test(value));
if (!target) throw new Error('Wrangler did not report a workers.dev deployment URL.');

async function smoke() {
  const [health, application, session] = await Promise.all([
    '/api/health', '/app', '/api/auth/session',
  ].map((path) => fetch(new URL(path, target), { redirect: 'error', signal: AbortSignal.timeout(5000) })));
  if (!health.ok || (await health.json()).status !== 'ok') throw new Error('Health check failed.');
  if (!application.ok || !application.headers.get('Content-Type')?.startsWith('text/html')) {
    throw new Error('Application HTML check failed.');
  }
  if (session.status !== 401 || (await session.json()).error?.code !== 'AUTH_REQUIRED') {
    throw new Error('Unauthenticated session check failed.');
  }
}

for (let attempt = 1; attempt <= 5; attempt++) {
  try {
    await smoke();
    console.log(`Smoke checks passed for ${target}`);
    break;
  } catch (error) {
    if (attempt === 5) throw error;
    await delay(2000);
  }
}
