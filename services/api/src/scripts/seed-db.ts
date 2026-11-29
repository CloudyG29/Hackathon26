/**
 * Seeds the live Supabase tables from a checked-in dataset.
 *
 * Target schema — the flat tables the API actually queries (verified against
 * the deployed project, not the migrations under supabase/migrations):
 *
 *   ranks          (id, name, area, city, lat, lng)
 *   routes         (id, from_rank_id, to_rank_id, fare, time_mins, is_blocked, path)
 *   demand_signals (id, user_id, from_rank_id, to_rank_id, created_at)
 *
 * Datasets:
 *   demo (default)  data/demo/joburg-corridor.json — the five-rank Johannesburg
 *                   corridor the app demos. Canonical: the rows that were live
 *                   in Supabase were exported into it, and the mobile sample
 *                   fixtures mirror it.
 *   csir            data/seed/*.json — the CSIR Tshwane survey corpus. It is
 *                   not clean enough to serve, so it needs --allow-unclean.
 *
 * Flags:
 *   --dataset <demo|csir>  pick the dataset (default demo).
 *   --allow-unclean        required for --dataset csir.
 *   --wipe                 delete demand_signals, routes and ranks first.
 *                          Without it the script only upserts, so a failed run
 *                          can never leave the tables empty the way the old
 *                          version did (it wiped first, then died on a column
 *                          that does not exist).
 *   --dry-run              resolve and verify the dataset, write nothing.
 *                          Works without Supabase credentials.
 *
 * Usage (repo root):
 *   npm run seed:db --workspace @hackathon26/api -- --dry-run
 *   npm run seed:db --workspace @hackathon26/api
 *   npm run seed:db --workspace @hackathon26/api -- --wipe
 */
import 'dotenv/config';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { config, hasSupabaseCredentials } from '../config';

/** Demo demand rows carry this user id so they can be told apart and re-seeded. */
const DEMO_USER = 'demo_seed';

/** PostgREST deletes need a filter; this id matches every row in these tables. */
const NEVER_ID = '00000000-0000-0000-0000-000000000000';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

const UNCLEAN_CSIR_MESSAGE = [
  'data/seed holds the CSIR Tshwane survey, which is not clean enough to deploy:',
  '  - 50 of its 191 ranks have no route, so planning to/from them always fails',
  '  - placeholder place names ("Noway", "Maybe taxi rank") and 102 one-way-only pairs',
  '  - only 3 Johannesburg and 1 Soweto rank, so the demo corridor is not covered',
  'Seed the demo corridor (the default), or pass --allow-unclean to override.',
].join('\n');

// ---------------------------------------------------------------------------
// Dataset shapes. Seed files use { latitude, longitude }; the tables store lat/lng.
// ---------------------------------------------------------------------------

interface SeedPoint {
  latitude: number;
  longitude: number;
}

interface SeedRank {
  id: string;
  name: string;
  area?: string;
  city?: string;
  location: SeedPoint;
}

interface SeedRoute {
  id: string;
  fromRankId: string;
  toRankId: string;
  fareZar: number | null;
  estimatedMinutes: number | null;
  isBlocked?: boolean;
  path: SeedPoint[];
}

interface DemoDemandSpec {
  id: string;
  routeId: string;
  occurrences: number;
  windowHours: number;
}

/** One demand tap, already anchored relative to the moment of seeding. */
interface DemandTap {
  id: string;
  fromRankId: string;
  toRankId: string;
  createdAt: string;
}

interface Dataset {
  label: string;
  ranks: SeedRank[];
  routes: SeedRoute[];
  demand: DemandTap[];
}

interface Options {
  dataset: 'demo' | 'csir';
  wipe: boolean;
  dryRun: boolean;
  allowUnclean: boolean;
}

const USAGE = [
  'Usage: npm run seed:db --workspace @hackathon26/api [-- [flags]]',
  '  --dataset <demo|csir>  dataset to seed (default: demo)',
  '  --allow-unclean        permit --dataset csir',
  '  --wipe                 delete existing rows before seeding',
  '  --dry-run              resolve and verify only, write nothing',
].join('\n');

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

function parseArgs(argv: string[]): Options {
  const options: Options = { dataset: 'demo', wipe: false, dryRun: false, allowUnclean: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--wipe') {
      options.wipe = true;
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--allow-unclean') {
      options.allowUnclean = true;
    } else if (arg === '--dataset') {
      const value = argv[index + 1];
      if (value !== 'demo' && value !== 'csir') {
        throw new Error(`--dataset expects "demo" or "csir", got ${value ?? 'nothing'}`);
      }
      options.dataset = value;
      index += 1;
    } else {
      throw new Error(`unknown argument ${arg ?? ''}`);
    }
  }
  return options;
}

