# Unapplied staging migrations

This directory is **not** `supabase/migrations/` on purpose.

`supabase db push` and `supabase migration up` only read
`supabase/migrations/`, so nothing in here can be applied by accident. These
files are proposals that stay inert until they are reviewed and promoted.

## Contents

| File | Purpose | State |
|---|---|---|
| `0001_survey_source_and_run.sql` | `staging.survey_source` + `staging.survey_run`: the survey observation layer | **not applied** |
| `0002_survey_places_and_edges.sql` | `staging.survey_place_source`, `survey_facility`, `survey_rank`, `survey_resolution`, `survey_edge`: place resolution, direction and corridors | **not applied** |

## What `0001` does

- `staging.survey_source` — one row per archived extract: service URL, retrieval
  timestamp, survey window, full field manifest, observed value profile, archive
  checksum and the caveat list.
- `staging.survey_run` — one row per original observation (661 for the current
  CSIR extract). Every source attribute verbatim (all four alternate fares,
  `routeleg`, `period`, association, blank strings), the geometry as delivered,
  derived measurements prefixed `derived_`, and `raw_record` holding the whole
  delivered feature.

`0001` creates no place identifiers, no edges, no direction and no operational
status. Those are `0002`.

## What `0002` does

- `staging.survey_place_source` — the place corpus itself: layer URL, retrieval
  time, snapshot path, sha256 (64 hex enforced), feature count, native SRID,
  submission-date window, licence and caveats. One row per corpus, so a later
  corpus cannot silently replace the one a resolution was computed from.
- `staging.survey_facility` — the 105 surveyed facilities, with the location
  source recorded (`cordinates` text vs layer geometry) and `raw_record` kept.
- `staging.survey_rank` — the 235 places the chain actually used: 105 facility
  ranks plus 130 derived ones. A CHECK pair forces a facility rank to carry a
  `facility_id` and a derived rank to carry `created_by_rule` and
  `created_from_run_id`, so no rank can exist without provenance.
- `staging.survey_resolution` — one row per observation endpoint (1322): rule,
  `rank_id`, `confidence`, `distance_m`, `candidate_count`, the runner-up in
  `alternate_*`, `geometry_agrees` and `flags`. `unique (survey_run_id, role)`
  makes the two endpoints per run structural.
- `staging.survey_edge` — one row per observation (656): `source_row_ids`
  (1–2 `survey_run` ids), `primary_run_id` forced by CHECK to appear in that
  array, `routeleg` and inferred `direction` as **separate** columns, from/to
  ranks with their rule and confidence, `fare_zar`, `distance_km`,
  `survey_reported_length_km`, `path_geometry` as a WGS84
  `geometry(LineString, 4326)` oriented from→to, `pair_rule`,
  `pair_confidence`, and `quality_flags` (GIN-indexed).

It intentionally has no `public.` tables, no foreign keys into `public.`, and no
triggers that run on `public.` data. `survey_edge` is derived, not authoritative:
delete and re-insert it from a re-run of Phase 2 at any time.

## Why a separate `staging` schema

- Nothing in `public/` is touched, so the app's existing tables and the current
  PostgREST surface are unaffected.
- `staging` is not added to PostgREST's exposed schemas, so the tables are not
  reachable through the API at all. The DDL also revokes `anon`/`authenticated`
  explicitly.
- Promotion is an explicit copy (`insert into public.<table> select ...`), not a
  rename, so the raw observations can stay staged forever as evidence.

## How to apply it (only after Phase 2 approval)

1. Review the DDL against the offline reports: `data/survey/staging/import-report.json`
   (Phase 1) and `data/survey/staging/phase2-report.json` (Phase 2). Gate G13 of
   Phase 2 parses both dialects of `0002` and fails if the column lists differ, so
   the SQLite mirror and the Postgres DDL cannot drift apart unnoticed.
2. Copy `0001` then `0002` into `supabase/migrations/` as the next numbers in
   sequence.
3. Apply to a **non-production** database first, then run the staging importer
   against it with the same 661 archive records, followed by the Phase 3 applier
   (not written yet) that loads these five tables from the same inputs.
4. Compare the resulting row counts, per-field non-null counts and gate results
   with the offline reports. They should match exactly.
5. Only then consider the Phase 5/6 mapping into `public.`
