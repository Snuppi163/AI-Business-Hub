import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const id = process.env.D1_DATABASE_ID;
const name = process.env.D1_DATABASE_NAME;
if (!id || !/^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$/.test(id)) {
  throw new Error('Set D1_DATABASE_ID to the Cloudflare D1 database UUID.');
}
if (!name || !/^[a-zA-Z0-9_-]{1,64}$/.test(name)) {
  throw new Error('Set D1_DATABASE_NAME to the Cloudflare D1 database name.');
}

const source = new URL('../wrangler.jsonc', import.meta.url);
const config = JSON.parse(await readFile(source, 'utf8'));
config.d1_databases[0].database_id = id;
config.d1_databases[0].database_name = name;
const siteKey = process.env.TURNSTILE_SITE_KEY;
if (siteKey) {
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(siteKey)) throw new Error('Check the public TURNSTILE_SITE_KEY format.');
  config.vars.TURNSTILE_SITE_KEY = siteKey;
}
if (process.env.AGENT_AI_ENABLED === '1') {
  config.ai = { binding: 'AI' };
  config.vars.AGENT_AI_ENABLED = '1';
}
await writeFile(fileURLToPath(new URL('../.wrangler.production.json', import.meta.url)), JSON.stringify(config, null, 2));
