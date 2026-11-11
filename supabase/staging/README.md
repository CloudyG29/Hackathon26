# Unapplied staging migrations

This directory is **not** `supabase/migrations/` on purpose.

`supabase db push` and `supabase migration up` only read
`supabase/migrations/`, so nothing in here can be applied by accident. These
files are proposals that stay inert until they are reviewed and promoted.

## Contents

| File | Purpose | State |
|---|---|---|
| `0001_survey_source_and_run.sql` | `staging.survey_source` + `staging.survey_run`: the survey observation layer | **not applied** |

## What the schema does

- `staging.survey_source` — one row per archived extract: service URL, retrieval
  timestamp, survey window, full field manifest, observed value profile, archive
  checksum and the caveat list.
- `staging.survey_run` — one row per original observation (661 for the current
  CSIR extract). Every source attribute verbatim (all four alternate fares,
  `routeleg`, `period`, association, blank strings), the geometry as delivered,
  derived measurements prefixed `derived_`, and `raw_record` holding the whole
  delivered feature.

It creates no place identifiers, no edges, no direction and no operational
status. Those are later phases.

## Why a separate `staging` schema

- Nothing in `public/` is touched, so the app's existing tables and the current
  PostgREST surface are unaffected.
- `staging` is not added to PostgREST's exposed schemas, so the tables are not
  reachable through the API at all. The DDL also revokes `anon`/`authenticated`
  explicitly.
- Promotion is an explicit copy (`insert into public.<table> select ...`), not a
  rename, so the raw observations can stay staged forever as evidence.

## How to apply it (only after Phase 1 approval)

1. Review the DDL against `data/survey/staging/import-report.json` — the report
   records the same column list the offline import exercised, and gate G6 fails
   if the two dialects drift apart.
2. Copy the file into `supabase/migrations/` as the next number in sequence.
3. Apply to a **non-production** database first, then run the staging importer
   against it with the same 661 archive records.
4. Compare the resulting row counts, per-field non-null counts and gate results
   with the offline report. They should match exactly.
5. Only then consider the Phase 5/6 mapping into `public.`