// ---------------------------------------------------------------------------
// Loading datasets
// ---------------------------------------------------------------------------

async function readJson<T>(relativePath: string): Promise<T> {
  return JSON.parse(await readFile(path.join(repoRoot, relativePath), 'utf8')) as T;
}

async function loadDemoDataset(now: Date): Promise<Dataset> {
  const file = await readJson<{
    capturedAt?: string;
    ranks: SeedRank[];
    routes: SeedRoute[];
    demandSignals: DemoDemandSpec[];
  }>('data/demo/joburg-corridor.json');

  const routes = file.routes.map((route) => ({ ...route, isBlocked: route.isBlocked ?? false }));
  return {
    label: `demo corridor (captured ${file.capturedAt ?? 'unknown date'})`,
    ranks: file.ranks,
    routes,
    demand: expandDemoDemand(file.demandSignals, routes, now),
  };
}

/**
 * Spreads each spec's taps evenly from "now" back over its window, so the
 * demand display has fresh signals instead of the stale 2026-09 timestamps the
 * old script wrote. The newest tap is always within the last window/occurrences.
 */
function expandDemoDemand(specs: DemoDemandSpec[], routes: SeedRoute[], now: Date): DemandTap[] {
  const routeById = new Map(routes.map((route) => [route.id, route]));
  const taps: DemandTap[] = [];
  for (const spec of specs) {
    if (!Number.isInteger(spec.occurrences) || spec.occurrences < 1) {
      throw new Error(`demand signal ${spec.id}: occurrences must be a positive integer`);
    }
    if (!Number.isFinite(spec.windowHours) || spec.windowHours <= 0) {
      throw new Error(`demand signal ${spec.id}: windowHours must be positive`);
    }
    const route = routeById.get(spec.routeId);
    if (!route) throw new Error(`demand signal ${spec.id} references unknown route ${spec.routeId}`);
    const stepMs = (spec.windowHours * 3_600_000) / spec.occurrences;
    for (let index = 0; index < spec.occurrences; index += 1) {
      taps.push({
        id: `${spec.id}-${index + 1}`,
        fromRankId: route.fromRankId,
        toRankId: route.toRankId,
        createdAt: new Date(now.getTime() - index * stepMs).toISOString(),
      });
    }
  }
  return taps;
}

interface CsirRankRecord {
  id: string;
  name: string;
  area?: string;
  location: SeedPoint;
}

interface CsirLegRecord {
  id: string;
  routeId?: string;
  direction?: 'out' | 'return';
  fromRankId: string;
  toRankId: string;
  fareZar: number | null;
  estimatedMinutes: number | null;
  path?: SeedPoint[];
}

interface CsirRouteRecord {
  id: string;
  isBlocked?: boolean;
}

interface CsirSignalRecord {
  id: string;
  routeId?: string;
  direction?: 'out' | 'return';
  signalAt: string;
}

async function loadCsirDataset(now: Date): Promise<Dataset> {
  const [rankFile, legFile, routeFile, demandFile] = await Promise.all([
    readJson<{ ranks: CsirRankRecord[] }>('data/seed/ranks.json'),
    readJson<{ legs: CsirLegRecord[] }>('data/seed/legs.json'),
    readJson<{ routes: CsirRouteRecord[] }>('data/seed/routes.json'),
    readJson<{ signals: CsirSignalRecord[] }>('data/seed/demand-demo.json'),
  ]);

  const blockedByRoute = new Map(routeFile.routes.map((route) => [route.id, route.isBlocked ?? false]));

  const ranks: SeedRank[] = rankFile.ranks.map((rank) => {
    const { locality, city } = splitArea(rank.area);
    return { id: rank.id, name: rank.name, area: locality, city, location: rank.location };
  });

  // One route row per directed leg: the flat schema puts fare, duration and the
  // strike toggle on the edge itself, and keeps the surveyed geometry in path.
  const routes: SeedRoute[] = legFile.legs.map((leg) => ({
    id: leg.id,
    fromRankId: leg.fromRankId,
    toRankId: leg.toRankId,
    fareZar: leg.fareZar,
    estimatedMinutes: leg.estimatedMinutes,
    isBlocked: leg.routeId ? blockedByRoute.get(leg.routeId) ?? false : false,
    path: leg.path ?? [],
  }));

  return {
    label: 'CSIR Tshwane survey (unclean)',
    ranks,
    routes,
    demand: reanchorCsirDemand(demandFile.signals, legFile.legs, now),
  };
}

