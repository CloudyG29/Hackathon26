-- ---------------------------------------------------------------------------
-- STAGING ONLY - NOT APPLIED
--
-- This file is deliberately kept OUT of supabase/migrations/ so that
-- `supabase db push` / `supabase migration up` cannot pick it up. It is a
-- proposal awaiting approval for Phase 1 of the survey re-derivation work.
--
-- To apply it (only after approval) move/copy it into supabase/migrations/ as
-- the next numbered migration, then run the survey staging importer against a
-- non-production database.
--
-- What it creates
--   staging.survey_source   one row per archived survey extract (provenance)
--   staging.survey_run      one row per ORIGINAL observation, 661 for the
--                           current CSIR Tshwane extract
--
-- Design rules (Phase 1 scope)
--   1. Observations are immutable facts. Every source attribute is stored
--      verbatim, including blank-but-not-null strings (' '), the four
--      alternate fares, routeleg, period, association and geometry.
--      raw_record keeps the entire delivered feature so nothing is lost even
--      if a column type has to change later.
--   2. No interpretation lives here: no rank ids, no place resolution, no
--      direction inference, no operational status, no deduplication. Those
--      are later phases and must be derived, never written back.
--   3. Anything computed at import (geometry length, endpoints, flags) is
--      prefixed derived_ or named *_flags so it can never be mistaken for a
--      surveyed value.
--   4. The schema is additive and isolated in the `staging` schema, which is
--      not in PostgREST's exposed schema list. Nothing in public/ is touched.
-- ---------------------------------------------------------------------------

create schema if not exists staging;

-- ---------------------------------------------------------------------------
-- survey_source: provenance of one archived extract
-- ---------------------------------------------------------------------------
create table if not exists staging.survey_source (
  id                          text        primary key,
  title                       text        not null,
  publisher                   text        not null,
  service_url                 text        not null,
  layer_url                   text        not null,
  layer_id                    integer     not null,
  geometry_type               text        not null,
  native_srid                 integer     not null,

  -- rights: the service declares no licence, which is recorded honestly
  -- rather than assumed.
  licence                     text,
  licence_url                 text,
  access_notes                text,

  -- where the immutable copy lives, and what it hashes to
  archive_dir                 text        not null,
  archive_sha256              text        not null,
  archive_bytes               bigint      not null,
  retrieved_at                timestamptz not null,
  retrieved_by                text        not null,

  -- what the service claimed vs what we actually received
  declared_feature_count      integer,
  observed_feature_count      integer     not null,
  declared_max_record_count   integer,
  service_version             text,

  -- survey window, taken from the observation dates themselves
  survey_date_min             date        not null,
  survey_date_max             date        not null,

  -- full field manifest and observed value profile, so later phases can tell
  -- a source domain change from a code change
  field_manifest              jsonb       not null,
  value_profile               jsonb       not null,
  caveats                     text[]      not null default '{}',

  created_at                  timestamptz not null default now(),

  constraint survey_source_id_slug
    check (id ~ '^[a-z0-9][a-z0-9._-]*$'),
  constraint survey_source_sha256
    check (archive_sha256 ~ '^[0-9a-f]{64}$'),
  constraint survey_source_counts
    check (observed_feature_count > 0),
  constraint survey_source_window
    check (survey_date_min <= survey_date_max)
);

comment on table staging.survey_source is
  'One row per archived survey extract. Immutable: a re-import of the same URL creates a new id, never an update of an existing row.';

