import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync('data/survey/staging/survey-staging.sqlite');
console.log('integrity_check     ', JSON.stringify(db.prepare('pragma integrity_check').all()));
console.log('foreign_key_check   ', JSON.stringify(db.prepare('pragma foreign_key_check').all()));
console.log('tables              ', JSON.stringify(db.prepare("select name from sqlite_master where type = 'table' order by name").all()));
console.log('indexes             ', JSON.stringify(db.prepare("select name from sqlite_master where type = 'index' and name not like 'sqlite_%' order by name").all()));
console.log('survey_source row   ', JSON.stringify(db.prepare('select id, observed_feature_count, survey_date_min, survey_date_max, licence, retrieved_at, archive_bytes, archive_sha256 from survey_source').all(), null, 1));
console.log('runs                ', JSON.stringify(db.prepare('select count(*) as n, count(distinct route_id) as routes, count(distinct assoc_id) as assocs, min(surveydate) as first, max(surveydate) as last from survey_run').all()));
console.log('distinct fids       ', JSON.stringify(db.prepare('select count(distinct source_fid) as n from survey_run').get()));
