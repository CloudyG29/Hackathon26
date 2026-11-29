-- Flat schema: the three tables services/api actually queries.
--
-- WHY THIS FILE EXISTS
-- --------------------
-- 0001-0003 describe an early geography/legs/associations design that the
-- deployed project never adopted. The running API (planner, ranks search,
-- demand, marshal) reads and writes exactly:
--
--   ranks(id, name, area, city, lat, lng)
--   routes(id, from_rank_id, to_rank_id, fare, time_mins, is_blocked, path)
--   demand_signals(id, user_id, from_rank_id, to_rank_id, created_at)
--
-- plus two provenance columns the marshal console writes: routes.source and
-- routes.updated_at. This migration is the reconciliation of the migrations
-- with that live schema. It is safe to run twice, and safe to run on either
-- kind of project:
--
--   * on the deployed project every statement is guarded, so it only adds
--     source/updated_at and the indexes below;
--   * on a project built from 0001-0003 it creates the flat columns and
--     relaxes the legacy NOT NULL / CHECK constraints, so the same API inserts
--     succeed there too.
--
-- Nothing is dropped: the live database is the source of truth, and a legacy
-- column that is no longer read is harmless once it stops being mandatory.
-- `supabase db push` refuses to run with a gap in the history, so 0001-0003
-- stay as superseded files rather than being deleted.
--
-- Writes are performed by services/api with the secret (service-role) key,
-- which bypasses RLS; the policies below only enable public reads.

-- Ranks: anywhere a commuter boards, alights or changes vehicle.
create table if not exists public.ranks (
  id   text primary key,
  name text not null,
  area text,
  city text,
  lat  double precision,
  lng  double precision
);

-- 0001's ranks table used a PostGIS point and no lat/lng. Add the flat columns
-- (no-ops where they already exist)...
alter table public.ranks add column if not exists area text;
alter table public.ranks add column if not exists city text;
alter table public.ranks add column if not exists lat double precision;
alter table public.ranks add column if not exists lng double precision;

-- ...and stop requiring the point, because the seeder only writes lat/lng.
do $$
begin
  if exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'ranks'
      and column_name = 'location'
      and is_nullable = 'NO'
  ) then
    alter table public.ranks alter column location drop not null;
  end if;
end;
$$;

-- Routes: one directed edge between two ranks, fare and duration included.
create table if not exists public.routes (
  id           text primary key,
  from_rank_id text not null references public.ranks (id) on delete cascade,
  to_rank_id   text not null references public.ranks (id) on delete cascade,
  fare         numeric(10, 2) not null default 0 check (fare >= 0),
  time_mins    integer not null default 0 check (time_mins >= 0),
  is_blocked   boolean not null default false,
  path         jsonb,
  source       text,
  updated_at   timestamptz
);

alter table public.routes add column if not exists from_rank_id text;
alter table public.routes add column if not exists to_rank_id text;
alter table public.routes add column if not exists fare numeric(10, 2) default 0;
alter table public.routes add column if not exists time_mins integer default 0;
alter table public.routes add column if not exists is_blocked boolean not null default false;
alter table public.routes add column if not exists path jsonb;
alter table public.routes add column if not exists source text;
-- Nullable on purpose: rows written before this column existed have no known
-- write time, and the API reports null rather than inventing one.
alter table public.routes add column if not exists updated_at timestamptz;

-- 0002 made routes a named service (label/category/mode NOT NULL). Those
-- columns are unread now, but they must stop being mandatory or the flat
-- inserts cannot land.
do $$
declare
  legacy_column text;
begin
  foreach legacy_column in array array['label', 'category', 'mode'] loop
    if exists (
      select 1
      from information_schema.columns
      where table_schema = 'public'
        and table_name = 'routes'
        and column_name = legacy_column
        and is_nullable = 'NO'
    ) then
      execute format(
        'alter table public.routes alter column %I drop not null',
        legacy_column
      );
    end if;
  end loop;
end;
$$;

-- Demand: one row per "I want to travel" tap on a corridor, aggregated at read
-- time (see services/api/src/demand.ts). No route_id: a tap is a pair of ranks.
create table if not exists public.demand_signals (
  id           uuid primary key default gen_random_uuid(),
  user_id      text,
  from_rank_id text not null references public.ranks (id) on delete cascade,
  to_rank_id   text not null references public.ranks (id) on delete cascade,
  created_at   timestamptz not null default now()
);

alter table public.demand_signals add column if not exists user_id text;
alter table public.demand_signals add column if not exists from_rank_id text;
alter table public.demand_signals add column if not exists to_rank_id text;
alter table public.demand_signals add column if not exists created_at timestamptz default now();

-- 0002's demand row was either a route tap or a rank tap. That CHECK rejects a
-- corridor tap with neither, so remove it (only it - other checks stay).
do $$
declare
  legacy_check text;
begin
  for legacy_check in
    select con.conname
    from pg_constraint con
    join pg_class rel on rel.oid = con.conrelid
    join pg_namespace nsp on nsp.oid = rel.relnamespace
    where nsp.nspname = 'public'
      and rel.relname = 'demand_signals'
      and con.contype = 'c'
      and pg_get_constraintdef(con.oid) ilike '%route_id%'
  loop
    execute format('alter table public.demand_signals drop constraint %I', legacy_check);
  end loop;
end;
$$;

-- Indexes the API's queries rely on.
create index if not exists routes_from_rank_idx on public.routes (from_rank_id);
create index if not exists routes_to_rank_idx on public.routes (to_rank_id);
-- The block toggle mirrors a strike onto the reverse direction by this pair.
create index if not exists routes_pair_idx on public.routes (from_rank_id, to_rank_id);
create index if not exists demand_signals_created_idx on public.demand_signals (created_at desc);
create index if not exists demand_signals_corridor_idx
  on public.demand_signals (from_rank_id, to_rank_id);

comment on column public.routes.fare is
  'Fare in rand for this direction only; fares are not symmetric (see the reverse row).';
comment on column public.routes.time_mins is
  'Typical traversal time in minutes. Named time_mins, not minutes, because that is what the live table uses.';
comment on column public.routes.path is
  'Surveyed road geometry as [{"lat":..,"lng":..}] JSON. Null means the map draws a straight line.';
comment on column public.routes.is_blocked is
  'Strike toggle. The marshal console blocks the reverse row too.';
comment on column public.routes.source is
  'Fare provenance: csir (survey), personal (operator-verified), community, or null.';
comment on column public.demand_signals.user_id is
  'Who tapped. The demo seeder writes demo_seed; the mobile app sends transitguide-mobile.';

-- Public reads, service-role writes (the API key bypasses RLS).
alter table public.ranks enable row level security;
alter table public.routes enable row level security;
alter table public.demand_signals enable row level security;

drop policy if exists "ranks are publicly readable" on public.ranks;
create policy "ranks are publicly readable"
  on public.ranks for select
  using (true);

drop policy if exists "routes are publicly readable" on public.routes;
create policy "routes are publicly readable"
  on public.routes for select
  using (true);

drop policy if exists "demand signals are publicly readable" on public.demand_signals;
create policy "demand signals are publicly readable"
  on public.demand_signals for select
  using (true);