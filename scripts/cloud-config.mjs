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
await writeFile(fileURLToPath(new URL('../.wrangler.production.json', import.meta.url)), JSON.stringify(config, null, 2));