/** "Mamelodi, City of Tshwane" -> locality "Mamelodi", city "City of Tshwane". */
function splitArea(area?: string): { locality?: string; city?: string } {
  const trimmed = area?.trim();
  if (!trimmed) return {};
  const parts = trimmed.split(',').map((part) => part.trim()).filter(Boolean);
  const city = parts.length >= 2 ? parts[parts.length - 1] : undefined;
  if (!city) return { locality: trimmed };
  return { locality: parts.slice(0, -1).join(', '), city };
}

/**
 * Keeps the survey signals' relative spacing but slides the whole series so the
 * newest one lands "now" — otherwise the corpus (imported Sept 2026) falls
 * outside every window the demand endpoint queries.
 */
function reanchorCsirDemand(signals: CsirSignalRecord[], legs: CsirLegRecord[], now: Date): DemandTap[] {
  const legByKey = new Map(legs.map((leg) => [`${leg.routeId ?? ''}:${leg.direction ?? ''}`, leg]));
  const resolved: Array<{ id: string; fromRankId: string; toRankId: string; at: number }> = [];
  for (const signal of signals) {
    if (!signal.routeId) continue;
    const leg = legByKey.get(`${signal.routeId}:${signal.direction ?? ''}`);
    const at = Date.parse(signal.signalAt);
    if (!leg || Number.isNaN(at)) continue;
    resolved.push({ id: signal.id, fromRankId: leg.fromRankId, toRankId: leg.toRankId, at });
  }
  if (resolved.length < signals.length) {
    console.warn(`  skipped ${signals.length - resolved.length} demand signals with no matching leg`);
  }
  if (resolved.length === 0) return [];

  const latest = Math.max(...resolved.map((signal) => signal.at));
  const shiftMs = now.getTime() - latest;
  return resolved.map((signal) => ({
    id: signal.id,
    fromRankId: signal.fromRankId,
    toRankId: signal.toRankId,
    createdAt: new Date(signal.at + shiftMs).toISOString(),
  }));
}

// ---------------------------------------------------------------------------
// Validation: catch dataset mistakes here, not as half-applied writes
// ---------------------------------------------------------------------------

function validateDataset(dataset: Dataset): void {
  const rankIds = new Set(dataset.ranks.map((rank) => rank.id));
  const routeIds = new Set<string>();
  for (const route of dataset.routes) {
    if (routeIds.has(route.id)) throw new Error(`duplicate route id ${route.id}`);
    routeIds.add(route.id);
    if (!rankIds.has(route.fromRankId)) throw new Error(`route ${route.id}: unknown origin rank ${route.fromRankId}`);
    if (!rankIds.has(route.toRankId)) throw new Error(`route ${route.id}: unknown destination rank ${route.toRankId}`);
    if (route.path.length < 2) throw new Error(`route ${route.id}: path needs at least 2 points`);
    if (route.fareZar === null || !Number.isFinite(route.fareZar)) throw new Error(`route ${route.id}: missing fare`);
    if (route.estimatedMinutes === null || !Number.isFinite(route.estimatedMinutes)) {
      throw new Error(`route ${route.id}: missing duration`);
    }
  }
  for (const tap of dataset.demand) {
    if (!rankIds.has(tap.fromRankId) || !rankIds.has(tap.toRankId)) {
      throw new Error(`demand tap ${tap.id}: unknown rank`);
    }
    if (Number.isNaN(Date.parse(tap.createdAt))) throw new Error(`demand tap ${tap.id}: invalid timestamp`);
  }
}

