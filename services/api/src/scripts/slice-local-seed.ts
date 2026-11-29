/**
 * Slices the generated CSIR corpus (data/seed/*.json) down to one local
 * corridor and emits an idempotent SQL seed plus a JSON summary.
 *
 * Why: the full corpus is 191 ranks / 335 directed legs, which is far more than
 * a local demo needs. A slice keeps `npm run seed:db -- --dataset csir` out of
 * the picture and gives the app a small, fully connected graph.
 *
 * Default box: Braamfontein & Parktown, Johannesburg. The CSIR survey is
 * Tshwane-only, so this default currently selects nothing — pass --bbox to
 * target a corridor that exists in data/seed (see the "Nearest ranks" line the
 * script prints when the box is empty).
 *
 * Pipeline:
 *   1. keep ranks inside the box
 *   2. keep legs with both endpoints inside (optionally also legs whose
 *      geometry enters the box, which pulls in their outside endpoints)
 *   3. drop self-loops
 *   4. collapse duplicate (from, to) pairs, keeping the most complete path
 *   5. mirror one-way legs that have no return
 *   6. drop ranks left with no legs
 *
 * Output columns match the deployed flat schema:
 *   ranks  (id, name, area, city, lat, lng)
 *   routes (id, from_rank_id, to_rank_id, fare, time_mins, is_blocked, path,
 *           source, updated_at)
 * `source` and `updated_at` do not exist on the live table yet, so the SQL
 * adds them with `add column if not exists` before inserting. Every generated
 * route is tagged source = 'csir'; marshal-verified fares can later be tagged
 * 'personal' or 'community'.
 *
 * Usage (repo root):
 *   npx tsx services/api/src/scripts/slice-local-seed.ts --dry-run
 *   npx tsx services/api/src/scripts/slice-local-seed.ts \
 *     --bbox=-25.80,-25.755,28.03,28.11
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GeoPoint, Leg, Rank, TaxiRoute } from '@hackathon26/shared';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const seedDir = path.join(repoRoot, 'data', 'seed');

const DEFAULT_OUT = path.join(seedDir, 'braam-parktown.sql');
const DEFAULT_SUMMARY = path.join(seedDir, 'braam-parktown.summary.json');

/** Braamfontein & Parktown. */
const DEFAULT_BBOX: BBox = { minLat: -26.208, maxLat: -26.165, minLng: 28.005, maxLng: 28.055 };

interface BBox {
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
}

interface Options {
  bbox: BBox;
  includePassThrough: boolean;
  allowEmpty: boolean;
  dryRun: boolean;
  outPath: string;
  summaryPath: string;
}

const USAGE = [
  'Usage: npx tsx services/api/src/scripts/slice-local-seed.ts [flags]',
  '  --bbox=<minLat,maxLat,minLng,maxLng>  box to slice (default Braamfontein & Parktown)',
  '  --include-pass-through                also keep legs whose geometry enters the box',
  '  --allow-empty                         write an empty seed instead of failing',
  '  --dry-run                             report only, write nothing',
  '  --out=<file>                          SQL path (default data/seed/braam-parktown.sql)',
  '  --summary=<file>                      summary path (default data/seed/braam-parktown.summary.json)',
].join('\n');

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

function parseBbox(raw: string): BBox {
  const parts = raw.split(',').map((part) => Number(part.trim()));
  if (parts.length !== 4 || parts.some((value) => !Number.isFinite(value))) {
    throw new Error(`--bbox expects minLat,maxLat,minLng,maxLng (got "${raw}")`);
  }
  const [minLat, maxLat, minLng, maxLng] = parts as [number, number, number, number];
  if (minLat >= maxLat || minLng >= maxLng) {
    throw new Error(`--bbox is inverted: minLat must be < maxLat and minLng < maxLng (got "${raw}")`);
  }
  return { minLat, maxLat, minLng, maxLng };
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    bbox: { ...DEFAULT_BBOX },
    includePassThrough: false,
    allowEmpty: false,
    dryRun: false,
    outPath: DEFAULT_OUT,
    summaryPath: DEFAULT_SUMMARY,
  };
  for (const arg of argv) {
    if (arg === '--include-pass-through') {
      options.includePassThrough = true;
    } else if (arg === '--allow-empty') {
      options.allowEmpty = true;
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg.startsWith('--bbox=')) {
      options.bbox = parseBbox(arg.slice('--bbox='.length));
    } else if (arg.startsWith('--out=')) {
      options.outPath = path.resolve(repoRoot, arg.slice('--out='.length));
    } else if (arg.startsWith('--summary=')) {
      options.summaryPath = path.resolve(repoRoot, arg.slice('--summary='.length));
    } else {
      throw new Error(`unknown argument ${arg}`);
    }
  }
  return options;
}

