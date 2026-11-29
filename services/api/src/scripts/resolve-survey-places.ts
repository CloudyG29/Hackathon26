/**
 * Phase 2 - place resolution and corridor direction assignment.
 *
 * Reads every observation from the phase 1 staging database
 * (data/survey/staging/survey-staging.sqlite), resolves the two survey labels
 * of each observation to rank ids, assigns a corridor direction by pairing
 * routeleg-1 with routeleg-2 tracks, and writes the result as a *derived*
 * layer into a second offline database
 * (data/survey/staging/survey-staging-phase2.sqlite) together with a report.
 *
 * What this script does NOT do: it never writes to the phase 1 database, the
 * immutable archive (data/survey/raw/**), data/seed/, or Supabase. Phase 1 is
 * opened read-only and its sha256 is asserted unchanged at the end (gate G1);
 * the archive digest is re-verified (gate G14).
 *
 * Rule chain (unchanged from the seed importer, phase 2 adds the evidence):
 *   1. exact name match against a surveyed facility
 *   2. nearest surveyed facility within 200 m
 *   3. previously derived rank within 300 m
 *   4. name match against a derived rank within 2 km
 *   5. derive a new rank at the survey endpoint
 *
 * Every step records a confidence, the distance it was evaluated at, the
 * runner-up candidate and a flag list, so a later phase can override any
 * resolution without re-running this script.
 *
 * Usage:
 *   npm run resolve:survey               # reuse the cached facility snapshot
 *   npm run resolve:survey -- --refresh  # re-fetch the facility corpus first
 *   npm run resolve:survey -- --force    # rebuild the phase 2 database
 */

import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

const PHASE1_DB = path.join(repoRoot, 'data/survey/staging/survey-staging.sqlite');
const PHASE2_DB = path.join(repoRoot, 'data/survey/staging/survey-staging-phase2.sqlite');
const REPORT_PATH = path.join(repoRoot, 'data/survey/staging/phase2-report.json');
const SQLITE_DDL = path.join(repoRoot, 'data/survey/staging/schema.phase2.sqlite.sql');
const POSTGRES_DDL = path.join(repoRoot, 'supabase/staging/0002_survey_places_and_edges.sql');

const FACILITY_URL =
  'https://pta-gis-2-web1.csir.co.za/server2/rest/services/Hosted/TaxiFacilities/FeatureServer/0/query';
const SNAPSHOT_PATH = path.join(repoRoot, 'data/survey/staging/facility-snapshot-wgs84-4326.geojson');
const SNAPSHOT_META_PATH = path.join(repoRoot, 'data/survey/staging/facility-snapshot.meta.json');
const PLACE_SOURCE_ID = 'csir-taxi-facilities-2021';

/** Facility points match a survey endpoint within this radius. */
const FACILITY_MATCH_RADIUS_M = 200;
/** Endpoints this close to a previously derived rank are the same place. */
const DERIVED_CLUSTER_RADIUS_M = 300;
/** A name match on a derived rank is only trusted within this distance. */
const DERIVED_NAME_MATCH_RADIUS_M = 2000;
/** Long-distance tracks whose near end is this close to the facility centroid
 *  are handled with the near/far anchor rule (tracks stop at the study edge). */
const NEAR_FAR_CENTROID_M = 50000;

/** Label affinity scores (lower = better agreement between name and point). */
const AFFINITY_SPATIAL_ONLY = 3000;
const AFFINITY_UNKNOWN = 4000;
const AFFINITY_NAME_ELSEWHERE = 5000;

/** Endpoint-to-rank gaps above this are reported as geometry risk. */
const PATH_ANCHOR_WARN_M = 250;
/** File name of the checksum list inside the phase 0 archive. */
const ARCHIVE_CHECKSUM_FILE = 'CHECKSUMS.sha256';

/** Known typos in the survey data (mirrors the phase 1 importer). */
const NAME_FIXES: ReadonlyArray<readonly [RegExp, string]> = [
  [/atteridgevielle/gi, 'atteridgeville'],
  [/\btreet\b/gi, 'street'],
  [/krugerdorp/gi, 'krugersdorp'],
  [/mussina/gi, 'musina'],
  [/bzaar/gi, 'bazaar'],
];

