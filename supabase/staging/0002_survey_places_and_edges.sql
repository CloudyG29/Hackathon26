-- =============================================================================
-- Phase 2 - place resolution and corridor direction assignment (PROPOSED)
--
-- Creates the *derived* layer that sits between the raw observations
-- (staging.survey_run, phase 1) and any future graph. Nothing here is applied:
-- this file is deliberately kept OUT of supabase/migrations/ so that
-- `supabase db push` / `supabase migration up` cannot pick it up.
--
-- Design rules
--   1. Phase 1 output is read-only. Every table below references
--      staging.survey_run / staging.survey_source and never updates them.
--   2. Nothing here is a guess without a record. Every resolved rank id is
--      written together with the rule that produced it, a confidence in
--      [0,1], the distance the rule was evaluated at, the runner-up candidate
--      and a flag list. A later phase (or a human) can override any row
--      without touching the observations.
--   3. Survey grouping and inferred direction are separate columns.
--      survey_edge.routeleg holds the ORIGINAL survey value (1 or 2, never
--      null) while survey_edge.direction holds the INFERRED 'out'/'return'
--      produced by pairing. The two are never merged into one column.
--   4. Direction is inferred per observation, not per route: survey_edge has
--      one row per survey_run (primary_run_id) and carries the ids of the
--      runs that justify it (source_row_ids), so a 3-period route yields 6
--      directed edges, not 2.
--   5. Geometry is WGS84 (EPSG:4326) LineString, oriented to run from
--      from_rank_id to to_rank_id. Survey traces stored as MultiLineString
--      are reduced to their longest part and flagged; the full original
--      geometry remains in survey_run.
--
-- Type mapping for the offline SQLite mirror is documented in
-- data/survey/staging/schema.phase2.sqlite.sql; column names and order are
-- identical in both dialects.
-- =============================================================================

create schema if not exists staging;

-- -----------------------------------------------------------------------------
-- survey_place_source: provenance for the place corpus used to resolve labels
-- -----------------------------------------------------------------------------
create table if not exists staging.survey_place_source (
  id               text primary key,
  title            text not null,
  publisher        text not null,
  layer_url        text not null,
  retrieved_at     timestamptz not null,
  retrieved_by     text not null,
  snapshot_path    text not null,
  snapshot_sha256  text not null,
  feature_count    integer not null,
  geometry_type    text not null,
  native_srid      integer,
  survey_date_min  date,
  survey_date_max  date,
  licence          text,
  caveats          text[] not null default '{}',
  created_at       timestamptz not null default now(),
  constraint survey_place_source_sha256_hex check (snapshot_sha256 ~ '^[0-9a-f]{64}$')
);

comment on table staging.survey_place_source is
  'One row per external place corpus. Phase 2 needs a name->point corpus to '
  'resolve survey labels; phase 0 archived the route layer only.';

-- -----------------------------------------------------------------------------
-- survey_facility: the surveyed rank corpus, one row per source feature
-- -----------------------------------------------------------------------------
create table if not exists staging.survey_facility (
  id                   text primary key,          -- 'fac-f1004' (source fid)
  place_source_id      text not null references staging.survey_place_source(id),
  source_fid           integer not null,
  name                 text not null,             -- FXFACINAME, verbatim
  normalized_name      text not null,             -- matching key (typo fixes, generic words removed)
  kind                 text,                      -- TYPEFACILI, lowercased, verbatim otherwise
  town                 text,                      -- TOWN
  suburb               text,                      -- SURBURB
  region               text,                      -- REGION
  municipality_type    text,                      -- FXTYPEMUNI
  longitude            double precision not null,
  latitude             double precision not null,
  location_source      text not null check (location_source in ('cordinates', 'geometry')),
  assoc_count          integer,                   -- NUMASSOC, verbatim
  survey_submitted_on  date,                      -- FXDATESUBM
  raw_record           jsonb not null,
  created_at           timestamptz not null default now(),
  constraint survey_facility_source_unique unique (place_source_id, source_fid),
  -- Structural sanity only: the source's own survey extent.
  constraint survey_facility_lon_range check (longitude between 14 and 36),
  constraint survey_facility_lat_range check (latitude between -35 and -20)
);

