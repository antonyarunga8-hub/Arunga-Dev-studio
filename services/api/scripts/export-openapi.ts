// Writes the generated OpenAPI document to docs/openapi.json.
import { writeFileSync } from 'node:fs';
import { loadConfig } from '../src/config.ts';
import { openDatabase } from '../src/db/database.ts';
import { createApp } from '../src/app.ts';
import { buildOpenApi } from '../src/openapi.ts';

const db = openDatabase(':memory:');
createApp(db, loadConfig({ logLevel: 'silent' }));
const out = new URL('../../../docs/openapi.json', import.meta.url);
writeFileSync(out, JSON.stringify(buildOpenApi(), null, 2) + '\n');
console.log('wrote', out.pathname);
