# Survey data (CSIR Tshwane taxi routes)

This directory holds the **source of truth for the transport survey** and the
staging layer built from it. It is deliberately separate from `data/seed/`:

- `data/seed/` is a *derived* artefact (ranks, routes, legs) produced by
  `services/api/src/scripts/import-csir.ts`. It bakes in place resolution,
  direction and route splitting decisions.
- `data/survey/` keeps the **original observations** and the staging tables that
  can be re-derived into a new network without ever re-reading a guess.

Nothing here imports from or writes to Supabase, and no file in `data/seed/` is
touched by anything in this directory.

## Layout

```
data/survey/
  csir-survey-manifest.json          provenance, counts, survey window, caveats, checksums
  raw/csir-tshwane-taxi-routes/      IMMUTABLE archive - never edit, never delete
    service.json                     FeatureServer root metadata
    layer-0.json                     layer metadata: 50 field definitions, extent, capabilities
    count.json                       server-side feature count (661)
    item-info.json                   service itemInfo: title, licence (empty), access notes
    observations-native-3857.json    all 661 observations, native SRID 102100, full precision
    observations-wgs84-4326.geojson  the same 661 observations re-projected to EPSG:4326
    CHECKSUMS.sha256                 sha256sum-format digest of every file above
  staging/
    schema.sqlite.sql                offline mirror of the proposed staging schema
    survey-staging.sqlite            generated offline staging database (git-ignored)
    import-report.json               Phase 1 validation report
    schema.phase2.sqlite.sql         offline mirror of the Phase 2 schema (places + edges)
    survey-staging-phase2.sqlite     Phase 1 copy with the Phase 2 tables (git-ignored)
    phase2-report.json               Phase 2 validation report
    facility-snapshot-wgs84-4326.geojson   cached taxi-facility corpus used for resolution
    facility-snapshot.meta.json      that corpus: layer URL, retrieval, sha256, caveats
```

## Provenance

| | |
|---|---|
| Service | `https://pta-gis-2-web1.csir.co.za/server2/rest/services/Hosted/Tshwane_Taxi_Routes_shp/FeatureServer/0` |
| Publisher | Council for Scientific and Industrial Research (CSIR), South Africa |
| Capabilities | `Query` only (no editing, no auth, no relationship resource) |
| Observations | 661 digitised tracks, 129,563 vertices, 50 attributes each |
| Survey window | 2018-12-05 → 2019-03-05, ten survey days (Tue–Fri only) |
| Licence | **none published** — recorded as `null`, not assumed |
| Retrieved | see `retrievedAt` in `csir-survey-manifest.json` |

`SURVEYDATE` is a survey date, not a validity date. **No field states whether a
service still operates**, so operational status is unknown for every record.
The full caveat list lives in the manifest (`caveats[]`).

## The archive is immutable

An archived file is evidence: it is never edited, reformatted, de-duplicated or
"cleaned". If the server publishes a different extract later, it gets its own
archive directory and its own `survey_source` row. The archiver refuses to
overwrite an existing archive unless `--force` is passed explicitly.

Verify at any time (no network):

```bash
npm run archive:survey --workspace @hackathon26/api -- --verify
```

or with coreutils: `cd data/survey/raw/csir-tshwane-taxi-routes && sha256sum -c CHECKSUMS.sha256`.

`data/survey/raw/**` is marked `-text` in `.gitattributes` so a checkout cannot
normalise line endings and break those digests.

Current archive digest (sha256 of `CHECKSUMS.sha256`, i.e. one digest over the
whole archive):

```
85f0eb5989ba3d45fe86d890c70a7b59da491c329fcf8ecfd000cdb718d44666
```

This digest was reproduced by five independent retrievals, so the extract is
stable and fully captured.

## Phase status

| Phase | Scope | State |
|---|---|---|
| 0 | Preserve the original extract, checksums, provenance | **done** |
| 1 | Observation layer: `survey_source` + `survey_run`, offline staging import | **done** |
| 2 | Place resolution + direction: `survey_facility`, `survey_rank`, `survey_resolution`, `survey_edge` | **done offline — awaiting approval** |
| 3+ | Production migration into Supabase, promotion into `public.`, planner wiring | **not started — blocked on Phase 2 approval** |

Phase 1 rules that later phases must respect:

