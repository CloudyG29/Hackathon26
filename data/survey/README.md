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
| 2+ | Place resolution, direction, edge generation, production migration | **not started — awaiting approval** |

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
