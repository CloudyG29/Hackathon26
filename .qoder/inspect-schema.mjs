// Read-only schema probe against the configured Supabase project.
// Prints table names, column types and row counts. Never prints credentials.
import fs from 'node:fs';

const env = Object.fromEntries(
  fs
    .readFileSync('services/api/.env', 'utf8')
    .split(/\r?\n/)
    .map((line) => line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/))
    .filter(Boolean)
    .map((m) => [m[1], m[2].trim()]),
);

const url = env.SUPABASE_URL.replace(/\/$/, '');
const key = env.SUPABASE_SECRET_KEY || env.SUPABASE_SERVICE_ROLE_KEY;
const headers = { apikey: key, Authorization: `Bearer ${key}` };

const spec = await fetch(`${url}/rest/v1/`, { headers }).then((r) => r.json());
const tables = Object.keys(spec.definitions ?? {}).sort();
console.log('TABLES:', tables.join(', '));

for (const table of tables) {
  const props = spec.definitions[table]?.properties ?? {};
  const cols = Object.entries(props)
    .map(([name, def]) => `${name}:${def.format ?? def.type}`)
    .join(', ');
  const res = await fetch(`${url}/rest/v1/${table}?select=*&limit=1`, {
    headers: { ...headers, Prefer: 'count=exact', Range: '0-0' },
  });
  const range = res.headers.get('content-range') ?? '?';
  const row = (await res.json())?.[0] ?? null;
  console.log(`\n## ${table} (${res.status}, rows=${range})`);
  console.log('   cols:', cols);
  if (row) console.log('   sample keys:', Object.keys(row).join(', '));
}
