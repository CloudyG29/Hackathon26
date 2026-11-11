-- ---------------------------------------------------------------------------
-- Offline (SQLite) mirror of staging.survey_source + staging.survey_run.
--
-- Why a mirror exists: Phase 1 must load all 661 observations without touching
-- production Supabase. node:sqlite gives a real database with real foreign
-- keys, checks and uniqueness, in a single file, with no server to run.
--
-- Fidelity rules
--   * Column names and order are identical to supabase/staging/0001_*.sql.
--   * postgres            -> sqlite
--     geometry(...)        text  (GeoJSON, RFC 7946, EPSG:4326)
--     jsonb                text  (JSON document)
--     text[]               text  (JSON array)
--     timestamptz          text  (ISO-8601 UTC, 'YYYY-MM-DDTHH:MM:SS.sssZ')
--     numeric(p,s)         real
--     st_isempty(geom)     json_array_length-free geometry check below
--   * The Postgres file is the authoritative schema. This file is validated
--     against the 50 source fields by the importer, so an attribute cannot be
--     silently dropped from one and kept in the other.
-- ---------------------------------------------------------------------------

pragma foreign_keys = on;

drop table if exists survey_run;
drop table if exists survey_source;

create table survey_source (
  id                          text    primary key,
  title                       text    not null,
  publisher                   text    not null,
  service_url                 text    not null,
  layer_url                   text    not null,
  layer_id                    integer not null,
  geometry_type               text    not null,
  native_srid                 integer not null,
  licence                     text,
  licence_url                 text,
  access_notes                text,
  archive_dir                 text    not null,
  archive_sha256              text    not null,
  archive_bytes               integer not null,
  retrieved_at                text    not null,
  retrieved_by                text    not null,
  declared_feature_count      integer,
  observed_feature_count      integer not null,
  declared_max_record_count   integer,
  service_version             text,
  survey_date_min             text    not null,
  survey_date_max             text    not null,
  field_manifest              text    not null,
  value_profile               text    not null,
  caveats                     text    not null default '[]',
  created_at                  text    not null,

  check (id glob '[a-z0-9]*' and id not glob '*[^a-z0-9._-]*'),
  check (length(archive_sha256) = 64 and archive_sha256 not glob '*[^0-9a-f]*'),
  check (observed_feature_count > 0),
  check (survey_date_min <= survey_date_max)
);

create table survey_run (
  -- identity
  id                          text    primary key,
  source_id                   text    not null references survey_source(id),
  source_fid                  integer not null,

  -- source attributes, verbatim
  regionname                  text,
  region_id                   integer,
  assoc_id                    integer,
  assocname                   text,
  route_id                    text    not null,
  shapeno                     text    not null,
  surveydate                  text    not null,
  dayofweek                   text,
  originname                  text    not null,
  originpnt                   text,
  origintype                  text,
  destname                    text    not null,
  destpnt                     text,
  desttype                    text,
  vianame                     text,
  trnsferpnt                  text,
  originmuni                  text,
  destmuni                    text,
  assocroute                  text,
  noassoc                     integer,
  noofvehs                    integer,
  noofseats                   integer,
  period                      integer,
  routeleg                    integer,
  fare                        real,
  alt_fare1                   real,
  alt_fare2                   real,
  alt_fare3                   real,
  alt_fare4                   real,
  routelengt                  real,
  category                    text,
  shapefile                   text,
  shpname                     text,
  matchid                     integer,
  trackid                     integer not null,
  spo_featur                  integer,
  spo_sp_nm                   text,
  spo_mp_nm                   text,
  spo_mn_nm                   text,
  spo_dc_nm                   text,
  spo_label                   text,
  spd_featur                  integer,
  spd_sp_nm                   text,
  spd_mp_nm                   text,
  spd_mn_nm                   text,
  spd_dc_nm                   text,
  spd_label                   text,
  shape_leng                  real,
  shape__length               real,

  -- geometry as delivered (WGS84), plus derived measurements
  geom_geojson                text    not null,
  derived_geom_path_count     integer,
  derived_geom_point_count    integer,
  derived_geom_length_m       real,
  derived_geom_start_lon      real,
  derived_geom_start_lat      real,
  derived_geom_end_lon        real,
  derived_geom_end_lat        real,

  -- provenance and quality
  blank_fields                text    not null default '[]',
  quality_flags               text    not null default '[]',
  raw_record                  text    not null,
  import_run_id               text    not null,
  imported_at                 text    not null,

  check (id glob '*:fid-[0-9]*'),
  check (fare is null or fare >= 0),
  check (alt_fare1 is null or alt_fare1 >= 0),
  check (alt_fare2 is null or alt_fare2 >= 0),
  check (alt_fare3 is null or alt_fare3 >= 0),
  check (alt_fare4 is null or alt_fare4 >= 0),
  check (routelengt is null or routelengt >= 0),
  check (derived_geom_length_m is null or derived_geom_length_m >= 0),
  check (json_valid(geom_geojson) and length(geom_geojson) > 20),
  check (json_valid(blank_fields) and json_valid(quality_flags) and json_valid(raw_record)),
  unique (source_id, source_fid),
  unique (source_id, trackid),
  unique (source_id, shapeno)
);

create index survey_run_source_idx on survey_run (source_id);
create index survey_run_route_idx  on survey_run (route_id);
create index survey_run_match_idx  on survey_run (matchid);
create index survey_run_assoc_idx  on survey_run (assoc_id);
create index survey_run_date_idx   on survey_run (surveydate);
