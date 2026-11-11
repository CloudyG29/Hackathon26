import { readFileSync, writeFileSync } from 'node:fs';

const layer = JSON.parse(readFileSync('.qoder/csir/layer-0.json', 'utf8'));
const raw = JSON.parse(readFileSync('.qoder/csir/records-no-geom.json', 'utf8'));
const rows = raw.features.map((f) => f.attributes);

const out = {};
for (const f of layer.fields) {
  const name = f.name;
  const values = rows.map((r) => r[name]);
  const nonNull = values.filter((v) => v !== null && v !== undefined);
  const distinct = [...new Set(nonNull.map((v) => String(v)))];
  const rec = {
    type: f.type,
    length: f.length ?? null,
    nullable: f.nullable,
    nonNull: nonNull.length,
    nullCount: values.length - nonNull.length,
    distinct: distinct.length,
    domain: f.domain ?? null,
  };
  if (f.type === 'esriFieldTypeInteger' || f.type === 'esriFieldTypeDouble' || f.type === 'esriFieldTypeOID') {
    const nums = nonNull.filter((v) => typeof v === 'number');
    rec.min = nums.length ? Math.min(...nums) : null;
    rec.max = nums.length ? Math.max(...nums) : null;
  }
  if (distinct.length <= 20) rec.values = distinct.sort();
  else rec.sample = distinct.slice(0, 8);
  if (f.type === 'esriFieldTypeDate') {
    const nums = nonNull.filter((v) => typeof v === 'number');
    rec.minIso = nums.length ? new Date(Math.min(...nums)).toISOString() : null;
    rec.maxIso = nums.length ? new Date(Math.max(...nums)).toISOString() : null;
    rec.sampleRaw = nonNull.slice(0, 3);
  }
  out[name] = rec;
}

writeFileSync('.qoder/csir/field-profile.json', JSON.stringify({ rowCount: rows.length, fields: out }, null, 2));
console.log('rows', rows.length, 'fields', Object.keys(out).length);
for (const [k, v] of Object.entries(out)) {
  if (v.values) console.log(k.padEnd(12), 'distinct=' + String(v.distinct).padEnd(4), JSON.stringify(v.values).slice(0, 220));
  else if (v.min !== undefined && v.min !== null) console.log(k.padEnd(12), 'distinct=' + String(v.distinct).padEnd(4), 'min=' + v.min, 'max=' + v.max);
  else if (v.minIso) console.log(k.padEnd(12), 'distinct=' + String(v.distinct).padEnd(4), v.minIso, '->', v.maxIso, 'raw', JSON.stringify(v.sampleRaw));
  else console.log(k.padEnd(12), 'distinct=' + String(v.distinct).padEnd(4), 'nulls=' + v.nullCount);
}
