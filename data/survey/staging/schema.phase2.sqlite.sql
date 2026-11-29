-- =============================================================================
-- Phase 2 offline mirror of supabase/staging/0002_survey_places_and_edges.sql
--
-- This is the DDL that is actually executed: phase 2 runs against a copy of the
-- phase 1 database (data/survey/staging/survey-staging-phase2.sqlite), because
-- no Postgres instance is reachable from this machine and the production
-- project must not be touched.
--
-- Table and column names are identical to the Postgres file, in the same
-- order. resolve-survey-places.ts parses both files and fails when a column
-- exists in one dialect and not the other (gate G13), so the two cannot drift.
--
-- Type mapping (SQLite has no jsonb / array / geometry types):
--   Postgres                          SQLite
--   --------------------------------  ------------------------------------------
--   text                              text
--   integer                           integer
--   numeric / double precision        real
--   boolean                           integer       (0/1)
--   date / timestamptz                text          (ISO 8601, UTC)
--   text[]                            text          (JSON array)
--   jsonb                             text          (JSON, json_valid checked)
--   geometry(LineString, 4326)        text          (GeoJSON LineString object)
--   any(source_row_ids)               trigger       (see survey_edge_self_row_check)
--
-- Identifiers are unprefixed here: SQLite only has one schema per attached
-- database, so `staging.` is dropped (the Postgres file is the namespace).
-- =============================================================================

pragma foreign_keys = on;

drop trigger if exists survey_edge_self_row_check;
drop table if exists survey_edge;
drop table if exists survey_resolution;
drop table if exists survey_rank;
drop table if exists survey_facility;
drop table if exists survey_place_source;

-- -----------------------------------------------------------------------------
-- survey_place_source
-- -----------------------------------------------------------------------------
create table if not exists survey_place_source (
  id               text primary key,
  title            text not null,
  publisher        text not null,
  layer_url        text not null,
  retrieved_at     text not null,
  retrieved_by     text not null,
  snapshot_path    text not null,
  snapshot_sha256  text not null,
  feature_count    integer not null,
  geometry_type    text not null,
  native_srid      integer,
  survey_date_min  text,
  survey_date_max  text,
  licence          text,
  caveats          text not null default '[]' check (json_valid(caveats)),
  created_at       text not null,
  constraint survey_place_source_sha256_hex check (length(snapshot_sha256) = 64)
);

-- -----------------------------------------------------------------------------
-- survey_facility
-- -----------------------------------------------------------------------------
create table if not exists survey_facility (
  id                   text primary key,
  place_source_id      text not null references survey_place_source(id),
  source_fid           integer not null,
  name                 text not null,
  normalized_name      text not null,
  kind                 text,
  town                 text,
  suburb               text,
  region               text,
  municipality_type    text,
  longitude            real not null,
  latitude             real not null,
  location_source      text not null check (location_source in ('cordinates', 'geometry')),
  assoc_count          integer,
  survey_submitted_on  text,
  raw_record           text not null check (json_valid(raw_record)),
  created_at           text not null,
  constraint survey_facility_source_unique unique (place_source_id, source_fid),
  constraint survey_facility_lon_range check (longitude between 14 and 36),
  constraint survey_facility_lat_range check (latitude between -35 and -20)
);

-- -----------------------------------------------------------------------------
-- survey_rank
-- -----------------------------------------------------------------------------
create table if not exists survey_rank (
  id                text primary key,
  name              text not null,
  normalized_name   text,
  area              text,
  longitude         real not null,
  latitude          real not null,
  registry          text not null check (registry in ('facility', 'derived')),
  location_source   text not null check (location_source in ('facility_survey', 'survey_endpoint')),
  kind              text,
  facility_id       text references survey_facility(id),
  created_by_rule   text,
  created_from_run_id text references survey_run(id),
  landmark_notes    text,
  raw_record        text check (raw_record is null or json_valid(raw_record)),
  created_at        text not null,
  constraint survey_rank_facility_pairing
    check ((registry = 'facility') = (facility_id is not null)),
  constraint survey_rank_derived_provenance
    check (registry = 'facility' or (created_by_rule is not null and created_from_run_id is not null)),
  constraint survey_rank_lon_range check (longitude between 14 and 36),
  constraint survey_rank_lat_range check (latitude between -35 and -20)
);