// ---------------------------------------------------------------------------
// Geometry helpers
// ---------------------------------------------------------------------------

function insideBox(point: GeoPoint, box: BBox): boolean {
  return (
    point.latitude >= box.minLat &&
    point.latitude <= box.maxLat &&
    point.longitude >= box.minLng &&
    point.longitude <= box.maxLng
  );
}

function pathEntersBox(leg: Leg, box: BBox): boolean {
  return (leg.path ?? []).some((point) => insideBox(point, box));
}

/** Rough kilometres, only used to point at the nearest ranks when a box is empty. */
function kilometresBetween(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const meanLatRad = (((a.lat + b.lat) / 2) * Math.PI) / 180;
  const dLatKm = (a.lat - b.lat) * 111.32;
  const dLngKm = (a.lng - b.lng) * 111.32 * Math.cos(meanLatRad);
  return Math.hypot(dLatKm, dLngKm);
}

/** Approximate path length in metres, for choosing between duplicate legs. */
function pathLengthMetres(path: GeoPoint[]): number {
  let total = 0;
  for (let index = 1; index < path.length; index += 1) {
    const previous = path[index - 1];
    const current = path[index];
    if (!previous || !current) continue;
    total += kilometresBetween(
      { lat: previous.latitude, lng: previous.longitude },
      { lat: current.latitude, lng: current.longitude },
    );
  }
  return total * 1000;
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

// ---------------------------------------------------------------------------
// Slicing and repair
// ---------------------------------------------------------------------------

interface SliceStats {
  seedRanks: number;
  seedLegs: number;
  ranksInBox: number;
  legsBothEndpoints: number;
  legsPassingThrough: number;
  outsideBoxRanks: number;
  selfLoopsDropped: number;
  duplicatesDropped: number;
  duplicated: Array<{ keptId: string; droppedIds: string[] }>;
  mirrored: number;
  isolatedDropped: number;
  unknownRankLegsDropped: number;
}

interface SliceResult {
  ranks: Rank[];
  legs: Leg[];
  stats: SliceStats;
}

function sliceDataset(
  allRanks: Rank[],
  allLegs: Leg[],
  options: Options,
): SliceResult {
  const knownRankIds = new Set(allRanks.map((rank) => rank.id));
  const validLegs = allLegs.filter((leg) => knownRankIds.has(leg.fromRankId) && knownRankIds.has(leg.toRankId));
  const stats: SliceStats = {
    seedRanks: allRanks.length,
    seedLegs: allLegs.length,
    ranksInBox: 0,
    legsBothEndpoints: 0,
    legsPassingThrough: 0,
    outsideBoxRanks: 0,
    selfLoopsDropped: 0,
    duplicatesDropped: 0,
    duplicated: [],
    mirrored: 0,
    isolatedDropped: 0,
    unknownRankLegsDropped: allLegs.length - validLegs.length,
  };

  const ranksInBox = allRanks.filter((rank) => insideBox(rank.location, options.bbox));
  const insideIds = new Set(ranksInBox.map((rank) => rank.id));
  stats.ranksInBox = ranksInBox.length;

  const directLegs = validLegs.filter((leg) => insideIds.has(leg.fromRankId) && insideIds.has(leg.toRankId));
  const passThroughLegs = validLegs.filter((leg) => pathEntersBox(leg, options.bbox));
  stats.legsBothEndpoints = directLegs.length;
  stats.legsPassingThrough = passThroughLegs.length;

  let ranks = [...ranksInBox];
  let legs = [...directLegs];

  if (options.includePassThrough) {
    const directIds = new Set(directLegs.map((leg) => leg.id));
    const extras = passThroughLegs.filter((leg) => !directIds.has(leg.id));
    const extraRankIds = new Set(
      extras.flatMap((leg) => [leg.fromRankId, leg.toRankId]).filter((id) => !insideIds.has(id)),
    );
    stats.outsideBoxRanks = extraRankIds.size;
    ranks = [...ranks, ...allRanks.filter((rank) => extraRankIds.has(rank.id))];
    legs = [...legs, ...extras];
  }

  // 1. Self-loops.
  legs = legs.filter((leg) => {
    if (leg.fromRankId === leg.toRankId) {
      stats.selfLoopsDropped += 1;
      return false;
    }
    return true;
  });

  // 2. Duplicate (from, to) pairs: keep the most complete path, then the shorter one.
  const byPair = new Map<string, Leg[]>();
  for (const leg of legs) {
    const key = `${leg.fromRankId}->${leg.toRankId}`;
    const bucket = byPair.get(key);
    if (bucket) bucket.push(leg);
    else byPair.set(key, [leg]);
  }
  const deduped: Leg[] = [];
  for (const bucket of byPair.values()) {
    if (bucket.length === 1) {
      deduped.push(bucket[0]!);
      continue;
    }
    const sorted = [...bucket].sort((a, b) => {
      const points = (b.path?.length ?? 0) - (a.path?.length ?? 0);
      if (points !== 0) return points;
      const metres = pathLengthMetres(a.path ?? []) - pathLengthMetres(b.path ?? []);
      if (metres !== 0) return metres;
      return a.id.localeCompare(b.id);
    });
    const kept = sorted[0]!;
    const droppedIds = sorted.slice(1).map((leg) => leg.id);
    stats.duplicatesDropped += droppedIds.length;
    stats.duplicated.push({ keptId: kept.id, droppedIds });
    deduped.push(kept);
  }
  legs = deduped;

  // 3. Mirror one-way legs that have no return.
  const pairs = new Set(legs.map((leg) => `${leg.fromRankId}->${leg.toRankId}`));
  const usedIds = new Set(legs.map((leg) => leg.id));
  const mirrored: Leg[] = [];
  for (const leg of legs) {
    if (pairs.has(`${leg.toRankId}->${leg.fromRankId}`)) continue;
    const mirrorId = uniqueId(`${leg.id}-mirror`, usedIds);
    pairs.add(`${leg.toRankId}->${leg.fromRankId}`);
    mirrored.push({
      ...leg,
      id: mirrorId,
      fromRankId: leg.toRankId,
      toRankId: leg.fromRankId,
      path: [...(leg.path ?? [])].reverse(),
      direction: leg.direction === 'out' ? 'return' : 'out',
    });
    stats.mirrored += 1;
  }
  legs = [...legs, ...mirrored];

  // 4. Ranks left with no legs.
  const served = new Set(legs.flatMap((leg) => [leg.fromRankId, leg.toRankId]));
  const before = ranks.length;
  ranks = ranks.filter((rank) => served.has(rank.id));
  stats.isolatedDropped = before - ranks.length;

  // Guard: legs must never reference a rank that was just removed.
  const finalRankIds = new Set(ranks.map((rank) => rank.id));
  legs = legs.filter((leg) => finalRankIds.has(leg.fromRankId) && finalRankIds.has(leg.toRankId));

  const rankOrder = new Map(ranks.map((rank, index) => [rank.id, index]));
  legs.sort((a, b) => {
    const byOrigin = (rankOrder.get(a.fromRankId) ?? 0) - (rankOrder.get(b.fromRankId) ?? 0);
    if (byOrigin !== 0) return byOrigin;
    return (rankOrder.get(a.toRankId) ?? 0) - (rankOrder.get(b.toRankId) ?? 0);
  });
  ranks.sort((a, b) => a.name.localeCompare(b.name));

  return { ranks, legs, stats };
}

function uniqueId(base: string, used: Set<string>): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let suffix = 2;
  while (used.has(`${base}${suffix}`)) suffix += 1;
  const id = `${base}${suffix}`;
  used.add(id);
  return id;
}