comment on column staging.survey_facility.location_source is
  'CORDINATES is a survey-entered "lat, lon" text field; geometry is the '
  'point the layer itself returns. The text field wins when both parse, so '
  'the choice is recorded per row.';

-- -----------------------------------------------------------------------------
-- survey_rank: the place registry every edge endpoint points at
-- -----------------------------------------------------------------------------
create table if not exists staging.survey_rank (
  id                text primary key,             -- 'rank-f57' | 'rank-mphalane-taxi-rank'
  name              text not null,
  normalized_name   text,
  area              text,
  longitude         double precision not null,
  latitude          double precision not null,
  registry          text not null check (registry in ('facility', 'derived')),
  location_source   text not null check (location_source in ('facility_survey', 'survey_endpoint')),
  kind              text,                         -- formal | informal | unknown
  facility_id       text references staging.survey_facility(id),
  created_by_rule   text,                         -- rule that first created a derived rank
  created_from_run_id text references staging.survey_run(id),
  landmark_notes    text,
  raw_record        jsonb,
  created_at        timestamptz not null default now(),
  constraint survey_rank_facility_pairing
    check ((registry = 'facility') = (facility_id is not null)),
  constraint survey_rank_derived_provenance
    check (registry = 'facility' or (created_by_rule is not null and created_from_run_id is not null)),
  constraint survey_rank_lon_range check (longitude between 14 and 36),
  constraint survey_rank_lat_range check (latitude between -35 and -20)
);

comment on column staging.survey_rank.registry is
  'facility = surveyed rank (ground truth coordinates); derived = a loading '
  'point or town node created from a survey endpoint. Derived is not a '
  'synonym for wrong, but it is not a surveyed place either.';

-- -----------------------------------------------------------------------------
-- survey_resolution: one row per (survey_run, endpoint role) - the audit trail
-- -----------------------------------------------------------------------------
create table if not exists staging.survey_resolution (
  id                   text primary key,          -- '<survey_run_id>:<role>'
  survey_run_id        text not null references staging.survey_run(id),
  role                 text not null check (role in ('origin', 'destination')),
  label                text,                      -- survey label, verbatim (may be null)
  normalized_label     text,
  endpoint_lon         double precision not null,
  endpoint_lat         double precision not null,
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
  rank_id              text not null references staging.survey_rank(id),
  confidence           numeric not null check (confidence >= 0 and confidence <= 1),
  distance_m           double precision,          -- endpoint -> chosen rank
  candidate_count      integer not null default 0,
  alternate_rank_id    text references staging.survey_rank(id),
  alternate_rule       text,                      -- what the runner-up rule would have chosen
  alternate_distance_m double precision,
  geometry_agrees      boolean,                   -- run-level: do the two labels fit their own endpoints?
  flags                text[] not null default '{}',
  created_at           timestamptz not null default now(),
  constraint survey_resolution_role_unique unique (survey_run_id, role)
);

comment on column staging.survey_resolution.alternate_rank_id is
  'The best candidate the rule chain rejected. This is how a reviewer sees '
  '"the name said X, the geometry said Y" without re-running the chain.';