function describeDataset(dataset: Dataset): void {
  const blocked = dataset.routes.filter((route) => route.isBlocked).length;
  const served = new Set(dataset.routes.flatMap((route) => [route.fromRankId, route.toRankId]));
  const isolated = dataset.ranks.filter((rank) => !served.has(rank.id)).length;
  console.log(`  ${dataset.ranks.length} ranks, ${dataset.routes.length} routes (${blocked} strike-blocked), ${dataset.demand.length} demand signals`);
  if (isolated > 0) {
    console.warn(`  ${isolated} ranks carry no route, so planning to/from them always returns "no route"`);
  }
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

function toRankRow(rank: SeedRank): Record<string, unknown> {
  return {
    id: rank.id,
    name: rank.name,
    area: rank.area ?? null,
    city: rank.city ?? null,
    lat: rank.location.latitude,
    lng: rank.location.longitude,
  };
}

function toRouteRow(route: SeedRoute): Record<string, unknown> {
  return {
    id: route.id,
    from_rank_id: route.fromRankId,
    to_rank_id: route.toRankId,
    fare: route.fareZar,
    time_mins: route.estimatedMinutes,
    is_blocked: route.isBlocked ?? false,
    path: route.path.map((point) => ({ lat: point.latitude, lng: point.longitude })),
  };
}

function toDemandRow(tap: DemandTap): Record<string, unknown> {
  return {
    id: deterministicUuid(tap.id),
    user_id: DEMO_USER,
    from_rank_id: tap.fromRankId,
    to_rank_id: tap.toRankId,
    created_at: tap.createdAt,
  };
}

/** Same seed id -> same uuid every run, so re-seeding upserts instead of piling up. */
function deterministicUuid(seed: string): string {
  const hex = createHash('sha256').update(seed).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

async function writeDataset(supabase: SupabaseClient, dataset: Dataset, options: Options): Promise<void> {
  if (options.wipe) {
    // Dependents first. Every live id is a plain string, so one always-true
    // filter clears the table without depending on row counts.
    for (const table of ['demand_signals', 'routes', 'ranks'] as const) {
      const { error } = await supabase.from(table).delete().neq('id', NEVER_ID);
      if (error) throw new Error(`wipe ${table}: ${error.message}`);
      console.log(`  wiped ${table}`);
    }
  }

  await upsertRows(supabase, 'ranks', dataset.ranks.map(toRankRow), 500);
  await upsertRows(supabase, 'routes', dataset.routes.map(toRouteRow), 100);
  await upsertRows(supabase, 'demand_signals', dataset.demand.map(toDemandRow), 500);

  await verifyCounts(supabase, dataset, options);
}

async function upsertRows(
  supabase: SupabaseClient,
  table: string,
  rows: Array<Record<string, unknown>>,
  chunkSize: number,
): Promise<void> {
  for (let start = 0; start < rows.length; start += chunkSize) {
    const { error } = await supabase
      .from(table)
      .upsert(rows.slice(start, start + chunkSize), { onConflict: 'id' });
    if (error) throw new Error(`upsert ${table} from row ${start}: ${error.message}`);
  }
  console.log(`  upserted ${rows.length} rows into ${table}`);
}

/**
 * Reads the row counts back. After --wipe they must match exactly; on an
 * upsert-only run extra rows mean a different dataset is also in the table
 * (mixing the demo corridor with the CSIR corpus makes the graph nonsensical).
 */
async function verifyCounts(supabase: SupabaseClient, dataset: Dataset, options: Options): Promise<void> {
  const expected: Array<[string, number]> = [
    ['ranks', dataset.ranks.length],
    ['routes', dataset.routes.length],
    ['demand_signals', dataset.demand.length],
  ];
  let failed = false;
  for (const [table, count] of expected) {
    const { count: actual, error } = await supabase.from(table).select('id', { count: 'exact', head: true });
    if (error) throw new Error(`count ${table}: ${error.message}`);
    const found = actual ?? 0;
    if (found === count) {
      console.log(`  ${table}: ${found} rows`);
      continue;
    }
    if (!options.wipe && found > count) {
      console.warn(`  ${table}: ${found} rows, ${found - count} more than this dataset (another dataset is still in the table; pass --wipe)`);
      continue;
    }
    console.error(`  ${table}: expected ${count} rows, found ${found}`);
    failed = true;
  }
  if (failed) throw new Error('row counts did not match the dataset');
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  let options: Options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error: unknown) {
    console.error(`${error instanceof Error ? error.message : error}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }

  if (options.dataset === 'csir' && !options.allowUnclean) {
    console.error(UNCLEAN_CSIR_MESSAGE);
    process.exitCode = 2;
    return;
  }

  const now = new Date();
  const dataset = options.dataset === 'demo' ? await loadDemoDataset(now) : await loadCsirDataset(now);
  validateDataset(dataset);
  console.log(`Dataset: ${dataset.label}`);
  describeDataset(dataset);

  if (options.dryRun) {
    console.log('Dry run: nothing was written.');
    return;
  }

  if (!hasSupabaseCredentials || !config.supabaseUrl || !config.supabaseServiceRoleKey) {
    console.error('seed:db needs SUPABASE_URL and SUPABASE_SECRET_KEY in services/api/.env');
    process.exitCode = 1;
    return;
  }

  const supabase = createClient(config.supabaseUrl, config.supabaseServiceRoleKey, {
    auth: { persistSession: false },
  });
  await writeDataset(supabase, dataset, options);
  console.log('Seed complete.');
}

main().catch((error: unknown) => {
  console.error(`Seed failed: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
});