const args = process.argv.slice(2);
const flags = {
  refresh: args.includes('--refresh'),
  force: args.includes('--force'),
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

interface GeoPoint {
  latitude: number;
  longitude: number;
}

interface RankPoint {
  rankId: string;
  point: GeoPoint;
}

/** Trimmed string, or undefined for null/" "/"null"/empty values. */
function str(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const s = value.trim().replace(/\s+/g, ' ');
  return s === '' || s.toLowerCase() === 'null' ? undefined : s;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function roundTo(value: number, decimals: number): number {
  return Number(value.toFixed(decimals));
}

function titleCaseWords(s: string): string {
  return s.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

/** Display name: typo fixes, plus title-casing of ALL-CAPS survey names. */
function fixDisplayName(raw: unknown): string {
  let s = str(raw) ?? '';
  for (const [pattern, replacement] of NAME_FIXES) s = s.replace(pattern, replacement);
  const letters = s.replace(/[^A-Za-z]/g, '');
  if (letters.length > 0 && letters === letters.toUpperCase()) s = titleCaseWords(s);
  return s;
}

/** Matching key: lowercase, typo-fixed, generic words and punctuation removed. */
function normalizeName(raw: unknown): string | undefined {
  let s = (str(raw) ?? '').toLowerCase();
  if (s === '') return undefined;
  for (const [pattern, replacement] of NAME_FIXES) s = s.replace(pattern, replacement);
  s = s.replace(/\b(taxi|rank|station|terminal|st)\b/g, ' ');
  const key = s.replace(/[^a-z0-9]/g, '');
  return key === '' ? undefined : key;
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'x';
}

function haversineMeters(a: GeoPoint, b: GeoPoint): number {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLng = toRad(b.longitude - a.longitude);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function sha256(buffer: Buffer | string): string {
  return createHash('sha256').update(buffer).digest('hex');
}

async function sha256File(file: string): Promise<string> {
  return sha256(await readFile(file));
}

function isoDay(value: unknown): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return new Date(value).toISOString().slice(0, 10);
}

function isoDayOfText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(value);
  return match?.[1];
}

// ---------------------------------------------------------------------------
// Place corpus (the only external input of this phase)
// ---------------------------------------------------------------------------

interface PlaceSnapshotMeta {
  id: string;
  title: string;
  publisher: string;
  layerUrl: string;
  retrievedAt: string;
  retrievedBy: string;
  snapshotPath: string;
  snapshotSha256: string;
  snapshotBytes: number;
  featureCount: number;
  geometryType: string;
  nativeSrid: number;
  surveyDateMin?: string;
  surveyDateMax?: string;
  licence: string;
  caveats: string[];
}

interface GeoJsonFeature {
  id?: unknown;
  geometry: { type: string; coordinates: unknown } | null;
  properties: Record<string, unknown>;
}

interface Facility {
  id: string;
  sourceFid: number;
  name: string;
  normalizedName: string;
  kind?: string;
  town?: string;
  suburb?: string;
  region?: string;
  municipalityType?: string;
  location: GeoPoint;
  locationSource: 'cordinates' | 'geometry';
  assocCount?: number;
  surveySubmittedOn?: string;
  raw: unknown;
}

/**
 * Cordinates is the survey-entered "lat, lon" text field; the layer geometry is
 * the same point as the service returns it. The text field wins when it parses
 * inside the study extent, and the choice is recorded per row.
 */
function facilityLocation(
  properties: Record<string, unknown>,
  geometry: GeoJsonFeature['geometry'],
): { point: GeoPoint; source: 'cordinates' | 'geometry' } | undefined {
  const text = str(properties.cordinates) ?? `${str(properties.fxcoordy) ?? ''}, ${str(properties.fxcoordx) ?? ''}`;
  const match = /(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/.exec(text);
  if (match) {
    const latitude = Number(match[1]);
    const longitude = Number(match[2]);
    if (latitude < -20 && latitude > -35 && longitude > 14 && longitude < 36) {
      return { point: { latitude, longitude }, source: 'cordinates' };
    }
  }
  if (geometry?.type === 'Point' && Array.isArray(geometry.coordinates)) {
    const lon = Number(geometry.coordinates[0]);
    const lat = Number(geometry.coordinates[1]);
    if (Number.isFinite(lon) && Number.isFinite(lat)) {
      return { point: { latitude: lat, longitude: lon }, source: 'geometry' };
    }
  }
  return undefined;
}

/**
 * The facility corpus is fetched once and then reused offline. A cached copy is
 * only trusted when its sha256 still matches the recorded meta, so an edited
 * snapshot cannot silently change every later resolution.
 */
async function ensureFacilitySnapshot(refresh: boolean): Promise<{
  meta: PlaceSnapshotMeta;
  features: GeoJsonFeature[];
}> {
  const exists = await stat(SNAPSHOT_META_PATH).then(
    (info) => info.isFile(),
    () => false,
  );

  if (exists && !refresh) {
    const meta = JSON.parse(await readFile(SNAPSHOT_META_PATH, 'utf8')) as PlaceSnapshotMeta;
    const body = await readFile(SNAPSHOT_PATH);
    const actual = sha256(body);
    if (actual !== meta.snapshotSha256) {
      throw new Error(
        `Facility snapshot checksum mismatch.\n  expected ${meta.snapshotSha256}\n  actual   ${actual}\n` +
          'Re-run with --refresh to fetch a fresh copy, or restore the file.',
      );
    }
    const parsed = JSON.parse(body.toString('utf8')) as { features: GeoJsonFeature[] };
    console.log(`Place corpus: ${parsed.features.length} facilities (cached, sha256 ${actual.slice(0, 12)})`);
    return { meta, features: parsed.features };
  }

  if (!exists && !refresh) {
    throw new Error(
      'No cached facility snapshot and --refresh was not given. Phase 2 needs a place\n' +
        'corpus; run `npm run resolve:survey -- --refresh` once to fetch it.',
    );
  }

  const url = `${FACILITY_URL}?where=1%3D1&outFields=*&returnGeometry=true&outSR=4326&f=geojson`;
  console.log(`Place corpus: fetching ${url}`);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Facility fetch failed: HTTP ${response.status}`);
  const body = await response.text();
  const parsed = JSON.parse(body) as { features: GeoJsonFeature[]; geometryType?: string };
  if (parsed.features.length === 0) throw new Error('Facility fetch returned no features');

  const submitted = parsed.features
    .map((feature) => num(feature.properties.fxdatesubm))
    .filter((value): value is number => value !== undefined)
    .sort((a, b) => a - b);

  const meta: PlaceSnapshotMeta = {
    id: PLACE_SOURCE_ID,
    title: 'Taxi Facilities (surveyed taxi ranks, City of Tshwane)',
    publisher: 'Council for Scientific and Industrial Research (CSIR)',
    layerUrl: FACILITY_URL,
    retrievedAt: new Date().toISOString(),
    retrievedBy: 'services/api/src/scripts/resolve-survey-places.ts',
    snapshotPath: path.relative(repoRoot, SNAPSHOT_PATH).split(path.sep).join('/'),
    snapshotSha256: sha256(body),
    snapshotBytes: Buffer.byteLength(body, 'utf8'),
    featureCount: parsed.features.length,
    geometryType: 'Point',
    nativeSrid: 4326,
    surveyDateMin: submitted.length > 0 ? isoDay(submitted[0]) : undefined,
    surveyDateMax: submitted.length > 0 ? isoDay(submitted[submitted.length - 1]) : undefined,
    licence: 'none published',
    caveats: [
      'CORDINATES is a survey-entered "lat, lon" text field; the layer geometry is used when it does not parse.',
      'FXDATESUBM is the questionnaire submission date, not a field-check date.',
      'The layer is not part of the phase 0 archive (phase 0 archived the route layer only); this snapshot is the evidence and its sha256 is recorded per run.',
    ],
  };

  await writeFile(SNAPSHOT_PATH, body, 'utf8');
  await writeFile(SNAPSHOT_META_PATH, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  console.log(`Place corpus: ${parsed.features.length} facilities cached (sha256 ${meta.snapshotSha256.slice(0, 12)})`);
  return { meta, features: parsed.features };
}

function toFacilities(features: GeoJsonFeature[]): { facilities: Facility[]; skipped: string[] } {
  const facilities: Facility[] = [];
  const skipped: string[] = [];
  for (const feature of features) {
    const properties = feature.properties;
    const name = str(properties.fxfaciname);
    const fid = num(properties.fid);
    if (!name || fid === undefined) {
      skipped.push(`fid ${String(properties.fid)}: no name`);
      continue;
    }
    const normalizedName = normalizeName(name);
    if (!normalizedName) {
      skipped.push(`fid ${fid}: name "${name}" normalises to nothing`);
      continue;
    }
    const location = facilityLocation(properties, feature.geometry);
    if (!location) {
      skipped.push(`fid ${fid}: no usable location`);
      continue;
    }
    facilities.push({
      id: `fac-${fid}`,
      sourceFid: fid,
      name,
      normalizedName,
      kind: str(properties.typefacili)?.toLowerCase(),
      town: str(properties.town),
      suburb: str(properties.surburb),
      region: str(properties.region),
      municipalityType: str(properties.fxtypemuni),
      location: location.point,
      locationSource: location.source,
      assocCount: num(properties.numassoc),
      surveySubmittedOn: isoDay(num(properties.fxdatesubm)),
      raw: feature,
    });
  }
  return { facilities, skipped };
}

// ---------------------------------------------------------------------------
// Phase 1 input
// ---------------------------------------------------------------------------

interface SurveyRun {
  id: string;
  sourceFid: number;
  routeId: string;
  assocId?: number;
  routeleg: 1 | 2;
  period?: number;
  category?: string;
  fare?: number;
  surveyDate?: string;
  routeLengthKm?: number;
  originName?: string;
  destName?: string;
  originType?: string;
  destType?: string;
  originBoarding?: string;
  destBoarding?: string;
  originSubPlace?: string;
  destSubPlace?: string;
  originMuni?: string;
  destMuni?: string;
  path: GeoPoint[];
  pathPartCount: number;
  qualityFlags: string[];
}

function pathFromGeoJson(text: string): { path: GeoPoint[]; partCount: number } {
  const geometry = JSON.parse(text) as { type?: string; coordinates?: unknown };
  const asPoints = (ring: unknown): GeoPoint[] =>
    (Array.isArray(ring) ? ring : [])
      .map((pair) => {
        if (!Array.isArray(pair)) return undefined;
        const lon = Number(pair[0]);
        const lat = Number(pair[1]);
        return Number.isFinite(lon) && Number.isFinite(lat) ? { latitude: lat, longitude: lon } : undefined;
      })
      .filter((point): point is GeoPoint => point !== undefined);

  if (geometry.type === 'LineString') {
    return { path: asPoints(geometry.coordinates), partCount: 1 };
  }
  if (geometry.type === 'MultiLineString' && Array.isArray(geometry.coordinates)) {
    const parts = geometry.coordinates.map(asPoints);
    let longest: GeoPoint[] = [];
    for (const part of parts) if (part.length > longest.length) longest = part;
    return { path: longest, partCount: parts.length };
  }
  return { path: [], partCount: 0 };
}

function loadRuns(db: DatabaseSync): SurveyRun[] {
  const rows = db
    .prepare(
      `select id, source_fid, route_id, assoc_id, routeleg, period, category, fare, surveydate,
              routelengt, originname, destname, origintype, desttype, originpnt, destpnt,
              spo_mp_nm, spd_mp_nm, originmuni, destmuni, geom_geojson, derived_geom_path_count,
              quality_flags
         from survey_run
        order by source_fid`,
    )
    .all() as Array<Record<string, unknown>>;

  return rows.map((row) => {
    const geometry = pathFromGeoJson(String(row.geom_geojson));
    const routeleg = Number(row.routeleg) === 2 ? 2 : 1;
    let qualityFlags: string[] = [];
    try {
      const parsed = JSON.parse(String(row.quality_flags ?? '[]')) as unknown;
      if (Array.isArray(parsed)) qualityFlags = parsed.filter((flag): flag is string => typeof flag === 'string');
    } catch {
      qualityFlags = [];
    }
    return {
      id: String(row.id),
      sourceFid: Number(row.source_fid),
      routeId: String(row.route_id),
      assocId: num(row.assoc_id),
      routeleg,
      period: num(row.period),
      category: str(row.category),
      fare: num(row.fare),
      surveyDate: isoDayOfText(row.surveydate),
      routeLengthKm: num(row.routelengt),
      originName: str(row.originname),
      destName: str(row.destname),
      originType: str(row.origintype),
      destType: str(row.desttype),
      originBoarding: str(row.originpnt),
      destBoarding: str(row.destpnt),
      originSubPlace: str(row.spo_mp_nm),
      destSubPlace: str(row.spd_mp_nm),
      originMuni: str(row.originmuni),
      destMuni: str(row.destmuni),
      path: geometry.path,
      pathPartCount: geometry.partCount,
      qualityFlags,
    };
  });
}

interface ArchiveSource {
  id: string;
  archiveDir: string;
  archiveSha256: string;
  retrievedAt: string;
}

function loadArchiveSource(db: DatabaseSync): ArchiveSource {
  const row = db.prepare('select id, archive_dir, archive_sha256, retrieved_at from survey_source limit 1').get() as
    | Record<string, unknown>
    | undefined;
  if (!row) throw new Error('survey_source is empty - run phase 1 first');
  return {
    id: String(row.id),
    archiveDir: String(row.archive_dir),
    archiveSha256: String(row.archive_sha256),
    retrievedAt: String(row.retrieved_at),
  };
}

// ---------------------------------------------------------------------------
// Rank registry and resolution
// ---------------------------------------------------------------------------

type Registry = 'facility' | 'derived';

interface Rank {
  id: string;
  name: string;
  normalizedName?: string;
  area?: string;
  location: GeoPoint;
  registry: Registry;
  locationSource: 'facility_survey' | 'survey_endpoint';
  kind?: string;
  facilityId?: string;
  createdByRule?: string;
  createdFromRunId?: string;
  landmarkNotes?: string;
  raw?: unknown;
}

type Rule =
  | 'facility_name_exact'
  | 'facility_nearest_200m'
  | 'derived_cluster_300m'
  | 'derived_name_2km'
  | 'derived_new'
  | 'town_node_name'
  | 'town_node_derived'
  | 'unresolved';

interface Resolution {
  rankId: string;
  rule: Rule;
  confidence: number;
  distanceM?: number;
  candidateCount: number;
  flags: string[];
  alternateRankId?: string;
  alternateRule?: Rule;
  alternateDistanceM?: number;
}

interface EndpointLabels {
  name?: string;
  type?: string;
  place?: string;
  municipality?: string;
  boardingPoint?: string;
}

class PlaceRegistry {
  readonly ranks = new Map<string, Rank>();
  private readonly rankByName = new Map<string, string>();
  private readonly facilityByName = new Map<string, Rank[]>();
  private readonly facilityPoints: RankPoint[] = [];
  private readonly derivedPoints: RankPoint[] = [];
  readonly createdRankIds: string[] = [];
  private unnamedCounter = 0;

  constructor(facilities: Facility[], facilityCentroidUsedBy: string) {
    for (const facility of facilities) {
      const rank: Rank = {
        id: `rank-f${facility.sourceFid}`,
        name: fixDisplayName(facility.name),
        normalizedName: facility.normalizedName,
        area: [fixDisplayName(facility.suburb), fixDisplayName(facility.town)]
          .filter((value, index, all) => Boolean(value) && all.findIndex((x) => x?.toLowerCase() === value?.toLowerCase()) === index)
          .join(', ') || undefined,
        location: facility.location,
        registry: 'facility',
        locationSource: 'facility_survey',
        kind: facility.kind === 'formal' ? 'formal' : facility.kind === 'informal' ? 'informal' : 'unknown',
        facilityId: facility.id,
        landmarkNotes: `${facility.kind === 'formal' ? 'Formal rank' : 'Informal loading point'}` +
          `${facility.suburb || facility.town ? ` in ${fixDisplayName(facility.suburb || facility.town)}` : ''}.`,
        raw: { facilityName: facility.name, locationSource: facility.locationSource, centroidAnchor: facilityCentroidUsedBy },
      };
      this.ranks.set(rank.id, rank);
      const bucket = this.facilityByName.get(facility.normalizedName);
      if (bucket) bucket.push(rank);
      else this.facilityByName.set(facility.normalizedName, [rank]);
      if (!this.rankByName.has(facility.normalizedName)) {
        this.rankByName.set(facility.normalizedName, rank.id);
      }
      this.facilityPoints.push({ rankId: rank.id, point: rank.location });
    }
  }

  get facilityCount(): number {
    return this.facilityPoints.length;
  }

  facilityCentroid(): GeoPoint | undefined {
    if (this.facilityPoints.length === 0) return undefined;
    const sum = this.facilityPoints.reduce(
      (acc, entry) => ({ latitude: acc.latitude + entry.point.latitude, longitude: acc.longitude + entry.point.longitude }),
      { latitude: 0, longitude: 0 },
    );
    return {
      latitude: sum.latitude / this.facilityPoints.length,
      longitude: sum.longitude / this.facilityPoints.length,
    };
  }

  byName(normalized: string | undefined): Rank | undefined {
    const id = normalized ? this.rankByName.get(normalized) : undefined;
    return id ? this.ranks.get(id) : undefined;
  }

  facilityByNameMatches(normalized: string | undefined): Rank[] {
    return normalized ? this.facilityByName.get(normalized) ?? [] : [];
  }

  private nearestWithin(points: RankPoint[], point: GeoPoint, radius: number): { entry: RankPoint; distance: number } | undefined {
    let best: { entry: RankPoint; distance: number } | undefined;
    for (const entry of points) {
      const distance = haversineMeters(entry.point, point);
      if (distance <= radius && (!best || distance < best.distance)) best = { entry, distance };
    }
    return best;
  }

  /**
   * How well a survey label agrees with a physical point (lower is better).
   * Only the surveyed facilities are consulted: derived ranks grow in iteration
   * order, so using them here would make the result depend on row order.
   */
  labelAffinity(name: string | undefined, point: GeoPoint): number {
    const matches = this.facilityByNameMatches(normalizeName(name));
    if (matches.length > 0) {
      const distances = matches.map((rank) => haversineMeters(rank.location, point));
      const nearest = Math.min(...distances);
      return nearest <= DERIVED_NAME_MATCH_RADIUS_M ? nearest : AFFINITY_NAME_ELSEWHERE;
    }
    return this.nearestWithin(this.facilityPoints, point, FACILITY_MATCH_RADIUS_M)
      ? AFFINITY_SPATIAL_ONLY
      : AFFINITY_UNKNOWN;
  }

  /**
   * The rule chain. `farFromCity` marks the far end of a long-distance route:
   * surveyed tracks stop at the study boundary, so that end is a town node
   * identified by name only and never clustered spatially (two tracks to
   * different towns can end at the same boundary point).
   */
  resolve(options: {
    label: string | undefined;
    point: GeoPoint;
    info: EndpointLabels;
    mode: 'mini_bus_taxi' | 'long_distance_taxi';
    runId: string;
    farFromCity: boolean;
  }): Resolution {
    const normalized = normalizeName(options.label);
    const named = this.byName(normalized);

    if (options.farFromCity) {
      if (named) {
        return {
          rankId: named.id,
          rule: 'town_node_name',
          confidence: 0.6,
          distanceM: roundTo(haversineMeters(named.location, options.point), 1),
          candidateCount: 1,
          flags: ['town_node_resolved_by_name'],
        };
      }
      const rank = this.deriveRank(options, true);
      return {
        rankId: rank.id,
        rule: 'town_node_derived',
        confidence: options.label ? 0.45 : 0.3,
        distanceM: 0,
        candidateCount: 0,
        flags: [
          'town_node_derived_from_boundary_point',
          ...(options.label ? [] : ['unnamed_endpoint']),
        ],
      };
    }

    // 1. Exact name match against a surveyed facility.
    const matches = this.facilityByNameMatches(normalized);
    if (matches.length > 0) {
      let chosen = matches[0]!;
      let chosenDistance = haversineMeters(chosen.location, options.point);
      for (const candidate of matches.slice(1)) {
        const distance = haversineMeters(candidate.location, options.point);
        if (distance < chosenDistance) {
          chosen = candidate;
          chosenDistance = distance;
        }
      }
      const flags: string[] = [];
      if (matches.length > 1) flags.push('ambiguous_name');
      if (chosenDistance > 1000) flags.push('name_location_conflict');
      else if (chosenDistance > FACILITY_MATCH_RADIUS_M) flags.push('name_match_not_at_endpoint');

      const spatial = this.nearestWithin(
        this.facilityPoints.filter((entry) => !matches.some((match) => match.id === entry.rankId)),
        options.point,
        FACILITY_MATCH_RADIUS_M,
      );

      // A name that sits kilometres from the endpoint while a different rank is
      // within 200 m is exactly the failure this phase must expose, not hide.
      const confidence =
        chosenDistance <= FACILITY_MATCH_RADIUS_M ? 0.98 : chosenDistance <= 1000 ? 0.85 : chosenDistance <= 5000 ? 0.65 : 0.45;

      return {
        rankId: chosen.id,
        rule: 'facility_name_exact',
        confidence,
        distanceM: roundTo(chosenDistance, 1),
        candidateCount: matches.length,
        flags,
        ...(spatial
          ? {
              alternateRankId: spatial.entry.rankId,
              alternateRule: 'facility_nearest_200m' as Rule,
              alternateDistanceM: roundTo(spatial.distance, 1),
            }
          : {}),
      };
    }

    // 2. Nearest surveyed facility within the matching radius.
    const facilityHit = this.nearestWithin(this.facilityPoints, options.point, FACILITY_MATCH_RADIUS_M);
    if (facilityHit) {
      // The alternative is what rule 4 would have chosen: a rank carrying this
      // exact name, however far away. Recording it is what lets a reviewer see
      // "the geometry said X, the label said Y" without re-running the chain.
      const nameOnly = named && named.id !== facilityHit.entry.rankId ? named : undefined;
      // No rank carries this label, so geometry is the only evidence and a 200 m
      // snap is the best available answer. When some rank DOES carry the name
      // elsewhere, label and geometry disagree - the Bloed Mall failure class -
      // and the result must not look confident.
      return {
        rankId: facilityHit.entry.rankId,
        rule: 'facility_nearest_200m',
        confidence: nameOnly ? 0.72 : 0.85,
        distanceM: roundTo(facilityHit.distance, 1),
        candidateCount: 1,
        flags: ['snapped_without_name_match', ...(nameOnly ? ['label_names_place_elsewhere'] : [])],
        ...(nameOnly
          ? {
              alternateRankId: nameOnly.id,
              alternateRule: 'derived_name_2km' as Rule,
              alternateDistanceM: roundTo(haversineMeters(nameOnly.location, options.point), 1),
            }
          : {}),
      };
    }

    // 3. A previously derived rank within the cluster radius.
    const cluster = this.nearestWithin(this.derivedPoints, options.point, DERIVED_CLUSTER_RADIUS_M);
    if (cluster) {
      const target = this.ranks.get(cluster.entry.rankId);
      const nameDiffers = Boolean(normalized && target?.normalizedName && target.normalizedName !== normalized);
      return {
        rankId: cluster.entry.rankId,
        rule: 'derived_cluster_300m',
        confidence: 0.8,
        distanceM: roundTo(cluster.distance, 1),
        candidateCount: 1,
        flags: nameDiffers ? ['cluster_name_differs'] : [],
      };
    }

    // 4. Name match against a derived rank, close enough to be the same place.
    if (named) {
      const distance = haversineMeters(named.location, options.point);
      if (distance <= DERIVED_NAME_MATCH_RADIUS_M) {
        return {
          rankId: named.id,
          rule: 'derived_name_2km',
          confidence: 0.7,
          distanceM: roundTo(distance, 1),
          candidateCount: 1,
          flags: ['derived_name_only'],
        };
      }
      const rank = this.deriveRank(options, false);
      return {
        rankId: rank.id,
        rule: 'derived_new',
        confidence: 0.5,
        distanceM: 0,
        candidateCount: 0,
        flags: ['new_place_from_endpoint', 'same_name_rank_elsewhere'],
        alternateRankId: named.id,
        alternateRule: 'derived_name_2km',
        alternateDistanceM: roundTo(distance, 1),
      };
    }

    // 5. Derive a new rank at the survey endpoint.
    const rank = this.deriveRank(options, false);
    return {
      rankId: rank.id,
      rule: 'derived_new',
      confidence: options.label ? 0.5 : 0.4,
      distanceM: 0,
      candidateCount: 0,
      flags: ['new_place_from_endpoint', ...(options.label ? [] : ['unnamed_endpoint'])],
    };
  }

  private deriveRank(
    options: { label?: string; point: GeoPoint; info: EndpointLabels; mode: 'mini_bus_taxi' | 'long_distance_taxi'; runId: string; farFromCity: boolean },
    isTownNode: boolean,
  ): Rank {
    const displayName = options.label
      ? fixDisplayName(options.label)
      : `Unnamed boarding point ${++this.unnamedCounter}`;
    let id = `rank-${slug(displayName)}`;
    let suffix = 2;
    while (this.ranks.has(id)) id = `rank-${slug(displayName)}-${suffix++}`;

    const place = fixDisplayName(options.info.place);
    const municipality = fixDisplayName(options.info.municipality);
    const area = [place, municipality].filter(
      (value, index, all) => Boolean(value) && all.findIndex((x) => x?.toLowerCase() === value?.toLowerCase()) === index,
    );

    const rank: Rank = {
      id,
      name: displayName,
      normalizedName: normalizeName(options.label),
      area: area.join(', ') || 'City of Tshwane',
      location: options.point,
      registry: 'derived',
      locationSource: 'survey_endpoint',
      kind: options.info.type?.toLowerCase() === 'formal' ? 'formal' : options.info.type ? 'informal' : 'unknown',
      createdByRule: isTownNode ? 'town_node_derived' : 'derived_new',
      createdFromRunId: options.runId,
      landmarkNotes: isTownNode
        ? `${options.info.type ?? 'Town'} destination - the surveyed track ends inside the Tshwane study area, so this location is approximate.`
        : `${options.info.type ?? 'Loading point'} boarding point` +
          `${options.info.boardingPoint ? `: ${options.info.boardingPoint}` : ''}.`,
      raw: { derived: true, townNode: isTownNode, firstSeenRun: options.runId },
    };

    this.ranks.set(id, rank);
    this.createdRankIds.push(id);
    if (!isTownNode) this.derivedPoints.push({ rankId: id, point: options.point });
    if (rank.normalizedName && !this.rankByName.has(rank.normalizedName)) {
      this.rankByName.set(rank.normalizedName, id);
    }
    return rank;
  }
}

// ---------------------------------------------------------------------------
// Endpoint assignment: which survey label belongs to which end of the track
// ---------------------------------------------------------------------------

type EndpointSource = 'geom_start' | 'geom_end';
type Mode = 'mini_bus_taxi' | 'long_distance_taxi';

interface AssignedEndpoints {
  originPoint: GeoPoint;
  destPoint: GeoPoint;
  originSource: EndpointSource;
  destSource: EndpointSource;
  originIsFar: boolean;
  destIsFar: boolean;
  mode: Mode;
  nearFarRule: boolean;
}

/**
 * Survey tracks are often digitised against their labels, so the two labels are
 * matched to the two physical endpoints by affinity, not by path order (the
 * same decision the seed importer made; phase 2 records it instead of hiding
 * it).
 *
 * Long-distance tracks are special: they stop at the study boundary, so the end
 * nearer the facility centroid is the Tshwane boarding rank and the far end is
 * a town node identified by name only.
 */
function assignEndpoints(registry: PlaceRegistry, run: SurveyRun): AssignedEndpoints | undefined {
  if (run.path.length < 2) return undefined;
  const start = run.path[0]!;
  const end = run.path[run.path.length - 1]!;
  const mode: Mode = (run.category ?? '').toLowerCase().startsWith('long')
    ? 'long_distance_taxi'
    : 'mini_bus_taxi';

  const centroid = registry.facilityCentroid();
  const nearFarRule =
    mode === 'long_distance_taxi' &&
    centroid !== undefined &&
    Math.min(haversineMeters(centroid, start), haversineMeters(centroid, end)) <= NEAR_FAR_CENTROID_M;

  if (nearFarRule && centroid) {
    const startsNear = haversineMeters(centroid, start) <= haversineMeters(centroid, end);
    const nearPoint = startsNear ? start : end;
    const farPoint = startsNear ? end : start;
    const originIsNear =
      registry.labelAffinity(run.originName, nearPoint) <= registry.labelAffinity(run.destName, nearPoint);
    const originPoint = originIsNear ? nearPoint : farPoint;
    const destPoint = originIsNear ? farPoint : nearPoint;
    return {
      originPoint,
      destPoint,
      originSource: originPoint === start ? 'geom_start' : 'geom_end',
      destSource: destPoint === start ? 'geom_start' : 'geom_end',
      originIsFar: !originIsNear,
      destIsFar: originIsNear,
      mode,
      nearFarRule,
    };
  }

  const forward = registry.labelAffinity(run.originName, start) + registry.labelAffinity(run.destName, end);
  const reverse = registry.labelAffinity(run.originName, end) + registry.labelAffinity(run.destName, start);
  const reversed = reverse < forward;
  return {
    originPoint: reversed ? end : start,
    destPoint: reversed ? start : end,
    originSource: reversed ? 'geom_end' : 'geom_start',
    destSource: reversed ? 'geom_start' : 'geom_end',
    originIsFar: false,
    destIsFar: false,
    mode,
    nearFarRule,
  };
}

function endpointLabels(run: SurveyRun, role: 'origin' | 'destination'): EndpointLabels {
  return role === 'origin'
    ? {
        name: run.originName,
        type: run.originType,
        place: run.originSubPlace,
        municipality: run.originMuni,
        boardingPoint: run.originBoarding,
      }
    : {
        name: run.destName,
        type: run.destType,
        place: run.destSubPlace,
        municipality: run.destMuni,
        boardingPoint: run.destBoarding,
      };
}

interface RunResolution {
  run: SurveyRun;
  assigned: AssignedEndpoints;
  path: GeoPoint[];
  origin: Resolution;
  dest: Resolution;
  geometryAgrees: boolean;
}

function resolveRun(registry: PlaceRegistry, run: SurveyRun): RunResolution | undefined {
  const assigned = assignEndpoints(registry, run);
  if (!assigned) return undefined;

  const origin = registry.resolve({
    label: run.originName,
    point: assigned.originPoint,
    info: endpointLabels(run, 'origin'),
    mode: assigned.mode,
    runId: run.id,
    farFromCity: assigned.originIsFar,
  });
  const dest = registry.resolve({
    label: run.destName,
    point: assigned.destPoint,
    info: endpointLabels(run, 'destination'),
    mode: assigned.mode,
    runId: run.id,
    farFromCity: assigned.destIsFar,
  });

  const originRank = registry.ranks.get(origin.rankId);
  const destRank = registry.ranks.get(dest.rankId);
  const forward =
    originRank && destRank
      ? haversineMeters(originRank.location, assigned.originPoint) +
        haversineMeters(destRank.location, assigned.destPoint)
      : 0;
  const swapped =
    originRank && destRank
      ? haversineMeters(originRank.location, assigned.destPoint) +
        haversineMeters(destRank.location, assigned.originPoint)
      : 0;

  // The path always runs origin -> destination, so a track digitised the other
  // way round is reversed here (the original order stays in survey_run).
  const path = assigned.destSource === 'geom_start' ? [...run.path].reverse() : run.path;

  return { run, assigned, path, origin, dest, geometryAgrees: forward <= swapped };
}

// ---------------------------------------------------------------------------
// Direction assignment by pairing
// ---------------------------------------------------------------------------

type PairRule = 'mirrored_endpoints_same_period' | 'mirrored_endpoints' | 'reversed_labels' | 'unpaired';

interface Pairing {
  partnerRunId?: string;
  pairRule: PairRule;
  pairConfidence: number;
  candidateCount: number;
  flags: string[];
}

const UNPAIRED: Pairing = {
  pairRule: 'unpaired',
  pairConfidence: 0.4,
  candidateCount: 0,
  flags: ['unpaired_run', 'direction_from_routeleg_only'],
};

/**
 * Direction is inferred by pairing routeleg-1 with routeleg-2 tracks that share
 * a route_id and association. The original routeleg value is never rewritten:
 * the edge keeps it and adds an inferred direction column, so a wrong pairing
 * cannot corrupt the survey's own grouping.
 *
 * A partner is only accepted when its endpoints mirror the primary's (resolved
 * ids first, survey labels second). Sharing a survey period alone is not
 * evidence of mirroring, so it can break a tie but never create a pair.
 *
 * Pairing is a matching, not a per-run choice. Each option is scored once for
 * the unordered pair and accepted greedily by score, so both runs always agree
 * about who the partner is. Scoring runs independently produced edges whose
 * source_row_ids contradicted the partner's own array (fid-11 -> fid-12 while
 * fid-12 -> fid-9), which makes the array unusable as evidence of a pair.
 */
function pairRuns(resolutions: Map<string, RunResolution>): Map<string, Pairing> {
  const groups = new Map<string, RunResolution[]>();
  for (const resolution of resolutions.values()) {
    const key = `${resolution.run.routeId}|${resolution.run.assocId ?? 'none'}`;
    const bucket = groups.get(key);
    if (bucket) bucket.push(resolution);
    else groups.set(key, [resolution]);
  }

  interface PairOption {
    legOne: RunResolution;
    legTwo: RunResolution;
    mirrored: boolean;
    samePeriod: boolean;
    gap: number;
    score: number;
  }

  const pairings = new Map<string, Pairing>();
  const unpaired = (): Pairing => ({ ...UNPAIRED, flags: [...UNPAIRED.flags] });

  for (const group of groups.values()) {
    const legOne = group
      .filter((item) => item.run.routeleg === 1)
      .sort((a, b) => a.run.sourceFid - b.run.sourceFid);
    const legTwo = group
      .filter((item) => item.run.routeleg === 2)
      .sort((a, b) => a.run.sourceFid - b.run.sourceFid);

    const options: PairOption[] = [];
    for (const one of legOne) {
      for (const two of legTwo) {
        const mirrored = two.origin.rankId === one.dest.rankId && two.dest.rankId === one.origin.rankId;
        const labelMirrored =
          normalizeName(two.run.originName) === normalizeName(one.run.destName) &&
          normalizeName(two.run.destName) === normalizeName(one.run.originName);
        if (!mirrored && !labelMirrored) continue;
        const samePeriod = one.run.period !== undefined && one.run.period === two.run.period;
        options.push({
          legOne: one,
          legTwo: two,
          mirrored,
          samePeriod,
          gap:
            haversineMeters(one.path[0]!, two.path[0]!) +
            haversineMeters(one.path[one.path.length - 1]!, two.path[two.path.length - 1]!),
          score: (mirrored ? 100 : 0) + (labelMirrored ? 20 : 0) + (samePeriod ? 10 : 0),
        });
      }
    }

    options.sort(
      (a, b) =>
        b.score - a.score ||
        a.gap - b.gap ||
        a.legOne.run.sourceFid - b.legOne.run.sourceFid ||
        a.legTwo.run.sourceFid - b.legTwo.run.sourceFid,
    );

    // Two options sharing a run at the same top score mean the survey does not
    // say which track is the counterpart, so the pairing must not look certain.
    const topScore = new Map<string, number>();
    const topCount = new Map<string, number>();
    const optionCount = new Map<string, number>();
    for (const option of options) {
      for (const runId of [option.legOne.run.id, option.legTwo.run.id]) {
        optionCount.set(runId, (optionCount.get(runId) ?? 0) + 1);
        const current = topScore.get(runId);
        if (current === undefined || option.score > current) {
          topScore.set(runId, option.score);
          topCount.set(runId, 1);
        } else if (option.score === current) {
          topCount.set(runId, (topCount.get(runId) ?? 1) + 1);
        }
      }
    }

    const claimed = new Set<string>();
    for (const option of options) {
      if (claimed.has(option.legOne.run.id) || claimed.has(option.legTwo.run.id)) continue;
      claimed.add(option.legOne.run.id);
      claimed.add(option.legTwo.run.id);

      const ambiguous =
        (topCount.get(option.legOne.run.id) ?? 1) > 1 || (topCount.get(option.legTwo.run.id) ?? 1) > 1;
      const pairRule: PairRule = option.mirrored
        ? option.samePeriod
          ? 'mirrored_endpoints_same_period'
          : 'mirrored_endpoints'
        : 'reversed_labels';
      const baseConfidence =
        pairRule === 'mirrored_endpoints_same_period' ? 0.95 : pairRule === 'mirrored_endpoints' ? 0.85 : 0.7;

      const flags: string[] = [];
      if (ambiguous) flags.push('ambiguous_pairing');
      if (!option.mirrored) flags.push('non_mirrored_pair');
      if (!option.samePeriod) flags.push('pair_spans_survey_periods');
      if (ambiguous) flags.push('pair_confidence_reduced');

      const shared = {
        pairRule,
        pairConfidence: ambiguous ? Math.min(baseConfidence, 0.6) : baseConfidence,
        candidateCount: Math.max(optionCount.get(option.legOne.run.id) ?? 1, optionCount.get(option.legTwo.run.id) ?? 1),
        flags: [...flags],
      };
      pairings.set(option.legOne.run.id, { ...shared, partnerRunId: option.legTwo.run.id, flags: [...flags] });
      pairings.set(option.legTwo.run.id, { ...shared, partnerRunId: option.legOne.run.id, flags: [...flags] });
    }

    for (const item of group) if (!pairings.has(item.run.id)) pairings.set(item.run.id, unpaired());
  }

  return pairings;
}

// ---------------------------------------------------------------------------
// Edges
// ---------------------------------------------------------------------------

/** Endpoints resolved below this confidence are surfaced for human review. */
const LOW_CONFIDENCE = 0.6;

interface EdgeRecord {
  id: string;
  primaryRunId: string;
  sourceRowIds: string[];
  routeId: string;
  assocId?: number;
  routeleg: 1 | 2;
  direction: 'out' | 'return';
  fromRankId: string;
  toRankId: string;
  fromRule: Rule;
  toRule: Rule;
  fromConfidence: number;
  toConfidence: number;
  fareZar?: number;
  distanceKm: number;
  surveyReportedLengthKm?: number;
  path: GeoPoint[];
  pairRule: PairRule;
  pairConfidence: number;
  surveyDate?: string;
  surveyPeriod?: number;
  category?: string;
  qualityFlags: string[];
  startGapM: number;
  endGapM: number;
}

interface ExcludedRun {
  runId: string;
  routeId: string;
  routeleg: number;
  reason: string;
  detail: string;
}

function pathLengthKm(path: GeoPoint[]): number {
  let meters = 0;
  for (let i = 1; i < path.length; i++) meters += haversineMeters(path[i - 1]!, path[i]!);
  return meters / 1000;
}

function buildEdge(
  registry: PlaceRegistry,
  resolution: RunResolution,
  pairing: Pairing,
): EdgeRecord | ExcludedRun {
  const run = resolution.run;
  const fromRankId = resolution.origin.rankId;
  const toRankId = resolution.dest.rankId;

  if (fromRankId === toRankId) {
    // A run that returns to the rank it left is a circular survey, useless as a
    // directed connection but still a real observation.
    return {
      runId: run.id,
      routeId: run.routeId,
      routeleg: run.routeleg,
      reason: 'degenerate_self_loop',
      detail: `${fromRankId} -> ${toRankId}`,
    };
  }

  const distanceKm = roundTo(pathLengthKm(resolution.path), 3);
  if (distanceKm <= 0) {
    return {
      runId: run.id,
      routeId: run.routeId,
      routeleg: run.routeleg,
      reason: 'zero_length_path',
      detail: `${resolution.path.length} points`,
    };
  }

  const fromRank = registry.ranks.get(fromRankId);
  const toRank = registry.ranks.get(toRankId);
  if (!fromRank || !toRank) {
    return {
      runId: run.id,
      routeId: run.routeId,
      routeleg: run.routeleg,
      reason: 'unresolved_endpoint',
      detail: `${fromRankId} -> ${toRankId}`,
    };
  }

  const startGapM = haversineMeters(resolution.path[0]!, fromRank.location);
  const endGapM = haversineMeters(resolution.path[resolution.path.length - 1]!, toRank.location);

  const flags = new Set<string>();
  for (const flag of resolution.origin.flags) flags.add(`origin_${flag}`);
  for (const flag of resolution.dest.flags) flags.add(`dest_${flag}`);
  for (const flag of pairing.flags) flags.add(flag);
  if (resolution.assigned.destSource === 'geom_start') flags.add('path_reversed_to_match_labels');
  if (run.pathPartCount > 1) flags.add('longest_part_of_multipart_trace');
  if (resolution.assigned.nearFarRule) flags.add('near_far_anchor_rule');
  if (!resolution.geometryAgrees) flags.add('labels_disagree_with_geometry');
  if (Math.min(resolution.origin.confidence, resolution.dest.confidence) < LOW_CONFIDENCE) {
    flags.add('low_confidence_endpoint');
  }
  if (run.fare === undefined) flags.add('fare_unobserved');
  else if (run.fare === 0) flags.add('zero_fare');
  if (startGapM > PATH_ANCHOR_WARN_M) {
    flags.add(resolution.assigned.originIsFar ? 'far_end_truncated_at_study_boundary' : 'path_start_far_from_rank');
  }
  if (endGapM > PATH_ANCHOR_WARN_M) {
    flags.add(resolution.assigned.destIsFar ? 'far_end_truncated_at_study_boundary' : 'path_end_far_from_rank');
  }

  return {
    id: `edge-${run.routeId.toLowerCase()}:fid-${run.sourceFid}`,
    primaryRunId: run.id,
    sourceRowIds: pairing.partnerRunId ? [run.id, pairing.partnerRunId] : [run.id],
    routeId: run.routeId,
    assocId: run.assocId,
    routeleg: run.routeleg,
    direction: run.routeleg === 1 ? 'out' : 'return',
    fromRankId,
    toRankId,
    fromRule: resolution.origin.rule,
    toRule: resolution.dest.rule,
    fromConfidence: resolution.origin.confidence,
    toConfidence: resolution.dest.confidence,
    fareZar: run.fare,
    distanceKm,
    surveyReportedLengthKm: run.routeLengthKm,
    path: resolution.path,
    pairRule: pairing.pairRule,
    pairConfidence: pairing.pairConfidence,
    surveyDate: run.surveyDate,
    surveyPeriod: run.period,
    category: run.category,
    qualityFlags: [...flags].sort(),
    startGapM: roundTo(startGapM, 1),
    endGapM: roundTo(endGapM, 1),
  };
}

function isExcluded(value: EdgeRecord | ExcludedRun): value is ExcludedRun {
  return (value as ExcludedRun).reason !== undefined;
}

// ---------------------------------------------------------------------------
// Offline phase 2 database
// ---------------------------------------------------------------------------

/**
 * Column names are read from the DDL rather than duplicated here, so the
 * insert statements cannot drift away from the migration (gate G13 compares
 * the two dialects for the same reason).
 */
function parseColumns(schemaSql: string, table: string): string[] {
  const pattern = new RegExp(
    `create table (?:if not exists )?(?:public\\.|staging\\.)?${table} \\(([\\s\\S]*?)\\n\\);`,
    'i',
  );
  const body = pattern.exec(schemaSql);
  if (!body) throw new Error(`Could not find create table for ${table}`);
  const columns: string[] = [];
  const types =
    'text|integer|real|blob|double|numeric|bigint|timestamptz|date|jsonb|geometry|boolean';
  for (const rawLine of body[1]!.split('\n')) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('--')) continue;
    const column = new RegExp(`^([a-z_][a-z0-9_]*)\\s+(${types})\\b`, 'i').exec(line);
    if (column) columns.push(column[1]!);
  }
  return columns;
}

function toBinding(value: unknown): string | number | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (Array.isArray(value) || typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function insertRow(
  db: DatabaseSync,
  table: string,
  columns: string[],
  values: Record<string, unknown>,
): void {
  const missing = columns.filter((column) => !(column in values));
  if (missing.length > 0) throw new Error(`${table}: no value for ${missing.join(', ')}`);
  const placeholders = columns.map(() => '?').join(', ');
  db.prepare(`insert into ${table} (${columns.join(', ')}) values (${placeholders})`).run(
    ...columns.map((column) => toBinding(values[column])),
  );
}

function rowCount(db: DatabaseSync, table: string): number {
  const row = db.prepare(`select count(*) as n from ${table}`).get() as { n: number };
  return row.n;
}

interface Phase2Input {
  meta: PlaceSnapshotMeta;
  facilities: Facility[];
  skippedFacilities: string[];
  registry: PlaceRegistry;
  resolutions: Map<string, RunResolution>;
  pairings: Map<string, Pairing>;
  edges: EdgeRecord[];
  excluded: ExcludedRun[];
  sourceId: string;
  createdAt: string;
}

async function writePhase2Database(input: Phase2Input): Promise<Record<string, number>> {
  const exists = await stat(PHASE2_DB).then(
    (info) => info.isFile(),
    () => false,
  );
  if (exists && !flags.force) {
    throw new Error(
      `${path.relative(repoRoot, PHASE2_DB)} already exists. Phase 1 forbids rewriting a\n` +
        'published artifact in place, and the same rule applies here: re-run with --force to\n' +
        'rebuild the derived layer (the phase 1 database is only ever copied, never written).',
    );
  }

  // The phase 1 file is copied, never opened for writing: the derived layer must
  // be reproducible from an untouched input.
  await copyFile(PHASE1_DB, PHASE2_DB);

  const db = new DatabaseSync(PHASE2_DB);
  const schemaSql = await readFile(SQLITE_DDL, 'utf8');
  db.exec('pragma foreign_keys = on');
  db.exec(schemaSql);

  const columns = {
    place_source: parseColumns(schemaSql, 'survey_place_source'),
    facility: parseColumns(schemaSql, 'survey_facility'),
    rank: parseColumns(schemaSql, 'survey_rank'),
    resolution: parseColumns(schemaSql, 'survey_resolution'),
    edge: parseColumns(schemaSql, 'survey_edge'),
  };

  db.exec('begin');
  try {
    insertRow(db, 'survey_place_source', columns.place_source, {
      id: input.meta.id,
      title: input.meta.title,
      publisher: input.meta.publisher,
      layer_url: input.meta.layerUrl,
      retrieved_at: input.meta.retrievedAt,
      retrieved_by: input.meta.retrievedBy,
      snapshot_path: input.meta.snapshotPath,
      snapshot_sha256: input.meta.snapshotSha256,
      feature_count: input.meta.featureCount,
      geometry_type: input.meta.geometryType,
      native_srid: input.meta.nativeSrid,
      survey_date_min: input.meta.surveyDateMin,
      survey_date_max: input.meta.surveyDateMax,
      licence: input.meta.licence,
      caveats: input.meta.caveats,
      created_at: input.createdAt,
    });

    for (const facility of input.facilities) {
      insertRow(db, 'survey_facility', columns.facility, {
        id: facility.id,
        place_source_id: input.meta.id,
        source_fid: facility.sourceFid,
        name: facility.name,
        normalized_name: facility.normalizedName,
        kind: facility.kind,
        town: facility.town,
        suburb: facility.suburb,
        region: facility.region,
        municipality_type: facility.municipalityType,
        longitude: facility.location.longitude,
        latitude: facility.location.latitude,
        location_source: facility.locationSource,
        assoc_count: facility.assocCount,
        survey_submitted_on: facility.surveySubmittedOn,
        raw_record: facility.raw,
        created_at: input.createdAt,
      });
    }

    for (const rank of input.registry.ranks.values()) {
      insertRow(db, 'survey_rank', columns.rank, {
        id: rank.id,
        name: rank.name,
        normalized_name: rank.normalizedName,
        area: rank.area,
        longitude: rank.location.longitude,
        latitude: rank.location.latitude,
        registry: rank.registry,
        location_source: rank.locationSource,
        kind: rank.kind,
        facility_id: rank.facilityId,
        created_by_rule: rank.createdByRule,
        created_from_run_id: rank.createdFromRunId,
        landmark_notes: rank.landmarkNotes,
        raw_record: rank.raw,
        created_at: input.createdAt,
      });
    }

    for (const resolution of input.resolutions.values()) {
      for (const role of ['origin', 'destination'] as const) {
        const resolved = role === 'origin' ? resolution.origin : resolution.dest;
        const label = role === 'origin' ? resolution.run.originName : resolution.run.destName;
        const point = role === 'origin' ? resolution.assigned.originPoint : resolution.assigned.destPoint;
        const endpointSource = role === 'origin' ? resolution.assigned.originSource : resolution.assigned.destSource;
        insertRow(db, 'survey_resolution', columns.resolution, {
          id: `${resolution.run.id}:${role}`,
          survey_run_id: resolution.run.id,
          role,
          label,
          normalized_label: normalizeName(label),
          endpoint_lon: point.longitude,
          endpoint_lat: point.latitude,
          endpoint_source: endpointSource,
          rule: resolved.rule,
          rank_id: resolved.rankId,
          confidence: resolved.confidence,
          distance_m: resolved.distanceM,
          candidate_count: resolved.candidateCount,
          alternate_rank_id: resolved.alternateRankId,
          alternate_rule: resolved.alternateRule,
          alternate_distance_m: resolved.alternateDistanceM,
          geometry_agrees: resolution.geometryAgrees ? 1 : 0,
          flags: resolved.flags,
          created_at: input.createdAt,
        });
      }
    }

    for (const edge of input.edges) {
      insertRow(db, 'survey_edge', columns.edge, {
        id: edge.id,
        source_id: input.sourceId,
        primary_run_id: edge.primaryRunId,
        source_row_ids: edge.sourceRowIds,
        route_id: edge.routeId,
        assoc_id: edge.assocId,
        routeleg: edge.routeleg,
        direction: edge.direction,
        from_rank_id: edge.fromRankId,
        to_rank_id: edge.toRankId,
        from_rule: edge.fromRule,
        to_rule: edge.toRule,
        from_confidence: edge.fromConfidence,
        to_confidence: edge.toConfidence,
        fare_zar: edge.fareZar,
        distance_km: edge.distanceKm,
        survey_reported_length_km: edge.surveyReportedLengthKm,
        path_geometry: { type: 'LineString', coordinates: edge.path.map((p) => [p.longitude, p.latitude]) },
        pair_rule: edge.pairRule,
        pair_confidence: edge.pairConfidence,
        survey_date: edge.surveyDate,
        survey_period: edge.surveyPeriod,
        category: edge.category,
        quality_flags: edge.qualityFlags,
        created_at: input.createdAt,
      });
    }

    db.exec('commit');
  } catch (error) {
    db.exec('rollback');
    db.close();
    throw error;
  }

  const counts = {
    survey_place_source: rowCount(db, 'survey_place_source'),
    survey_facility: rowCount(db, 'survey_facility'),
    survey_rank: rowCount(db, 'survey_rank'),
    survey_resolution: rowCount(db, 'survey_resolution'),
    survey_edge: rowCount(db, 'survey_edge'),
  };
  db.close();
  return counts;
}

// ---------------------------------------------------------------------------
// Gates
// ---------------------------------------------------------------------------

type GateStatus = 'pass' | 'warn' | 'fail';

interface Gate {
  id: string;
  title: string;
  status: GateStatus;
  detail: string;
}

function gate(id: string, title: string, failures: number, detail: string, warnOnly = false): Gate {
  return {
    id,
    title,
    status: failures === 0 ? 'pass' : warnOnly ? 'warn' : 'fail',
    detail,
  };
}

/** Re-hashes the phase 0 archive: phase 2 must not have disturbed a byte. */
async function verifyArchive(source: ArchiveSource): Promise<Gate> {
  const checksumPath = path.join(repoRoot, source.archiveDir, ARCHIVE_CHECKSUM_FILE);
  try {
    const digest = await sha256File(checksumPath);
    const ok = digest === source.archiveSha256;
    return gate('G1', 'phase 0 archive unchanged', ok ? 0 : 1, ok
      ? `${source.archiveDir}/${ARCHIVE_CHECKSUM_FILE} still hashes to ${digest.slice(0, 16)}`
      : `expected ${source.archiveSha256}, got ${digest}`);
  } catch (error) {
    return gate('G1', 'phase 0 archive unchanged', 1, `cannot read ${checksumPath}: ${String(error)}`);
  }
}

const TABLES = ['survey_place_source', 'survey_facility', 'survey_rank', 'survey_resolution', 'survey_edge'];

/**
 * The two dialects must describe exactly the same columns in the same order.
 * The SQLite file is the one that actually executes, so a silent divergence in
 * the Postgres proposal would only be discovered in phase 3 otherwise.
 */
async function compareDialects(): Promise<Gate> {
  const postgres = await readFile(POSTGRES_DDL, 'utf8');
  const sqlite = await readFile(SQLITE_DDL, 'utf8');
  const problems: string[] = [];
  for (const table of TABLES) {
    const left = parseColumns(postgres, table);
    const right = parseColumns(sqlite, table);
    if (left.join(',') !== right.join(',')) {
      const onlyLeft = left.filter((column) => !right.includes(column));
      const onlyRight = right.filter((column) => !left.includes(column));
      problems.push(
        `${table}: postgres-only [${onlyLeft.join(', ')}] sqlite-only [${onlyRight.join(', ')}]` +
          (onlyLeft.length + onlyRight.length === 0 ? ' (order differs)' : ''),
      );
    }
  }
  return gate(
    'G13',
    'postgres and sqlite schemas agree',
    problems.length,
    problems.length === 0
      ? `${TABLES.length} tables identical in both dialects`
      : problems.join('; '),
  );
}

interface SeedLeg {
  routeId?: string;
  direction?: string;
  fromRankId?: string;
  toRankId?: string;
}

/**
 * How the derived layer compares with the seed it will eventually replace.
 * This is a diagnostic, not a gate: a difference is only a defect when the seed
 * was right, and the seed's own resolution had no confidence attached.
 */
async function compareWithSeed(edges: EdgeRecord[]): Promise<Record<string, unknown>> {
  const seedPath = path.join(repoRoot, 'data/seed/legs.json');
  try {
    const parsed = JSON.parse(await readFile(seedPath, 'utf8')) as SeedLeg[] | { legs?: SeedLeg[] };
    const legs = Array.isArray(parsed) ? parsed : parsed.legs ?? [];
    const byRoute = new Map<string, EdgeRecord[]>();
    for (const edge of edges) {
      const key = `${edge.routeId.toLowerCase()}|${edge.direction}`;
      const bucket = byRoute.get(key);
      if (bucket) bucket.push(edge);
      else byRoute.set(key, [edge]);
    }

    let identical = 0;
    let different = 0;
    let absent = 0;
    const examples: Array<Record<string, unknown>> = [];
    for (const leg of legs) {
      const direction = leg.direction === 'return' ? 'return' : 'out';
      const candidates = byRoute.get(`${(leg.routeId ?? '').replace(/^rt-/, '').toLowerCase()}|${direction}`) ?? [];
      if (candidates.length === 0) {
        absent += 1;
        continue;
      }
      const match = candidates.find(
        (edge) => edge.fromRankId === leg.fromRankId && edge.toRankId === leg.toRankId,
      );
      if (match) identical += 1;
      else {
        different += 1;
        if (examples.length < 10) {
          const first = candidates[0]!;
          examples.push({
            seedLegId: `${leg.routeId}:${direction}`,
            seed: `${leg.fromRankId} -> ${leg.toRankId}`,
            phase2: `${first.fromRankId} -> ${first.toRankId}`,
            candidateEdges: candidates.length,
          });
        }
      }
    }

    return {
      seedLegs: legs.length,
      identicalEndpointPairs: identical,
      differentEndpointPairs: different,
      missingFromPhase2: absent,
      note:
        'Seed legs are one canonical leg per route+direction; phase 2 has one edge per ' +
        'observation (3 survey periods => 3 edges), so a route is compared on its first edge.',
      examples,
    };
  } catch (error) {
    return { available: false, reason: `data/seed/legs.json unreadable: ${String(error)}` };
  }
}

function confidenceBand(confidence: number): string {
  if (confidence >= 0.95) return '0.95-1.00';
  if (confidence >= 0.85) return '0.85-0.94';
  if (confidence >= 0.7) return '0.70-0.84';
  if (confidence >= 0.6) return '0.60-0.69';
  if (confidence >= 0.45) return '0.45-0.59';
  return '0.00-0.44';
}

function tally(values: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
}

/**
 * Summary of a numeric sample. Quantiles use the nearest-rank method, so every
 * value reported is a value that actually occurs in the data.
 */
function distribution(values: number[]): {
  count: number;
  median: number | null;
  p75: number | null;
  p90: number | null;
  p99: number | null;
  max: number | null;
} {
  if (values.length === 0) {
    return { count: 0, median: null, p75: null, p90: null, p99: null, max: null };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const at = (fraction: number): number =>
    sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))]!;
  return {
    count: sorted.length,
    median: roundTo(at(0.5), 1),
    p75: roundTo(at(0.75), 1),
    p90: roundTo(at(0.9), 1),
    p99: roundTo(at(0.99), 1),
    max: roundTo(sorted[sorted.length - 1]!, 1),
  };
}

interface ReviewItem {
  reason: string;
  total: number;
  examples: Array<Record<string, unknown>>;
}

function reviewItem(
  reason: string,
  rows: Array<Record<string, unknown>>,
  limit = 25,
): ReviewItem {
  return { reason, total: rows.length, examples: rows.slice(0, limit) };
}

function sampleEdge(edge: EdgeRecord, registry: PlaceRegistry): Record<string, unknown> {
  const from = registry.ranks.get(edge.fromRankId);
  const to = registry.ranks.get(edge.toRankId);
  const first = edge.path[0]!;
  const last = edge.path[edge.path.length - 1]!;
  return {
    id: edge.id,
    routeId: edge.routeId,
    routeleg: edge.routeleg,
    direction: edge.direction,
    from: { rankId: edge.fromRankId, name: from?.name, registry: from?.registry, rule: edge.fromRule, confidence: edge.fromConfidence },
    to: { rankId: edge.toRankId, name: to?.name, registry: to?.registry, rule: edge.toRule, confidence: edge.toConfidence },
    fareZar: edge.fareZar,
    distanceKm: edge.distanceKm,
    surveyReportedLengthKm: edge.surveyReportedLengthKm,
    pairRule: edge.pairRule,
    pairConfidence: edge.pairConfidence,
    sourceRowIds: edge.sourceRowIds,
    pathPoints: edge.path.length,
    pathStart: [roundTo(first.longitude, 6), roundTo(first.latitude, 6)],
    pathEnd: [roundTo(last.longitude, 6), roundTo(last.latitude, 6)],
    surveyDate: edge.surveyDate,
    surveyPeriod: edge.surveyPeriod,
    qualityFlags: edge.qualityFlags,
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log('Phase 2 - place resolution and corridor direction assignment');
  console.log(`  phase 1 database : ${path.relative(repoRoot, PHASE1_DB)}`);

  const phase1Before = await sha256File(PHASE1_DB);
  const phase1Db = new DatabaseSync(PHASE1_DB, { readOnly: true });
  const archive = loadArchiveSource(phase1Db);
  const runs = loadRuns(phase1Db);
  phase1Db.close();
  console.log(`  observations     : ${runs.length} from ${archive.id}`);

  const { meta, features } = await ensureFacilitySnapshot(flags.refresh);
  const { facilities, skipped } = toFacilities(features);
  const registry = new PlaceRegistry(facilities, meta.id);

  // --- resolution ----------------------------------------------------------
  const resolutions = new Map<string, RunResolution>();
  const unusableRuns: Array<Record<string, unknown>> = [];
  for (const run of runs) {
    const resolved = resolveRun(registry, run);
    if (!resolved) {
      unusableRuns.push({ runId: run.id, reason: 'no usable geometry' });
      continue;
    }
    resolutions.set(run.id, resolved);
  }

  // --- direction -----------------------------------------------------------
  const pairings = pairRuns(resolutions);

  // --- edges ---------------------------------------------------------------
  const edges: EdgeRecord[] = [];
  const excluded: ExcludedRun[] = [];
  for (const resolution of resolutions.values()) {
    const pairing = pairings.get(resolution.run.id) ?? UNPAIRED;
    const built = buildEdge(registry, resolution, pairing);
    if (isExcluded(built)) excluded.push(built);
    else edges.push(built);
  }
  edges.sort((a, b) => a.id.localeCompare(b.id));

  // A pair whose partner was excluded still names a real pair - the two legs are
  // the same survey - but there is no second edge to point back, so the edge says
  // so instead of leaving a reader hunting for a partner that does not exist.
  const excludedRunIds = new Set(excluded.map((item) => item.runId));
  let pairedWithExcludedPartner = 0;
  for (const edge of edges) {
    const partner = edge.sourceRowIds[1];
    if (partner && excludedRunIds.has(partner)) {
      edge.qualityFlags.push('pair_partner_excluded');
      edge.qualityFlags.sort();
      pairedWithExcludedPartner += 1;
    }
  }

  const createdAt = new Date().toISOString();
  const counts = await writePhase2Database({
    meta,
    facilities,
    skippedFacilities: skipped,
    registry,
    resolutions,
    pairings,
    edges,
    excluded,
    sourceId: archive.id,
    createdAt,
  });
  console.log(`  phase 2 database : ${path.relative(repoRoot, PHASE2_DB)}`);

  // --- integrity -----------------------------------------------------------
  const db = new DatabaseSync(PHASE2_DB, { readOnly: true });
  const integrity = (db.prepare('pragma integrity_check').get() as Record<string, string>)[
    'integrity_check'
  ];
  const foreignKeyViolations = db.prepare('pragma foreign_key_check').all().length;

  const one = (sql: string): number =>
    ((db.prepare(sql).get() as { n?: number } | undefined)?.n ?? 0) as number;

  const edgesMissingRank = one(`
    select count(*) as n from survey_edge e
     where not exists (select 1 from survey_rank r where r.id = e.from_rank_id)
        or not exists (select 1 from survey_rank r where r.id = e.to_rank_id)`);
  const edgesMissingRun = one(`
    select count(*) as n from survey_edge e
     where exists (select 1 from json_each(e.source_row_ids) j
                    where not exists (select 1 from survey_run r where r.id = j.value))`);
  const fareMismatches = one(`
    select count(*) as n from survey_edge e
      join survey_run r on r.id = e.primary_run_id
     where e.fare_zar is not r.fare`);
  const directionViolations = one(`
    select count(*) as n from survey_edge
     where (routeleg = 1 and direction <> 'out') or (routeleg = 2 and direction <> 'return')`);
  const unresolvedResolutions = one(`select count(*) as n from survey_resolution where rule = 'unresolved'`);
  const runsWithWrongResolutionCount = one(`
    select count(*) as n from (
      select survey_run_id from survey_resolution group by 1 having count(*) <> 2)`);
  const selfLoopRows = one('select count(*) as n from survey_edge where from_rank_id = to_rank_id');
  // A partner that produced no edge of its own (circular run, zero-length path)
  // can never point back, so mutuality is only required where both legs exist.
  const asymmetricPairs = one(`
    select count(*) as n from survey_edge e
     where json_array_length(e.source_row_ids) = 2
       and exists (select 1 from survey_edge p where p.primary_run_id = json_extract(e.source_row_ids, '$[1]'))
       and not exists (
         select 1 from survey_edge p
          where p.primary_run_id = json_extract(e.source_row_ids, '$[1]')
            and json_extract(p.source_row_ids, '$[1]') = e.primary_run_id)`);
  const partnerWithoutEdge = one(`
    select count(*) as n from survey_edge e
     where json_array_length(e.source_row_ids) = 2
       and not exists (select 1 from survey_edge p where p.primary_run_id = json_extract(e.source_row_ids, '$[1]'))`);
  const archivedRowsStillPresent = one('select count(*) as n from survey_run');

  const storedEdges = db.prepare('select id, path_geometry, distance_km from survey_edge').all() as Array<
    Record<string, unknown>
  >;
  let badGeometry = 0;
  let distanceMismatches = 0;
  let worstDistanceDelta = 0;
  for (const row of storedEdges) {
    const geometry = JSON.parse(String(row.path_geometry)) as { type?: string; coordinates?: unknown };
    const coordinates = Array.isArray(geometry.coordinates) ? geometry.coordinates : [];
    const points: GeoPoint[] = coordinates
      .filter((pair): pair is number[] => Array.isArray(pair) && pair.length >= 2)
      .map((pair) => ({ longitude: Number(pair[0]), latitude: Number(pair[1]) }));
    const inExtent = points.every(
      (point) =>
        Number.isFinite(point.longitude) &&
        Number.isFinite(point.latitude) &&
        point.longitude >= 14 &&
        point.longitude <= 36 &&
        point.latitude >= -35 &&
        point.latitude <= -20,
    );
    if (geometry.type !== 'LineString' || points.length < 2 || !inExtent) {
      badGeometry += 1;
      continue;
    }
    const recomputed = roundTo(pathLengthKm(points), 3);
    const stored = Number(row.distance_km);
    const delta = Math.abs(recomputed - stored);
    if (delta > worstDistanceDelta) worstDistanceDelta = delta;
    if (delta > 0.001) distanceMismatches += 1;
  }
  db.close();

  console.log(`  edges            : ${edges.length} (${excluded.length} excluded)`);
  console.log(`  ranks            : ${registry.ranks.size} (${facilities.length} facility, ${registry.ranks.size - facilities.length} derived)`);

  // --- gates ---------------------------------------------------------------
  const gates: Gate[] = [];
  gates.push(await verifyArchive(archive));
  const phase1After = await sha256File(PHASE1_DB);
  gates.push(
    gate(
      'G2',
      'phase 1 database unchanged',
      phase1Before === phase1After ? 0 : 1,
      phase1Before === phase1After
        ? `sha256 ${phase1Before.slice(0, 16)} before and after`
        : `sha256 changed: ${phase1Before} -> ${phase1After}`,
    ),
  );
  gates.push(
    gate(
      'G3',
      'place corpus complete',
      facilities.length === meta.featureCount && skipped.length === 0 ? 0 : 1,
      `${facilities.length}/${meta.featureCount} facilities loaded, ${skipped.length} skipped` +
        (skipped.length > 0 ? `: ${skipped.join('; ')}` : ''),
    ),
  );
  gates.push(
    gate(
      'G4',
      'row counts',
      counts.survey_place_source === 1 &&
        counts.survey_facility === facilities.length &&
        counts.survey_rank === registry.ranks.size &&
        counts.survey_resolution === resolutions.size * 2 &&
        counts.survey_edge === edges.length
        ? 0
        : 1,
      `place_source ${counts.survey_place_source}, facility ${counts.survey_facility}, ` +
        `rank ${counts.survey_rank}, resolution ${counts.survey_resolution}, edge ${counts.survey_edge}`,
    ),
  );
  gates.push(
    gate(
      'G5',
      'database integrity',
      integrity === 'ok' && foreignKeyViolations === 0 ? 0 : 1,
      `integrity_check=${integrity}, foreign_key_check=${foreignKeyViolations} violation(s)`,
    ),
  );
  gates.push(
    gate(
      'G6',
      'edge endpoints reference a rank',
      edgesMissingRank,
      `${edgesMissingRank} of ${edges.length} edges have a missing from/to rank`,
    ),
  );
  gates.push(
    gate(
      'G7',
      'source_row_ids reference a run',
      edgesMissingRun + (archivedRowsStillPresent === runs.length ? 0 : 1),
      `${edgesMissingRun} bad reference(s); ${archivedRowsStillPresent} survey_run rows in the copy`,
    ),
  );
  gates.push(
    gate(
      'G8',
      'path geometry is a WGS84 LineString',
      badGeometry,
      `${badGeometry} of ${storedEdges.length} edges have invalid geometry`,
    ),
  );
  gates.push(
    gate(
      'G9',
      'distance_km matches stored geometry',
      distanceMismatches,
      `worst delta ${worstDistanceDelta} km over ${storedEdges.length} edges`,
    ),
  );
  gates.push(
    gate(
      'G10',
      'fare preserved verbatim',
      fareMismatches,
      `${fareMismatches} edge(s) disagree with survey_run.fare on the primary run`,
    ),
  );
  gates.push(
    gate(
      'G11',
      'routeleg -> direction mapping',
      directionViolations,
      `${directionViolations} edge(s) where routeleg and inferred direction disagree`,
    ),
  );
  gates.push(
    gate(
      'G12',
      'no self-loop edges',
      selfLoopRows,
      `${selfLoopRows} stored, ${excluded.filter((item) => item.reason === 'degenerate_self_loop').length} circular run(s) excluded`,
    ),
  );
  gates.push(await compareDialects());
  gates.push(
    gate(
      'G14',
      'resolution coverage',
      unresolvedResolutions + runsWithWrongResolutionCount,
      `${unresolvedResolutions} unresolved, ${runsWithWrongResolutionCount} run(s) without exactly two resolutions`,
    ),
  );

  const anchorOutliers = edges.filter(
    (edge) =>
      (edge.startGapM > PATH_ANCHOR_WARN_M || edge.endGapM > PATH_ANCHOR_WARN_M) &&
      !edge.qualityFlags.includes('far_end_truncated_at_study_boundary'),
  );
  gates.push(
    gate(
      'G15',
      'path ends near the resolved rank',
      anchorOutliers.length,
      `${anchorOutliers.length} of ${edges.length} edges have a path end >${PATH_ANCHOR_WARN_M} m from its rank`,
      true,
    ),
  );
  gates.push(
    gate(
      'G16',
      'paired runs name each other',
      asymmetricPairs,
      `${asymmetricPairs} two-row edge(s) whose partner array does not point back; ` +
        `${partnerWithoutEdge} pair(s) name a run that has no edge of its own`,
    ),
  );

  // --- distribution -------------------------------------------------------
  interface EndpointRow {
    runId: string;
    routeId: string;
    role: 'origin' | 'destination';
    label?: string;
    resolution: Resolution;
  }
  const endpointRows: EndpointRow[] = [];
  for (const resolution of resolutions.values()) {
    endpointRows.push({
      runId: resolution.run.id,
      routeId: resolution.run.routeId,
      role: 'origin',
      label: resolution.run.originName,
      resolution: resolution.origin,
    });
    endpointRows.push({
      runId: resolution.run.id,
      routeId: resolution.run.routeId,
      role: 'destination',
      label: resolution.run.destName,
      resolution: resolution.dest,
    });
  }

  const ruleHistogram = tally(endpointRows.map((row) => row.resolution.rule));
  const bandHistogram = tally(endpointRows.map((row) => confidenceBand(row.resolution.confidence)));
  const lowConfidence = endpointRows.filter((row) => row.resolution.confidence < LOW_CONFIDENCE);
  const nameConflicts = endpointRows.filter(
    (row) => row.resolution.rule === 'facility_name_exact' && (row.resolution.distanceM ?? 0) > 1000,
  );
  const ambiguousNames = endpointRows.filter((row) => row.resolution.flags.includes('ambiguous_name'));
  const snappedWithoutName = endpointRows.filter((row) =>
    row.resolution.flags.includes('label_names_place_elsewhere'),
  );
  const derivedNew = endpointRows.filter((row) => row.resolution.rule === 'derived_new');
  const townNodes = endpointRows.filter((row) => row.resolution.rule === 'town_node_name');

  // A survey label is an association's name for a place, not a place id: the
  // same text can legitimately mean different loading points, and can also mean
  // one loading point whose facility record was digitised twice. Either way the
  // spread is worth counting, because a label is the only handle a reviewer has.
  const labelSpread = new Map<string, { label: string; ranks: Set<string> }>();
  for (const row of endpointRows) {
    const key = normalizeName(row.label);
    if (!key) continue;
    const entry = labelSpread.get(key) ?? { label: row.label!, ranks: new Set<string>() };
    entry.ranks.add(row.resolution.rankId);
    labelSpread.set(key, entry);
  }
  const spreadLabels = [...labelSpread.values()]
    .filter((entry) => entry.ranks.size > 1)
    .sort((a, b) => b.ranks.size - a.ranks.size || a.label.localeCompare(b.label));

  const pairRuleHistogram = tally([...pairings.values()].map((pairing) => pairing.pairRule));
  const unpaired = [...resolutions.values()].filter(
    (resolution) => (pairings.get(resolution.run.id) ?? UNPAIRED).pairRule === 'unpaired',
  );
  const ambiguousPairings = [...resolutions.values()].filter((resolution) =>
    (pairings.get(resolution.run.id) ?? UNPAIRED).flags.includes('ambiguous_pairing'),
  );
  const nonMirrored = edges.filter((edge) => edge.qualityFlags.includes('non_mirrored_pair'));

  const flagHistogram = tally(edges.flatMap((edge) => edge.qualityFlags));
  const ratios = edges
    .filter((edge) => (edge.surveyReportedLengthKm ?? 0) > 0)
    .map((edge) => edge.distanceKm / (edge.surveyReportedLengthKm as number))
    .sort((a, b) => a - b);
  const medianRatio =
    ratios.length === 0
      ? undefined
      : ratios.length % 2 === 1
        ? ratios[(ratios.length - 1) >> 1]
        : ((ratios[ratios.length / 2 - 1] as number) + (ratios[ratios.length / 2] as number)) / 2;

  // --- review list ---------------------------------------------------------
  const review: ReviewItem[] = [
    reviewItem(
      'name points to a rank over 1 km from the surveyed endpoint (the chain trusts the name)',
      [...nameConflicts]
        .sort((a, b) => (b.resolution.distanceM ?? 0) - (a.resolution.distanceM ?? 0))
        .map((row) => ({
          runId: row.runId,
          routeId: row.routeId,
          role: row.role,
          label: row.label,
          rankId: row.resolution.rankId,
          distanceM: row.resolution.distanceM,
          alternateRankId: row.resolution.alternateRankId,
          alternateDistanceM: row.resolution.alternateDistanceM,
        })),
    ),
    reviewItem(
      'endpoint snapped to a facility while the label names a different place',
      snappedWithoutName.map((row) => ({
        runId: row.runId,
        routeId: row.routeId,
        role: row.role,
        label: row.label,
        rankId: row.resolution.rankId,
        distanceM: row.resolution.distanceM,
        alternateRankId: row.resolution.alternateRankId,
        alternateDistanceM: row.resolution.alternateDistanceM,
      })),
    ),
    reviewItem(
      'several facilities share the label; the nearest one was taken',
      ambiguousNames.map((row) => ({
        runId: row.runId,
        role: row.role,
        label: row.label,
        candidates: row.resolution.candidateCount,
        rankId: row.resolution.rankId,
        distanceM: row.resolution.distanceM,
      })),
    ),
    reviewItem(
      'one label resolved to several ranks - the same place name is used at different loading points',
      spreadLabels.map((entry) => ({
        label: entry.label,
        distinctRanks: entry.ranks.size,
        rankIds: [...entry.ranks].sort(),
      })),
    ),
    reviewItem(
      'new rank derived from a survey endpoint (no surveyed facility and no previous place)',
      derivedNew.map((row) => ({
        runId: row.runId,
        routeId: row.routeId,
        role: row.role,
        label: row.label,
        rankId: row.resolution.rankId,
        confidence: row.resolution.confidence,
      })),
    ),
    reviewItem(
      'long-distance far end identified by name only (track stops at the study boundary)',
      townNodes.map((row) => ({
        runId: row.runId,
        routeId: row.routeId,
        role: row.role,
        label: row.label,
        rankId: row.resolution.rankId,
        distanceM: row.resolution.distanceM,
      })),
    ),
    reviewItem(
      'routeleg has no mirrored counterpart: direction rests on the survey grouping alone',
      unpaired.map((resolution) => ({
        runId: resolution.run.id,
        routeId: resolution.run.routeId,
        routeleg: resolution.run.routeleg,
        fromRankId: resolution.origin.rankId,
        toRankId: resolution.dest.rankId,
      })),
    ),
    reviewItem(
      'paired, but the counterpart does not run the other way (through-running or mislabelled route)',
      nonMirrored.map((edge) => ({
        edgeId: edge.id,
        routeId: edge.routeId,
        routeleg: edge.routeleg,
        direction: edge.direction,
        from: edge.fromRankId,
        to: edge.toRankId,
        partner: edge.sourceRowIds[1],
      })),
    ),
    reviewItem(
      'excluded: circular run that starts and ends at the same rank',
      excluded.map((item) => ({ ...item })),
    ),
    reviewItem(
      'path end sits far from its rank without a study-boundary explanation',
      [...anchorOutliers]
        .sort((a, b) => Math.max(b.startGapM, b.endGapM) - Math.max(a.startGapM, a.endGapM))
        .map((edge) => ({
          edgeId: edge.id,
          routeId: edge.routeId,
          startGapM: edge.startGapM,
          endGapM: edge.endGapM,
          fromRankId: edge.fromRankId,
          toRankId: edge.toRankId,
        })),
    ),
  ];

  // --- sample --------------------------------------------------------------
  // Slots rather than finds: each slot states what it is meant to demonstrate and
  // falls back to a looser predicate, so the report always carries the same
  // spread instead of silently losing a slot when a strict match is absent.
  const samples: Array<{ role: string; edge: EdgeRecord }> = [];
  const pick = (role: string, ...predicates: Array<(edge: EdgeRecord) => boolean>): void => {
    for (const predicate of predicates) {
      const found = edges.find(
        (edge) => predicate(edge) && !samples.some((sample) => sample.edge.id === edge.id),
      );
      if (found) {
        samples.push({ role, edge: found });
        return;
      }
    }
  };

  const certainty = (edge: EdgeRecord): number => Math.min(edge.fromConfidence, edge.toConfidence);
  const cleanMirror = (edge: EdgeRecord): boolean =>
    edge.pairRule === 'mirrored_endpoints_same_period' &&
    !edge.qualityFlags.some((flag) => flag.startsWith('origin_') || flag.startsWith('dest_'));

  pick(
    'mirrored pair with both ends name-matched',
    (edge) => cleanMirror(edge) && certainty(edge) >= 0.95,
    (edge) => cleanMirror(edge) && certainty(edge) >= 0.9,
    cleanMirror,
  );
  const anchor = samples[0]?.edge;
  pick(
    'the mirrored counterpart of the edge above',
    (edge) => anchor !== undefined && anchor.sourceRowIds.slice(1).includes(edge.primaryRunId),
  );
  pick('long-distance route whose far end is a town node', (edge) =>
    (edge.category ?? '').toLowerCase().startsWith('long'),
  );
  pick('paired, but the counterpart does not run the other way', (edge) =>
    edge.qualityFlags.includes('non_mirrored_pair'),
  );
  pick('endpoint resolved below the confidence threshold', (edge) =>
    edge.qualityFlags.includes('low_confidence_endpoint'),
  );
  pick('destination derived from the survey endpoint', (edge) =>
    edge.toRule === 'derived_new' && edge.direction === 'out',
  );
  pick('no mirrored counterpart: direction rests on routeleg alone', (edge) =>
    edge.pairRule === 'unpaired',
  );

  const failed = gates.filter((item) => item.status === 'fail');
  const warned = gates.filter((item) => item.status === 'warn');
  const verdict = failed.length > 0 ? 'fail' : warned.length > 0 ? 'pass_with_warnings' : 'pass';

  const report = {
    generatedAt: createdAt,
    phase: 2,
    verdict,
    inputs: {
      phase1Database: {
        path: path.relative(repoRoot, PHASE1_DB).split(path.sep).join('/'),
        sha256: phase1Before,
        observations: runs.length,
        sourceId: archive.id,
        archiveDir: archive.archiveDir,
        archiveSha256: archive.archiveSha256,
      },
      placeSource: {
        id: meta.id,
        title: meta.title,
        publisher: meta.publisher,
        layerUrl: meta.layerUrl,
        retrievedAt: meta.retrievedAt,
        snapshotPath: meta.snapshotPath,
        snapshotSha256: meta.snapshotSha256,
        featureCount: meta.featureCount,
        surveyDateMin: meta.surveyDateMin,
        surveyDateMax: meta.surveyDateMax,
        licence: meta.licence,
      },
      migrations: {
        postgres: path.relative(repoRoot, POSTGRES_DDL).split(path.sep).join('/'),
        sqliteMirror: path.relative(repoRoot, SQLITE_DDL).split(path.sep).join('/'),
        applied: false,
      },
    },
    counts,
    resolution: {
      endpoints: endpointRows.length,
      rules: ruleHistogram,
      confidenceBands: bandHistogram,
      lowConfidenceEndpoints: lowConfidence.length,
      ambiguousNames: ambiguousNames.length,
      nameLocationConflicts: nameConflicts.length,
      snappedWithoutNameMatch: snappedWithoutName.length,
      newRanksDerived: registry.createdRankIds.length,
      townNodesByName: townNodes.length,
      labelsResolvingToSeveralRanks: {
        count: spreadLabels.length,
        worst: spreadLabels.slice(0, 10).map((entry) => ({
          label: entry.label,
          distinctRanks: entry.ranks.size,
          rankIds: [...entry.ranks].sort(),
        })),
        note:
          'A label mapping to several ranks is normal when an association name is reused at ' +
          'different loading points; every occurrence still carries its own rule, confidence and flags.',
      },
      facilityNameCollisions: facilities.length -
        new Set(facilities.map((facility) => facility.normalizedName)).size,
      overrides: tally(endpointRows.flatMap((row) => row.resolution.flags)),
    },
    direction: {
      pairRules: pairRuleHistogram,
      pairedRuns: [...pairings.values()].filter((pairing) => pairing.pairRule !== 'unpaired').length,
      unpairedRuns: unpaired.length,
      ambiguousPairings: ambiguousPairings.length,
      nonMirroredEdges: nonMirrored.length,
      pairsNamingEachOther: asymmetricPairs === 0,
      pairedWithExcludedPartner,
      heuristicOverrides: {
        endpointAssignmentByAffinity: [...resolutions.values()].filter(
          (resolution) => resolution.assigned.destSource === 'geom_start',
        ).length,
        nearFarAnchorRule: [...resolutions.values()].filter(
          (resolution) => resolution.assigned.nearFarRule,
        ).length,
        multipartTracesReducedToLongestPart: [...resolutions.values()].filter(
          (resolution) => resolution.run.pathPartCount > 1,
        ).length,
      },
    },
    edges: {
      created: edges.length,
      excluded: excluded.length,
      byDirection: tally(edges.map((edge) => edge.direction)),
      byRouteleg: tally(edges.map((edge) => String(edge.routeleg))),
      uniqueDirectedPairs: new Set(edges.map((edge) => `${edge.fromRankId}->${edge.toRankId}`)).size,
      uniqueUndirectedCorridors: new Set(
        edges.map((edge) => [edge.fromRankId, edge.toRankId].sort().join('<->')),
      ).size,
      qualityFlags: flagHistogram,
      anchorGapMeters: {
        note:
          'Distance from each stored path end to the rank it was resolved to, taking the worse ' +
          'of the two ends per edge. Large values mark a trace that stops short of its rank, or ' +
          'a rank placed away from its own track.',
        ...distribution(edges.map((edge) => Math.max(edge.startGapM, edge.endGapM))),
        over250m: edges.filter((edge) => Math.max(edge.startGapM, edge.endGapM) > PATH_ANCHOR_WARN_M).length,
        over2km: edges.filter((edge) => Math.max(edge.startGapM, edge.endGapM) > 2000).length,
        over10km: edges.filter((edge) => Math.max(edge.startGapM, edge.endGapM) > 10000).length,
        explainedByStudyBoundary: edges.filter(
          (edge) =>
            Math.max(edge.startGapM, edge.endGapM) > PATH_ANCHOR_WARN_M &&
            edge.qualityFlags.includes('far_end_truncated_at_study_boundary'),
        ).length,
      },
      distanceVersusSurveyed: {
        comparable: ratios.length,
        medianRatio: medianRatio === undefined ? null : roundTo(medianRatio, 3),
        minRatio: ratios.length > 0 ? roundTo(ratios[0] as number, 3) : null,
        maxRatio: ratios.length > 0 ? roundTo(ratios[ratios.length - 1] as number, 3) : null,
        underHalf: ratios.filter((ratio) => ratio < 0.5).length,
        note: 'Ratio of the surveyed track length to ROUTELENGT. Long-distance traces stop at the study boundary.',
      },
    },
    gates,
    summary: {
      gates: gates.length,
      passed: gates.length - failed.length - warned.length,
      warned: warned.length,
      failed: failed.length,
    },
    reviewRequired: review.filter((item) => item.total > 0),
    sampleEdges: samples.map((sample) => ({ role: sample.role, ...sampleEdge(sample.edge, registry) })),
    seedComparison: await compareWithSeed(edges),
  };

  await mkdir(path.dirname(REPORT_PATH), { recursive: true });
  await writeFile(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  for (const item of gates) {
    const mark = item.status === 'pass' ? 'PASS' : item.status === 'warn' ? 'WARN' : 'FAIL';
    console.log(`  ${mark} ${item.id} ${item.title}: ${item.detail}`);
  }
  console.log(
    `  gates            : ${report.summary.passed} pass, ${report.summary.warned} warn, ${report.summary.failed} fail`,
  );
  console.log(
    `  edges            : ${edges.length} created, ${report.edges.uniqueUndirectedCorridors} undirected corridors`,
  );
  console.log(`  report           : ${path.relative(repoRoot, REPORT_PATH)}`);

  if (failed.length > 0) {
    console.error(`\n${failed.length} gate(s) failed - the derived layer is not fit to review.`);
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