-- -----------------------------------------------------------------------------
-- survey_resolution
-- -----------------------------------------------------------------------------
create table if not exists survey_resolution (
  id                   text primary key,
  survey_run_id        text not null references survey_run(id),
  role                 text not null check (role in ('origin', 'destination')),
  label                text,
  normalized_label     text,
  endpoint_lon         real not null,
  endpoint_lat         real not null,
  endpoint_source      text not null check (endpoint_source in ('geom_start', 'geom_end')),
  rule                 text not null check (rule in (
                         'facility_name_exact',
                         'facility_nearest_200m',
                         'derived_cluster_300m',
                         'derived_name_2km',
                         'derived_new',
                         'town_node_name',
                         'town_node_derived',
                         'unresolved')),
  rank_id              text not null references survey_rank(id),
  confidence           real not null check (confidence >= 0 and confidence <= 1),
  distance_m           real,
  candidate_count      integer not null default 0,
  alternate_rank_id    text references survey_rank(id),
  alternate_rule       text,
  alternate_distance_m real,
  geometry_agrees      integer check (geometry_agrees is null or geometry_agrees in (0, 1)),
  flags                text not null default '[]' check (json_valid(flags)),
  created_at           text not null,
  constraint survey_resolution_role_unique unique (survey_run_id, role)
);

-- -----------------------------------------------------------------------------
-- survey_edge
-- -----------------------------------------------------------------------------
create table if not exists survey_edge (
  id                       text primary key,
  source_id                text not null references survey_source(id),
  primary_run_id           text not null references survey_run(id),
  source_row_ids           text not null check (json_valid(source_row_ids)),
  route_id                 text not null,
  assoc_id                 integer,
  routeleg                 integer not null check (routeleg in (1, 2)),
  direction                text not null check (direction in ('out', 'return')),
  from_rank_id             text not null references survey_rank(id),
  to_rank_id               text not null references survey_rank(id),
  from_rule                text not null,
  to_rule                  text not null,
  from_confidence          real not null check (from_confidence >= 0 and from_confidence <= 1),
  to_confidence            real not null check (to_confidence >= 0 and to_confidence <= 1),
  fare_zar                 real check (fare_zar is null or fare_zar >= 0),
  distance_km              real not null check (distance_km > 0),
  survey_reported_length_km real,
  path_geometry            text not null check (json_valid(path_geometry)),
  pair_rule                text not null check (pair_rule in (
                             'mirrored_endpoints_same_period',
                             'mirrored_endpoints',
                             'reversed_labels',
                             'unpaired')),
  pair_confidence          real not null check (pair_confidence >= 0 and pair_confidence <= 1),
  survey_date              text,
  survey_period            integer,
  category                 text,
  quality_flags            text not null default '[]' check (json_valid(quality_flags)),
  created_at               text not null,
  constraint survey_edge_distinct_endpoints check (from_rank_id <> to_rank_id),
  constraint survey_edge_row_ids_arity check (json_array_length(source_row_ids) between 1 and 2)
);

-- Postgres enforces `primary_run_id = any (source_row_ids)` declaratively;
-- SQLite cannot put a subquery in a CHECK, so the same rule is a trigger.
create trigger if not exists survey_edge_self_row_check
before insert on survey_edge
for each row
when not exists (select 1 from json_each(new.source_row_ids) where value = new.primary_run_id)
begin
  select raise(abort, 'survey_edge.primary_run_id must appear in source_row_ids');
end;

-- -----------------------------------------------------------------------------
-- Indexes (the GIN/GIST variants have no SQLite equivalent)
-- -----------------------------------------------------------------------------
create index if not exists survey_facility_norm_name_idx on survey_facility (normalized_name);
create index if not exists survey_facility_place_source_idx on survey_facility (place_source_id);
create index if not exists survey_rank_norm_name_idx on survey_rank (normalized_name);
create index if not exists survey_rank_registry_idx on survey_rank (registry);
create index if not exists survey_resolution_run_idx on survey_resolution (survey_run_id);
create index if not exists survey_resolution_rank_idx on survey_resolution (rank_id);
create index if not exists survey_edge_from_rank_idx on survey_edge (from_rank_id);
create index if not exists survey_edge_to_rank_idx on survey_edge (to_rank_id);
create index if not exists survey_edge_route_idx on survey_edge (route_id);
create index if not exists survey_edge_direction_idx on survey_edge (direction);