/** Weakly connected components over the final graph. */
function componentsOf(rankIds: string[], legs: Leg[]): string[][] {
  const adjacency = new Map<string, Set<string>>(rankIds.map((id) => [id, new Set<string>()]));
  for (const leg of legs) {
    adjacency.get(leg.fromRankId)?.add(leg.toRankId);
    adjacency.get(leg.toRankId)?.add(leg.fromRankId);
  }

  const seen = new Set<string>();
  const components: string[][] = [];
  for (const id of rankIds) {
    if (seen.has(id)) continue;
    const component: string[] = [];
    const stack = [id];
    seen.add(id);
    while (stack.length > 0) {
      const current = stack.pop();
      if (!current) continue;
      component.push(current);
      for (const neighbour of adjacency.get(current) ?? []) {
        if (seen.has(neighbour)) continue;
        seen.add(neighbour);
        stack.push(neighbour);
      }
    }
    components.push(component.sort());
  }
  return components.sort((a, b) => b.length - a.length);
}

// ---------------------------------------------------------------------------
// SQL
// ---------------------------------------------------------------------------

function sqlText(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function sqlNullableText(value: string | undefined): string {
  return value ? sqlText(value) : 'null';
}

function sqlPath(path: GeoPoint[] | undefined): string {
  const points = (path ?? []).map((point) => ({ lat: point.latitude, lng: point.longitude }));
  return `${sqlText(JSON.stringify(points))}::jsonb`;
}

interface SqlInput {
  bbox: BBox;
  ranks: Rank[];
  legs: Leg[];
  routeById: Map<string, TaxiRoute>;
  generatedAt: string;
}

function buildSql(input: SqlInput): string {
  const { bbox, ranks, legs, routeById, generatedAt } = input;

  const rankValues = ranks.map((rank) => {
    const { locality, city } = splitArea(rank.area);
    return `  (${sqlText(rank.id)}, ${sqlText(rank.name)}, ${sqlNullableText(locality)}, ${sqlNullableText(city)}, ${rank.location.latitude}, ${rank.location.longitude})`;
  });

  const routeValues = legs.map((leg) => {
    const blocked = (leg.routeId ? routeById.get(leg.routeId)?.isBlocked : false) ?? false;
    return `  (${sqlText(leg.id)}, ${sqlText(leg.fromRankId)}, ${sqlText(leg.toRankId)}, ${leg.fareZar}, ${leg.estimatedMinutes}, ${blocked}, ${sqlPath(leg.path)}, 'csir', now())`;
  });

  const lines = [
    '-- Local corridor slice, generated from data/seed (CSIR taxi route survey).',
    '-- Generated by services/api/src/scripts/slice-local-seed.ts - do not edit by hand.',
    `-- Generated at: ${generatedAt}`,
    `-- Box: lat ${bbox.minLat}..${bbox.maxLat}, lng ${bbox.minLng}..${bbox.maxLng}`,
    `-- Rows: ${ranks.length} ranks, ${legs.length} routes (source = 'csir')`,
    '--',
    '-- Rerunnable: ranks and routes upsert on id, and a re-run never overwrites a',
    "-- row already tagged source = 'personal' (marshal-verified fares win).",
    '--',
    '-- The column adds are idempotent. They exist because the deployed flat routes',
    '-- table predates fare provenance; `source` stays nullable so marshal-created',
    '-- rows are not mislabelled as survey data.',
    '',
    'begin;',
    '',
    'alter table public.routes add column if not exists source text;',
    'alter table public.routes add column if not exists updated_at timestamptz not null default now();',
    '',
    '-- Optional: this file upserts, so any other corridor already in the database',
    '-- stays put. Uncomment to make the database exactly this slice.',
    '-- delete from public.demand_signals;',
    '-- delete from public.routes;',
    '-- delete from public.ranks;',
    '',
    'insert into public.ranks (id, name, area, city, lat, lng) values',
    rankValues.join(',\n'),
    'on conflict (id) do update set',
    '  name = excluded.name,',
    '  area = excluded.area,',
    '  city = excluded.city,',
    '  lat = excluded.lat,',
    '  lng = excluded.lng;',
    '',
    'insert into public.routes (id, from_rank_id, to_rank_id, fare, time_mins, is_blocked, path, source, updated_at) values',
    routeValues.join(',\n'),
    'on conflict (id) do update set',
    '  from_rank_id = excluded.from_rank_id,',
    '  to_rank_id = excluded.to_rank_id,',
    '  fare = excluded.fare,',
    '  time_mins = excluded.time_mins,',
    '  is_blocked = excluded.is_blocked,',
    '  path = excluded.path,',
    "  source = excluded.source,",
    '  updated_at = now()',
    "where public.routes.source is distinct from 'personal';",
    '',
    'commit;',
    '',
  ];
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

function nearestRanks(allRanks: Rank[], bbox: BBox, limit = 5): string[] {
  const centre = {
    lat: (bbox.minLat + bbox.maxLat) / 2,
    lng: (bbox.minLng + bbox.maxLng) / 2,
  };
  return [...allRanks]
    .map((rank) => ({
      rank,
      km: kilometresBetween(
        { lat: rank.location.latitude, lng: rank.location.longitude },
        centre,
      ),
    }))
    .sort((a, b) => a.km - b.km)
    .slice(0, limit)
    .map((entry) => `${entry.rank.name} (${entry.km.toFixed(1)} km away, ${entry.rank.area ?? 'no area'})`);
}

function printReport(input: {
  bbox: BBox;
  result: SliceResult;
  components: string[][];
  nameById: Map<string, string>;
}): void {
  const { bbox, result, components, nameById } = input;
  const { ranks, legs, stats } = result;

  console.log(`Slice box: lat ${bbox.minLat}..${bbox.maxLat}, lng ${bbox.minLng}..${bbox.maxLng}`);
  console.log(`Seed corpus: ${stats.seedRanks} ranks / ${stats.seedLegs} legs`);
  console.log(`  ranks inside the box ............ ${stats.ranksInBox}`);
  console.log(`  legs with both endpoints inside . ${stats.legsBothEndpoints}`);
  console.log(`  legs whose path enters the box .. ${stats.legsPassingThrough}`);
  if (stats.outsideBoxRanks > 0) {
    console.log(`  outside-box endpoints pulled in . ${stats.outsideBoxRanks} (--include-pass-through)`);
  }
  console.log(
    `Kept: ${ranks.length} ranks, ${legs.length} routes ` +
      `(mirrored ${stats.mirrored}, self-loops ${stats.selfLoopsDropped}, ` +
      `duplicates ${stats.duplicatesDropped}, isolated ${stats.isolatedDropped})`,
  );

  console.log('Ranks:');
  if (ranks.length === 0) {
    console.log('  (none)');
  } else {
    for (const rank of ranks) {
      console.log(`  - ${rank.name} (${rank.id}) — ${rank.area ?? 'no area'}`);
    }
  }

  console.log(`Disconnected components: ${components.length}`);
  for (const [index, component] of components.entries()) {
    const names = component.map((id) => nameById.get(id) ?? id);
    console.log(`  ${index + 1}. ${component.length} rank(s): ${names.join(', ')}`);
  }
  if (components.length > 1) {
    console.log('  Warning: the slice is not a single connected corridor.');
  }

  for (const duplicate of stats.duplicated) {
    console.log(`  Duplicate pair kept ${duplicate.keptId}, dropped ${duplicate.droppedIds.join(', ')}`);
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function readSeed<T>(file: string, key: string): Promise<T[]> {
  const raw = await readFile(path.join(seedDir, file), 'utf8');
  const body = JSON.parse(raw) as Record<string, T[] | undefined>;
  const rows = body[key];
  if (!rows) throw new Error(`${file} has no "${key}" array`);
  return rows;
}

async function main(): Promise<void> {
  let options: Options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error: unknown) {
    console.error(`${error instanceof Error ? error.message : error}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }

  const [allRanks, allLegs, routes] = await Promise.all([
    readSeed<Rank>('ranks.json', 'ranks'),
    readSeed<Leg>('legs.json', 'legs'),
    readSeed<TaxiRoute>('routes.json', 'routes'),
  ]);

  const result = sliceDataset(allRanks, allLegs, options);
  const components = componentsOf(
    result.ranks.map((rank) => rank.id),
    result.legs,
  );
  const nameById = new Map(result.ranks.map((rank) => [rank.id, rank.name]));
  const routeById = new Map(routes.map((route) => [route.id, route]));

  printReport({ bbox: options.bbox, result, components, nameById });

  if (result.ranks.length === 0 || result.legs.length === 0) {
    console.error('');
    console.error('Nothing to seed: the box selects no usable rank/route in data/seed.');
    const nearest = nearestRanks(allRanks, options.bbox);
    if (nearest.length > 0) {
      console.error(`Nearest ranks in the corpus (box centre):`);
      for (const line of nearest) console.error(`  - ${line}`);
    }
    if (!options.allowEmpty) {
      console.error('Refusing to write an empty seed. Retarget with --bbox=..., or pass --allow-empty.');
      process.exitCode = 1;
      return;
    }
  }

  const generatedAt = new Date().toISOString();
  const summary = {
    generatedAt,
    source: 'data/seed (CSIR taxi route survey)',
    bbox: options.bbox,
    includePassThrough: options.includePassThrough,
    counts: {
      seedRanks: result.stats.seedRanks,
      seedLegs: result.stats.seedLegs,
      ranksInBox: result.stats.ranksInBox,
      legsBothEndpoints: result.stats.legsBothEndpoints,
      legsPassingThrough: result.stats.legsPassingThrough,
      outsideBoxRanks: result.stats.outsideBoxRanks,
      keptRanks: result.ranks.length,
      keptRoutes: result.legs.length,
      mirrored: result.stats.mirrored,
      selfLoopsDropped: result.stats.selfLoopsDropped,
      duplicatesDropped: result.stats.duplicatesDropped,
      duplicated: result.stats.duplicated,
      isolatedDropped: result.stats.isolatedDropped,
      unknownRankLegsDropped: result.stats.unknownRankLegsDropped,
      components: components.length,
    },
    ranks: result.ranks.map((rank) => {
      const { locality, city } = splitArea(rank.area);
      return {
        id: rank.id,
        name: rank.name,
        area: locality ?? null,
        city: city ?? null,
        lat: rank.location.latitude,
        lng: rank.location.longitude,
      };
    }),
    routes: result.legs.map((leg) => ({
      id: leg.id,
      fromRankId: leg.fromRankId,
      toRankId: leg.toRankId,
      fareZar: leg.fareZar,
      estimatedMinutes: leg.estimatedMinutes,
      pathPoints: leg.path?.length ?? 0,
      source: 'csir',
    })),
    components: components.map((component) => ({
      size: component.length,
      ranks: component.map((id) => nameById.get(id) ?? id),
    })),
  };

  if (options.dryRun) {
    console.log('');
    console.log('Dry run: nothing was written.');
    return;
  }

  const sql = buildSql({
    bbox: options.bbox,
    ranks: result.ranks,
    legs: result.legs,
    routeById,
    generatedAt,
  });
  await writeFile(options.outPath, sql, 'utf8');
  await writeFile(options.summaryPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  console.log('');
  console.log(`Wrote ${path.relative(repoRoot, options.outPath)}`);
  console.log(`Wrote ${path.relative(repoRoot, options.summaryPath)}`);
}

main().catch((error: unknown) => {
  console.error(`Slice failed: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
});
