import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync('data/survey/staging/survey-staging.sqlite');

const rows = db
  .prepare(
    'select source_fid, route_id, shapeno, shapefile, shpname, originname, destname from survey_run where substr(shapeno,1,6) <> route_id order by source_fid',
  )
  .all();
console.log('shapeno/route_id mismatches:', rows.length);
console.log(JSON.stringify(rows, null, 1));

const sample = db
  .prepare(
    `select id, source_fid, route_id, shapeno, surveydate, dayofweek, period, routeleg,
            originname, destname, fare, alt_fare1, alt_fare2, alt_fare3, alt_fare4,
            routelengt, derived_geom_length_m, derived_geom_point_count,
            quality_flags, blank_fields
       from survey_run order by source_fid limit 3`,
  )
  .all();
console.log('\n--- first 3 staged rows ---');
console.log(JSON.stringify(sample, null, 1));

const flags = db.prepare('select quality_flags as f from survey_run').all();
const counts = new Map();
for (const row of flags) for (const flag of JSON.parse(row.f)) counts.set(flag, (counts.get(flag) ?? 0) + 1);
console.log('\n--- quality flags ---');
console.log([...counts.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}: ${v}`).join('\n'));

console.log('\n--- schema ---');
console.log(db.prepare('select count(*) as n from pragma_table_info(\'survey_run\')').get());
console.log(db.prepare('select name, type from pragma_table_info(\'survey_source\')').all().length, 'survey_source columns');