- `routeleg` is a survey grouping code (1/2), **not** a direction flag.
- Blank strings (`' '` in `vianame`, `trnsferpnt`) are stored verbatim, never
  coerced to `null`; `blank_fields` lists them.
- `fid` (the ArcGIS OID) is preserved as `source_fid`; the staging key is
  `csir-tshwane-taxi-routes:fid-<fid>`.
- `raw_record` holds the complete delivered feature, so any column can be
  rebuilt from the source of truth.

Rebuild the staging database at any time:

```bash
npm run staging:survey --workspace @hackathon26/api -- --rebuild
```

The database is a derived artefact (git-ignored): it holds nothing that is not
in the archive plus the proposed schema.

## Phase 2 — place resolution and direction

Phase 2 reads the Phase 1 database **read-only** and writes a second database,
`staging/survey-staging-phase2.sqlite`, which is a byte copy of Phase 1 plus five
new tables. Phase 1 and the archive are untouched: gate G1 re-hashes the archive
and gate G2 asserts the Phase 1 sha256 is identical before and after the run.

```bash
npm run resolve:survey --workspace @hackathon26/api             # reuse the cached corpus
npm run resolve:survey --workspace @hackathon26/api -- --refresh  # re-fetch the corpus
npm run resolve:survey --workspace @hackathon26/api -- --force    # rebuild the Phase 2 database
```

### The place corpus is separate evidence

The archive holds the route layer only, so place resolution needs a second
source: the CSIR `TaxiFacilities` layer (105 surveyed ranks and loading points).
It is fetched once, cached as `staging/facility-snapshot-wgs84-4326.geojson`
with a `facility-snapshot.meta.json` sidecar (layer URL, retrieval time, sha256,
submission-date window, licence), and every later run re-verifies that sha256
before trusting the cache. The snapshot is **not** part of the immutable archive
yet; promoting it there is a Phase 3 decision.

### The resolution chain and its evidence

Each of the 1322 endpoints is resolved through the same five rules the seed
importer used, and every resolution records a confidence, the distance it was
evaluated at, the runner-up candidate and a flag list, so a later phase can
override any single row without re-running this script.

| Rule | Meaning | Confidence |
|---|---|---|
| `facility_name_exact` | the label names a surveyed facility | 0.98 ≤200 m, 0.85 ≤1 km, 0.65 ≤5 km, 0.45 beyond |
| `facility_nearest_200m` | a surveyed facility sits at the endpoint | 0.85, or 0.72 when another rank carries the label elsewhere |
| `derived_cluster_300m` | the endpoint is a place already derived from another run | 0.80 |
| `derived_name_2km` | the label matches a derived rank within 2 km | 0.70 |
| `derived_new` | a new rank is created at the endpoint | 0.55 |
| `town_node_name` / `town_node_derived` | far end of a long-distance route, identified by name only | 0.60 / 0.45 |

A `facility_nearest_200m` hit is the largest single rule after clustering (313
endpoints). That is a property of the source, not a defect: facility records are
named by street address (`152-160 M11 Rd Taxi Rank`) while associations name the
same place by rank name (`Atteridgevielle Taxi Rank`). Where the label *does*
name a different place, the row carries `label_names_place_elsewhere` and the
name-matched rank in `alternate_rank_id`.

### Direction never overwrites the survey grouping

`survey_edge.routeleg` keeps the original 1/2 survey code and is never null;
`survey_edge.direction` (`out`/`return`) is inferred and recorded separately with
`pair_rule` and `pair_confidence`. Track 1 and track 2 of the same `route_id` and
association are paired when they mirror each other, by resolved ids or by labels;
the survey `period` only breaks ties. Pairing is a matching, not a per-run choice,
so both rows of a pair always name each other (gate G16). 91 runs have no viable
counterpart and carry `direction_from_routeleg_only` instead of a silently
invented pairing.

### Result of the current run

| | |
|---|---|
| Observations read | 661 |
| Ranks | 235 (105 facility, 130 derived) |
| Endpoint resolutions | 1322 (0 unresolved) |
| Edges created | 656 (333 `out`, 323 `return`), 5 circular runs excluded |
| Undirected corridors | 268 |
| Gates | 15 pass, 1 warn (`G15`, 202 edges end >250 m from their rank), 0 fail |

`phase2-report.json` records the counts above, the rule and confidence
histograms, the anchor-gap distribution, the pairing histogram, the heuristic
overrides applied, a labelled sample of edges and the list of rows that need
human review.