-- -----------------------------------------------------------------------------
-- survey_edge: one directed edge per survey observation
-- -----------------------------------------------------------------------------
create table if not exists staging.survey_edge (
  id                       text primary key,      -- 'edge-cr0001:fid-1'
  source_id                text not null references staging.survey_source(id),
  primary_run_id           text not null references staging.survey_run(id),
  -- The paired runs that justify this edge: one when the route was surveyed
  -- one way only, two when a mirrored counterpart exists.
  source_row_ids           text[] not null,
  route_id                 text not null,
  assoc_id                 integer,
  routeleg                 integer not null check (routeleg in (1, 2)),   -- ORIGINAL survey value
  direction                text not null check (direction in ('out', 'return')), -- INFERRED
  from_rank_id             text not null references staging.survey_rank(id),
  to_rank_id               text not null references staging.survey_rank(id),
  from_rule                text not null,         -- provenance of each endpoint resolution
  to_rule                  text not null,
  from_confidence          numeric not null check (from_confidence >= 0 and from_confidence <= 1),
  to_confidence            numeric not null check (to_confidence >= 0 and to_confidence <= 1),
  fare_zar                 numeric check (fare_zar is null or fare_zar >= 0),
  distance_km              numeric not null check (distance_km > 0),        -- derived from path_geometry
  survey_reported_length_km numeric,              -- ROUTELENGT, verbatim: the association's own figure
  path_geometry            geometry(LineString, 4326) not null,
  pair_rule                text not null check (pair_rule in (
                             'mirrored_endpoints_same_period',
                             'mirrored_endpoints',
                             'reversed_labels',
                             'unpaired')),
  pair_confidence          numeric not null check (pair_confidence >= 0 and pair_confidence <= 1),
  survey_date              date,
  survey_period            integer,
  category                 text,
  quality_flags            text[] not null default '{}',
  created_at               timestamptz not null default now(),
  constraint survey_edge_distinct_endpoints check (from_rank_id <> to_rank_id),
  constraint survey_edge_row_ids_arity check (array_length(source_row_ids, 1) between 1 and 2),
  constraint survey_edge_self_row check (primary_run_id = any (source_row_ids))
);

comment on column staging.survey_edge.source_row_ids is
  'Element-level referential integrity into survey_run cannot be expressed as '
  'a foreign key. resolve-survey-places.ts asserts every id exists and '
  'primary_run_id = any(source_row_ids) is enforced by constraint; a phase 3 '
  'trigger can close the remaining gap.';
comment on column staging.survey_edge.distance_km is
  'Geodesic length of path_geometry, NOT the length of the real corridor. '
  'Long-distance traces stop at the study boundary, so both this and '
  'survey_reported_length_km must be read together.';
comment on column staging.survey_edge.routeleg is
  'Survey grouping value (1 or 2). Never overwritten by the inferred direction.';
comment on column staging.survey_edge.pair_rule is
  'How direction was inferred, not what the survey said. Pairing is a matching: ' ||
  'when two rows are named in source_row_ids both edges name each other, so ' ||
  'source_row_ids can be trusted as a pair rather than as one run''s preference. ' ||
  'unpaired means no mirrored counterpart was found and direction rests on routeleg.';
comment on column staging.survey_edge.direction is
  'out = routeleg 1, return = routeleg 2, i.e. the inferred direction. It is a ' ||
  'function of routeleg plus the pairing, never of a geometry bearing.';

-- -----------------------------------------------------------------------------
-- Indexes
-- -----------------------------------------------------------------------------
create index if not exists survey_facility_norm_name_idx
  on staging.survey_facility (normalized_name);
create index if not exists survey_facility_place_source_idx
  on staging.survey_facility (place_source_id);
create index if not exists survey_rank_norm_name_idx
  on staging.survey_rank (normalized_name);
create index if not exists survey_rank_registry_idx
  on staging.survey_rank (registry);
create index if not exists survey_resolution_run_idx
  on staging.survey_resolution (survey_run_id);
create index if not exists survey_resolution_rank_idx
  on staging.survey_resolution (rank_id);
create index if not exists survey_resolution_low_confidence_idx
  on staging.survey_resolution (confidence) where confidence < 0.6;
create index if not exists survey_edge_from_rank_idx
  on staging.survey_edge (from_rank_id);
create index if not exists survey_edge_to_rank_idx
  on staging.survey_edge (to_rank_id);
create index if not exists survey_edge_route_idx
  on staging.survey_edge (route_id);
create index if not exists survey_edge_direction_idx
  on staging.survey_edge (direction);
create index if not exists survey_edge_quality_flags_idx
  on staging.survey_edge using gin (quality_flags);
create index if not exists survey_edge_path_geom_idx
  on staging.survey_edge using gist (path_geometry);

-- The staging schema is build-time only: it must never be exposed through
-- PostgREST, and the anon/authenticated roles must never see it.
revoke all on schema staging from anon, authenticated;
revoke all on all tables in schema staging from anon, authenticated;