-- ---------------------------------------------------------------------------
-- survey_run: one row per original surveyed observation (one digitised track)
--
-- The naming of the source columns is preserved exactly, lowercase, so a
-- reader can diff a row against the ArcGIS record without a mapping table.
-- ---------------------------------------------------------------------------
create table if not exists staging.survey_run (
  -- identity ---------------------------------------------------------------
  id                          text        primary key,  -- '{source_id}:fid-{fid}'
  source_id                   text        not null references staging.survey_source(id),
  source_fid                  integer     not null,

  -- source attributes, verbatim (source field name in comments) ------------
  regionname                  text,                     -- REGIONNAME
  region_id                   integer,                  -- REGION_ID
  assoc_id                    integer,                  -- ASSOC_ID
  assocname                   text,                     -- ASSOCNAME
  route_id                    text        not null,     -- ROUTE_ID
  shapeno                     text        not null,     -- SHAPENO
  surveydate                  timestamptz not null,     -- SURVEYDATE (epoch ms, midnight UTC)
  dayofweek                   text,                     -- DAYOFWEEK
  originname                  text        not null,     -- ORIGINNAME
  originpnt                   text,                     -- ORIGINPNT
  origintype                  text,                     -- ORIGINTYPE
  destname                    text        not null,     -- DESTNAME
  destpnt                     text,                     -- DESTPNT
  desttype                    text,                     -- DESTTYPE
  vianame                     text,                     -- VIANAME (blank ' ' when absent)
  trnsferpnt                  text,                     -- TRNSFERPNT (blank ' ' when absent)
  originmuni                  text,                     -- ORIGINMUNI
  destmuni                    text,                     -- DESTMUNI
  assocroute                  text,                     -- ASSOCROUTE
  noassoc                     integer,                  -- NOASSOC
  noofvehs                    integer,                  -- NOOFVEHS (0 in every row)
  noofseats                   integer,                  -- NOOFSEATS
  period                      integer,                  -- PERIOD (1/2/3)
  routeleg                    integer,                  -- ROUTELEG (1/2, NOT out/return - see caveats)
  fare                        numeric(10, 2),           -- FARE
  alt_fare1                   numeric(10, 2),           -- ALT_FARE1
  alt_fare2                   numeric(10, 2),           -- ALT_FARE2
  alt_fare3                   numeric(10, 2),           -- ALT_FARE3
  alt_fare4                   numeric(10, 2),           -- ALT_FARE4
  routelengt                  numeric(10, 2),           -- ROUTELENGT (surveyed km, 0.85-338.52)
  category                    text,                     -- CATEGORY (carries the 'Distactance' typo)
  shapefile                   text,                     -- SHAPEFILE
  shpname                     text,                     -- SHPNAME
  matchid                     integer,                  -- MATCHID
  trackid                     integer     not null,     -- TRACKID
  spo_featur                  integer,                  -- SPO_FEATUR
  spo_sp_nm                   text,                     -- SPO_SP_NM
  spo_mp_nm                   text,                     -- SPO_MP_NM
  spo_mn_nm                   text,                     -- SPO_MN_NM
  spo_dc_nm                   text,                     -- SPO_DC_NM
  spo_label                   text,                     -- SPO_LABEL
  spd_featur                  integer,                  -- SPD_FEATUR
  spd_sp_nm                   text,                     -- SPD_SP_NM
  spd_mp_nm                   text,                     -- SPD_MP_NM
  spd_mn_nm                   text,                     -- SPD_MN_NM
  spd_dc_nm                   text,                     -- SPD_DC_NM
  spd_label                   text,                     -- SPD_LABEL
  shape_leng                  numeric(14, 8),           -- Shape_Leng (shapefile artefact, not metres)
  shape__length               numeric(14, 3),           -- SHAPE__Length (server geometry length, metres)

  -- geometry as delivered by the server in WGS84 -------------------------
  geom                        geometry(MultiLineString, 4326),

  -- derived at import: measurements of the observed geometry, never source
  derived_geom_path_count     integer,
  derived_geom_point_count    integer,
  derived_geom_length_m       numeric(14, 3),
  derived_geom_start_lon      double precision,
  derived_geom_start_lat      double precision,
  derived_geom_end_lon        double precision,
  derived_geom_end_lat        double precision,

  -- provenance and quality -----------------------------------------------
  blank_fields                text[]      not null default '{}', -- stored ' ' instead of null
  quality_flags               text[]      not null default '{}',
  raw_record                  jsonb       not null,             -- whole feature as delivered
  import_run_id               text        not null,
  imported_at                 timestamptz not null default now(),

  constraint survey_run_id_format
    check (id ~ '^[a-z0-9][a-z0-9._-]*:fid-[0-9]+$'),
  constraint survey_run_fid_unique
    unique (source_id, source_fid),
  constraint survey_run_track_unique
    unique (source_id, trackid),
  constraint survey_run_shapeno_unique
    unique (source_id, shapeno),
  -- structural impossibilities only; observed domains (period, routeleg,
  -- category, seats) are validated by the importer and reported, not blocked,
  -- so a wider future extract is not silently rejected
  constraint survey_run_fare_nonneg
    check (fare is null or fare >= 0),
  constraint survey_run_alt_fares_nonneg
    check (
      (alt_fare1 is null or alt_fare1 >= 0)
      and (alt_fare2 is null or alt_fare2 >= 0)
      and (alt_fare3 is null or alt_fare3 >= 0)
      and (alt_fare4 is null or alt_fare4 >= 0)
    ),
  constraint survey_run_length_nonneg
    check ((routelengt is null or routelengt >= 0) and (derived_geom_length_m is null or derived_geom_length_m >= 0)),
  constraint survey_run_has_geometry
    check (geom is not null and not st_isempty(geom))
);

comment on table staging.survey_run is
  'One row per original surveyed observation (digitised track). Immutable: corrections arrive as new observations, never as updates. routeleg is a survey grouping code and is NOT a direction flag.';
comment on column staging.survey_run.raw_record is
  'The complete feature exactly as delivered (attributes + native 3857 paths). Escape hatch: any column above can be rebuilt from here.';
comment on column staging.survey_run.blank_fields is
  'Source fields that carried a whitespace-only string instead of null. Stored blank verbatim; this list only records which ones.';

create index if not exists survey_run_source_idx      on staging.survey_run (source_id);
create index if not exists survey_run_route_idx       on staging.survey_run (route_id);
create index if not exists survey_run_match_idx       on staging.survey_run (matchid);
create index if not exists survey_run_assoc_idx       on staging.survey_run (assoc_id);
create index if not exists survey_run_date_idx        on staging.survey_run (surveydate);
create index if not exists survey_run_flags_idx       on staging.survey_run using gin (quality_flags);
create index if not exists survey_run_geom_idx        on staging.survey_run using gist (geom);

-- Isolation: staging is intentionally withheld from PostgREST by not being
-- added to db-schemas. If the CLI grants privileges by default, make sure the
-- anon/authenticated roles get nothing here.
revoke all on staging.survey_source from anon, authenticated;
revoke all on staging.survey_run from anon, authenticated;
