/**
 * Phase 1 - build the observation layer from the archived survey, offline.
 *
 * Input  : data/survey/raw/csir-tshwane-taxi-routes/ (Phase 0 archive, immutable)
 * Output : data/survey/staging/survey-staging.sqlite      (offline staging db)
 *          data/survey/staging/import-report.json         (validation report)
 *
 * The staging model is two tables, exactly as proposed in
 * supabase/staging/0001_survey_source_and_run.sql:
 *
 *   survey_source  one row per archived extract: URL, retrieval time, survey
 *                  window, field manifest, checksums, caveats.
 *   survey_run     one row per ORIGINAL observation - 661 for this extract.
 *                  All 50 source attributes verbatim (alternate fares,
 *                  routeleg, period, association, blank-but-not-null strings),
 *                  the geometry as delivered, and raw_record so the row can
 *                  always be rebuilt from the source of truth.
 *
 * Scope discipline
 *   - Nothing here resolves a place, invents a connection, infers direction,
 *     assigns a rank id or writes operational status. Those are Phase 2+.
 *   - Nothing here reads or writes data/seed/ or Supabase. The Postgres
 *     migration stays unapplied; this run only proves the shape works and the
 *     data survives it.
 *   - The staging database is a derived artefact: it holds no unique
 *     information and is rebuilt from the archive on demand (--rebuild).
 *
 * Why SQLite: Phase 1 must load and validate the observations with no server,
 * no credentials and no production access. node:sqlite gives real foreign
 * keys, CHECK constraints and uniqueness in one file. The typed columns map
 * 1:1 to the Postgres DDL; the importer parses that DDL to get column names and
 * order, so the two schemas cannot drift apart silently.
 *
 * Usage (from the repo root)
 *   npm run staging:survey --workspace @hackathon26/api
 *   npm run staging:survey --workspace @hackathon26/api -- --rebuild
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

const SOURCE_ID = 'csir-tshwane-taxi-routes';
const ARCHIVE_DIR = path.join(repoRoot, 'data/survey/raw', SOURCE_ID);
const MANIFEST_PATH = path.join(repoRoot, 'data/survey/csir-survey-manifest.json');
const STAGING_DIR = path.join(repoRoot, 'data/survey/staging');
const DB_PATH = path.join(STAGING_DIR, 'survey-staging.sqlite');
const SCHEMA_PATH = path.join(STAGING_DIR, 'schema.sqlite.sql');
const REPORT_PATH = path.join(STAGING_DIR, 'import-report.json');
const PG_MIGRATION = 'supabase/staging/0001_survey_source_and_run.sql';

const ARCHIVE_FILES = {
  service: 'service.json',
  layer: 'layer-0.json',
  count: 'count.json',
  item: 'item-info.json',
  native: 'observations-native-3857.json',
  geojson: 'observations-wgs84-4326.geojson',
} as const;

const CHECKSUM_FILE = 'CHECKSUMS.sha256';

// ---------------------------------------------------------------------------
// Source shapes (only what this importer reads)
// ---------------------------------------------------------------------------

type ManifestArtifact = { file: string; sha256: string; bytes: number };

type SurveyManifest = {
  sourceId: string;
  retrievedAt: string;
  source: {
    layerUrl: string;
    layerId: number;
    layerName: string | null;
    publisher: string;
    itemId: string | null;
    serviceVersion: number | null;
    capabilities: string | null;
    geometryType: string | null;
    nativeSrid: number | null;
    declaredMaxRecordCount: number | null;
    licence: string | null;
    accessInformation: string | null;
  };
  observations: {
    featureCount: number;
    attributeFieldCount: number;
    geometryPointCount: number;
    multiPathFeatures: number;
    routeIdCount: number;
    associationCount: number;
    surveyDateMin: string;
    surveyDateMax: string;
    surveyDates: Array<{ date: string; observations: number }>;
  };
  fieldManifest: Array<{ name: string; type: string; alias: string | null; length: number | null; nullable: boolean | null }>;
  artifacts: ManifestArtifact[];
  archiveSha256: string;
  caveats: string[];
};

type EsriFeature = {
  attributes: Record<string, unknown>;
  geometry?: { paths?: number[][][] };
};

type EsriResponse = {
  features: EsriFeature[];
  exceededTransferLimit?: boolean;
  spatialReference?: { wkid?: number };
};

type GeoJsonGeometry = { type: string; coordinates: unknown };

type GeoJsonFeature = {
  id?: number | string;
  properties: Record<string, unknown>;
  geometry: GeoJsonGeometry | null;
};

type GeoJsonCollection = { features: GeoJsonFeature[] };

type QualityFlag = string;
type GateStatus = 'pass' | 'warn' | 'fail';
type Gate = { id: string; name: string; status: GateStatus; detail: string; samples?: unknown[] };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

const EARTH_RADIUS_M = 6371008.8;
const MERCATOR_RADIUS_M = 6378137;

function haversineM(a: readonly [number, number], b: readonly [number, number]): number {
  const [lon1, lat1] = a;
  const [lon2, lat2] = b;
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Inverse Web Mercator, used only to prove the WGS84 companion matches the native paths. */
function inverseMercator(x: number, y: number): [number, number] {
  const lon = (x / MERCATOR_RADIUS_M) * (180 / Math.PI);
  const lat = (2 * Math.atan(Math.exp(y / MERCATOR_RADIUS_M)) - Math.PI / 2) * (180 / Math.PI);
  return [lon, lat];
}

function geometryParts(geometry: GeoJsonGeometry | null): number[][][] {
  if (!geometry) return [];
  if (geometry.type === 'MultiLineString') return geometry.coordinates as number[][][];
  if (geometry.type === 'LineString') return [geometry.coordinates as number[][]];
  throw new Error(`unexpected geometry type: ${geometry.type}`);
}

function isBlankString(value: unknown): boolean {
  return typeof value === 'string' && value.trim() === '';
}

function isNullish(value: unknown): boolean {
  return value === null || value === undefined;
}

/** Column names of one `create table` block, in declaration order. */
function parseColumns(schemaSql: string, table: string): string[] {
  const pattern = new RegExp(
    `create table (?:if not exists )?(?:public\\.|staging\\.)?${table} \\(([\\s\\S]*?)\\n\\);`,
    'i',
  );
  const match = pattern.exec(schemaSql);
  if (!match || !match[1]) throw new Error(`could not find create table ${table} in the schema file`);
  const types = 'text|integer|real|blob|double|numeric|bigint|timestamptz|date|jsonb|geometry|boolean';
  const columns: string[] = [];
  for (const rawLine of match[1].split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('--')) continue;
    const column = new RegExp(`^([a-z_][a-z0-9_]*)\\s+(${types})\\b`, 'i').exec(line);
    if (column && column[1]) columns.push(column[1]);
  }
  return columns;
}

// ---------------------------------------------------------------------------
// Column mapping: 50 source fields -> staging columns
// ---------------------------------------------------------------------------

/**
 * Source field names are kept as columns, lowercase. Only two need an explicit
 * mapping: the OID becomes source_fid (id is the staging key) and SHAPE__Length
 * becomes shape__length (Postgres would fold the quoted name anyway).
 */
const FIELD_COLUMN_OVERRIDES: Record<string, string> = {
  fid: 'source_fid',
  SHAPE__Length: 'shape__length',
};

function columnForField(field: string): string {
  return FIELD_COLUMN_OVERRIDES[field] ?? field.toLowerCase();
}

// ---------------------------------------------------------------------------
// Per-observation derivation (measurements only, never interpretation)
// ---------------------------------------------------------------------------

type ObservationMeasurements = {
  pathCount: number;
  pointCount: number;
  lengthM: number;
  start: [number, number] | null;
  end: [number, number] | null;
  blankFields: string[];
  qualityFlags: QualityFlag[];
};

function measureObservation(
  attributes: Record<string, unknown>,
  parts: number[][][],
  sourceFields: readonly string[],
): ObservationMeasurements {
  let pointCount = 0;
  let lengthM = 0;
  let start: [number, number] | null = null;
  let end: [number, number] | null = null;

  for (const part of parts) {
    pointCount += part.length;
    for (let index = 0; index < part.length; index += 1) {
      const point = part[index];
      if (!point || point.length < 2) continue;
      const coordinate: [number, number] = [point[0] ?? 0, point[1] ?? 0];
      if (index > 0) {
        const previous = part[index - 1];
        if (previous && previous.length >= 2) {
          lengthM += haversineM([previous[0] ?? 0, previous[1] ?? 0], coordinate);
        }
      }
      if (!start) start = coordinate;
      end = coordinate;
    }
  }

  const blankFields = sourceFields.filter((field) => isBlankString(attributes[field]));
  const flags: QualityFlag[] = [];

  if (parts.length === 0) flags.push('geometry_missing');
  if (parts.length > 1) flags.push('geometry_multipart');
  if (blankFields.includes('vianame')) flags.push('blank_via');
  if (blankFields.includes('trnsferpnt')) flags.push('blank_transfer_point');
  if (blankFields.includes('spo_label')) flags.push('blank_spatial_overlay');
  if (attributes.fare === 0) flags.push('zero_fare');

  const fare = typeof attributes.fare === 'number' ? attributes.fare : null;
  const alternates = ['alt_fare1', 'alt_fare2', 'alt_fare3', 'alt_fare4']
    .map((field) => attributes[field])
    .filter((value): value is number => typeof value === 'number');
  if (fare !== null && alternates.some((value) => value !== fare)) flags.push('alternate_fare_disagrees');

  if (attributes.noofvehs === 0) flags.push('vehicle_count_unobserved');

  if (typeof attributes.category === 'string' && /distactance/i.test(attributes.category)) {
    flags.push('category_typo');
  }
  for (const field of ['originmuni', 'destmuni']) {
    const value = attributes[field];
    if (typeof value === 'string' && /cityr/i.test(value)) flags.push('municipality_typo');
  }

  // Compare the surveyed distance with the observed trace. A trace far shorter
  // than the reported distance is a property of the record, not a judgement
  // about the route, so it is flagged rather than corrected.
  const surveyedKm = typeof attributes.routelengt === 'number' ? attributes.routelengt : null;
  if (surveyedKm !== null && surveyedKm > 0 && lengthM > 0) {
    const ratio = lengthM / 1000 / surveyedKm;
    if (ratio < 0.5) flags.push('geometry_undercounts_distance');
    if (ratio > 2) flags.push('distance_undercounts_geometry');
  }

  return {
    pathCount: parts.length,
    pointCount,
    lengthM: Math.round(lengthM * 1000) / 1000,
    start,
    end,
    blankFields,
    qualityFlags: flags,
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function readFlags(argv: readonly string[]): { rebuild: boolean } {
  return { rebuild: argv.includes('--rebuild') };
}

async function main(): Promise<void> {
  const flags = readFlags(process.argv.slice(2));
  const generatedAt = new Date().toISOString();
  const importRunId = `staging-${generatedAt.replace(/[-:.]/g, '').slice(0, 15)}Z`;
  const gates: Gate[] = [];
  const issues: string[] = [];

  const gate = (id: string, name: string, status: GateStatus, detail: string, samples?: unknown[]): void => {
    gates.push(samples ? { id, name, status, detail, samples } : { id, name, status, detail });
  };

  // --- 1. Archive integrity -------------------------------------------------
  const checksumText = await readFile(path.join(ARCHIVE_DIR, CHECKSUM_FILE), 'utf8');
  const expected = new Map<string, string>();
  for (const line of checksumText.split('\n')) {
    const match = /^([0-9a-f]{64}) {2}(.+)$/.exec(line.trim());
    if (match && match[1] && match[2]) expected.set(match[2], match[1]);
  }
  const drift: string[] = [];
  for (const [file, hash] of expected) {
    const actual = sha256(await readFile(path.join(ARCHIVE_DIR, file)));
    if (actual !== hash) drift.push(`${file}: ${actual} != ${hash}`);
  }
  gate(
    'G1',
    'Archive checksums match CHECKSUMS.sha256',
    drift.length === 0 && expected.size > 0 ? 'pass' : 'fail',
    drift.length === 0
      ? `${expected.size} archived files verified; archive digest ${sha256(checksumText)}`
      : `${drift.length} file(s) drifted`,
    drift.length ? drift : undefined,
  );

  // --- 2. Load ------------------------------------------------------------
  const manifest = JSON.parse(await readFile(MANIFEST_PATH, 'utf8')) as SurveyManifest;
  const native = JSON.parse(await readFile(path.join(ARCHIVE_DIR, ARCHIVE_FILES.native), 'utf8')) as EsriResponse;
  const geojson = JSON.parse(await readFile(path.join(ARCHIVE_DIR, ARCHIVE_FILES.geojson), 'utf8')) as GeoJsonCollection;
  const countResponse = JSON.parse(await readFile(path.join(ARCHIVE_DIR, ARCHIVE_FILES.count), 'utf8')) as { count?: number };

  const sourceFields = manifest.fieldManifest.map((field) => field.name);
  const features = native.features;
  const geoFeatures = geojson.features;

  // --- 3. Payload agreement ------------------------------------------------
  const countAgrees =
    countResponse.count === features.length &&
    geoFeatures.length === features.length &&
    manifest.observations.featureCount === features.length;
  gate(
    'G2',
    'Count query, native payload, GeoJSON payload and manifest agree',
    countAgrees ? 'pass' : 'fail',
    `count=${String(countResponse.count)} native=${features.length} geojson=${geoFeatures.length} manifest=${manifest.observations.featureCount}`,
  );

  const geoByFid = new Map<number, GeoJsonFeature>();
  for (const feature of geoFeatures) {
    const fid = typeof feature.id === 'number' ? feature.id : Number(feature.id);
    if (Number.isFinite(fid)) geoByFid.set(fid, feature);
  }
  const fids = features.map((feature) => Number(feature.attributes.fid));
  const missingGeometry = fids.filter((fid) => !geoByFid.has(fid));
  gate(
    'G3',
    'Every observation has a WGS84 geometry companion',
    missingGeometry.length === 0 ? 'pass' : 'fail',
    missingGeometry.length === 0
      ? `${fids.length} fids matched between the native extract and the GeoJSON export`
      : `${missingGeometry.length} fids without geometry`,
    missingGeometry.length ? missingGeometry.slice(0, 10) : undefined,
  );

  // The two payloads carry the same 50 attributes, so they can be cross-checked.
  const attributeMismatches: string[] = [];
  for (const feature of features) {
    const fid = Number(feature.attributes.fid);
    const companion = geoByFid.get(fid);
    if (!companion) continue;
    for (const field of sourceFields) {
      const left = feature.attributes[field];
      const right = companion.properties[field];
      if (left !== right) {
        attributeMismatches.push(`fid ${fid} ${field}: native=${JSON.stringify(left)} geojson=${JSON.stringify(right)}`);
      }
    }
  }
  gate(
    'G4',
    'Attributes identical in both payloads (50 fields x 661 records)',
    attributeMismatches.length === 0 ? 'pass' : 'fail',
    attributeMismatches.length === 0
      ? `${sourceFields.length * features.length} attribute values compared, 0 differences`
      : `${attributeMismatches.length} differences`,
    attributeMismatches.slice(0, 10),
  );

  // --- 4. Schema parity ----------------------------------------------------
  const schemaSql = await readFile(SCHEMA_PATH, 'utf8');
  const runColumns = parseColumns(schemaSql, 'survey_run');
  const sourceColumns = parseColumns(schemaSql, 'survey_source');
  const unmappedFields = sourceFields.filter((field) => !runColumns.includes(columnForField(field)));
  gate(
    'G5',
    'Every source attribute has a staging column',
    unmappedFields.length === 0 ? 'pass' : 'fail',
    `${sourceFields.length - unmappedFields.length}/${sourceFields.length} source fields mapped; survey_run has ${runColumns.length} columns, survey_source has ${sourceColumns.length}`,
    unmappedFields.length ? unmappedFields : undefined,
  );

  const migrationSql = await readFile(path.join(repoRoot, PG_MIGRATION), 'utf8');
  const pgRunColumns = parseColumns(
    // Strip PostGIS/array types the cheap regex does not need to understand.
    migrationSql.replace(/geometry\([^)]*\)/gi, 'text').replace(/numeric\(\s*\d+\s*,\s*\d+\s*\)/gi, 'real'),
    'survey_run',
  );
  // geom_geojson is the SQLite stand-in for PostGIS geom; everything else must
  // line up name for name.
  const pgMapped = pgRunColumns.map((column) => (column === 'geom' ? 'geom_geojson' : column));
  const schemaDrift = [
    ...pgMapped.filter((column) => !runColumns.includes(column)),
    ...runColumns.filter((column) => !pgMapped.includes(column)),
  ];
  gate(
    'G6',
    'SQLite mirror and Postgres migration declare the same survey_run columns',
    schemaDrift.length === 0 ? 'pass' : 'warn',
    schemaDrift.length === 0
      ? `${runColumns.length} columns identical in both dialects (geom <-> geom_geojson aside)`
      : `${schemaDrift.length} column(s) differ`,
    schemaDrift.length ? schemaDrift : undefined,
  );

  // --- 5. Build the staging database --------------------------------------
  await mkdir(STAGING_DIR, { recursive: true });
  const dbExists = await stat(DB_PATH).then(
    () => true,
    () => false,
  );
  if (dbExists && !flags.rebuild) {
    throw new Error(
      `${path.relative(repoRoot, DB_PATH)} already exists. The staging database is rebuilt from the\n` +
        'archive; pass --rebuild to replace it (no unique data lives in it).',
    );
  }

  const db = new DatabaseSync(DB_PATH);
  db.exec('pragma foreign_keys = on;');
  db.exec(schemaSql);

  const insertSource = db.prepare(
    `insert into survey_source (${sourceColumns.join(', ')}) values (${sourceColumns.map(() => '?').join(', ')})`,
  );
  const insertRun = db.prepare(
    `insert into survey_run (${runColumns.join(', ')}) values (${runColumns.map(() => '?').join(', ')})`,
  );

  const valueProfile = buildValueProfile(features, sourceFields);

  const sourceValues: Record<string, unknown> = {
    id: SOURCE_ID,
    title: manifest.source.layerName ?? SOURCE_ID,
    publisher: manifest.source.publisher,
    service_url: manifest.source.layerUrl.split('/rest/')[0] ?? manifest.source.layerUrl,
    layer_url: manifest.source.layerUrl,
    layer_id: manifest.source.layerId,
    geometry_type: manifest.source.geometryType ?? 'esriGeometryPolyline',
    native_srid: manifest.source.nativeSrid ?? 102100,
    licence: manifest.source.licence,
    licence_url: null,
    access_notes: manifest.source.accessInformation || null,
    archive_dir: path.relative(repoRoot, ARCHIVE_DIR).split(path.sep).join('/'),
    archive_sha256: sha256(checksumText),
    archive_bytes: manifest.artifacts.reduce((total, artifact) => total + artifact.bytes, 0),
    retrieved_at: manifest.retrievedAt,
    retrieved_by: 'services/api/src/scripts/archive-csir-survey.ts',
    declared_feature_count: countResponse.count ?? null,
    observed_feature_count: manifest.observations.featureCount,
    declared_max_record_count: manifest.source.declaredMaxRecordCount,
    service_version: manifest.source.serviceVersion === null ? null : String(manifest.source.serviceVersion),
    survey_date_min: manifest.observations.surveyDateMin,
    survey_date_max: manifest.observations.surveyDateMax,
    field_manifest: JSON.stringify(manifest.fieldManifest),
    value_profile: JSON.stringify(valueProfile),
    caveats: JSON.stringify(manifest.caveats),
    created_at: generatedAt,
  };

  const missingSourceValues = sourceColumns.filter((column) => !(column in sourceValues));
  if (missingSourceValues.length > 0) {
    throw new Error(`survey_source columns without a value: ${missingSourceValues.join(', ')}`);
  }

  db.exec('begin');
  try {
    insertSource.run(...sourceColumns.map((column) => toBinding(sourceValues[column])));

    for (const feature of features) {
      const fid = Number(feature.attributes.fid);
      const companion = geoByFid.get(fid);
      if (!companion) throw new Error(`no geometry for fid ${fid}`);
      const parts = geometryParts(companion.geometry);
      const measurements = measureObservation(feature.attributes, parts, sourceFields);

      const values: Record<string, unknown> = {
        id: `${SOURCE_ID}:fid-${fid}`,
        source_id: SOURCE_ID,
        source_fid: fid,
        geom_geojson: JSON.stringify(companion.geometry),
        derived_geom_path_count: measurements.pathCount,
        derived_geom_point_count: measurements.pointCount,
        derived_geom_length_m: measurements.lengthM,
        derived_geom_start_lon: measurements.start?.[0] ?? null,
        derived_geom_start_lat: measurements.start?.[1] ?? null,
        derived_geom_end_lon: measurements.end?.[0] ?? null,
        derived_geom_end_lat: measurements.end?.[1] ?? null,
        blank_fields: JSON.stringify(measurements.blankFields),
        quality_flags: JSON.stringify(measurements.qualityFlags),
        raw_record: JSON.stringify(feature),
        import_run_id: importRunId,
        imported_at: generatedAt,
      };

      for (const field of sourceFields) {
        const column = columnForField(field);
        const value = feature.attributes[field];
        values[column] = field === 'surveydate' ? (isNullish(value) ? null : new Date(Number(value)).toISOString()) : (value ?? null);
      }

      const missing = runColumns.filter((column) => !(column in values));
      if (missing.length > 0) throw new Error(`survey_run columns without a value: ${missing.join(', ')}`);

      insertRun.run(...runColumns.map((column) => toBinding(values[column])));
    }
    db.exec('commit');
  } catch (error) {
    db.exec('rollback');
    throw error;
  }

  // --- 6. Validate what landed --------------------------------------------
  const stagedRuns = Number((db.prepare('select count(*) as n from survey_run').get() as { n: number }).n);
  const stagedSources = Number((db.prepare('select count(*) as n from survey_source').get() as { n: number }).n);
  gate(
    'G7',
    'Row counts match the archive',
    stagedRuns === features.length && stagedSources === 1 ? 'pass' : 'fail',
    `survey_source=${stagedSources} survey_run=${stagedRuns} archive=${features.length}`,
  );

  const orphans = db
    .prepare(
      'select count(*) as n from survey_run r left join survey_source s on s.id = r.source_id where s.id is null',
    )
    .get() as { n: number };
  gate(
    'G8',
    'Foreign key: every run belongs to an archived source',
    Number(orphans.n) === 0 ? 'pass' : 'fail',
    `${Number(orphans.n)} orphan(s)`,
  );

  const duplicateTracks = db
    .prepare('select trackid, count(*) as n from survey_run group by trackid having n > 1')
    .all() as Array<{ trackid: number; n: number }>;
  const duplicateShapenos = db
    .prepare('select shapeno, count(*) as n from survey_run group by shapeno having n > 1')
    .all() as Array<{ shapeno: string; n: number }>;
  gate(
    'G9',
    'Observation identity is unique (fid, trackid, shapeno)',
    duplicateTracks.length === 0 && duplicateShapenos.length === 0 ? 'pass' : 'fail',
    `${duplicateTracks.length} duplicate trackid(s), ${duplicateShapenos.length} duplicate shapeno(s)`,
    [...duplicateTracks.slice(0, 5), ...duplicateShapenos.slice(0, 5)],
  );

  // Round-trip: re-read every row and compare it to the source record it came from.
  const stored = db.prepare('select * from survey_run order by source_fid').all() as Array<Record<string, unknown>>;
  const roundTrip: string[] = [];
  for (const row of stored) {
    const fid = Number(row.source_fid);
    const feature = features.find((candidate) => Number(candidate.attributes.fid) === fid);
    if (!feature) {
      roundTrip.push(`fid ${fid}: no source feature`);
      continue;
    }
    for (const field of sourceFields) {
      const column = columnForField(field);
      const left = row[column];
      const right = feature.attributes[field];
      if (field === 'surveydate') {
        if (new Date(String(left)).getTime() !== Number(right)) {
          roundTrip.push(`fid ${fid} surveydate: ${String(left)} != ${String(right)}`);
        }
        continue;
      }
      if (left !== right) {
        roundTrip.push(`fid ${fid} ${column}: staged=${JSON.stringify(left)} source=${JSON.stringify(right)}`);
      }
    }
    const companion = geoByFid.get(fid);
    if (JSON.stringify(JSON.parse(String(row.geom_geojson))) !== JSON.stringify(companion?.geometry ?? null)) {
      roundTrip.push(`fid ${fid} geometry: staged copy differs from the archived GeoJSON`);
    }
    if (JSON.stringify(JSON.parse(String(row.raw_record))) !== JSON.stringify(feature)) {
      roundTrip.push(`fid ${fid} raw_record: differs from the archived feature`);
    }
  }
  gate(
    'G10',
    'Round-trip: staged values equal the archived source values',
    roundTrip.length === 0 ? 'pass' : 'fail',
    roundTrip.length === 0
      ? `${stored.length} rows x ${sourceFields.length + 2} values compared, 0 differences`
      : `${roundTrip.length} difference(s)`,
    roundTrip.slice(0, 10),
  );

  const missingGeom = db.prepare("select count(*) as n from survey_run where geom_geojson is null or geom_geojson = ''").get() as {
    n: number;
  };
  gate(
    'G11',
    'Every run carries geometry',
    Number(missingGeom.n) === 0 ? 'pass' : 'fail',
    `${Number(missingGeom.n)} row(s) without geometry`,
  );

  // Association integrity: one name per assoc_id, one association per route_id.
  const assocNameConflicts = db
    .prepare(
      `select assoc_id, count(distinct assocname) as names from survey_run
       where assoc_id is not null group by assoc_id having names > 1`,
    )
    .all() as Array<{ assoc_id: number; names: number }>;
  gate(
    'G12',
    'assoc_id maps to exactly one assocname',
    assocNameConflicts.length === 0 ? 'pass' : 'fail',
    `${assocNameConflicts.length} conflicting association id(s)`,
    assocNameConflicts.slice(0, 5),
  );

  const routeAssocConflicts = db
    .prepare(
      `select route_id, count(distinct assoc_id) as assocs from survey_run
       where assoc_id is not null group by route_id having assocs > 1`,
    )
    .all() as Array<{ route_id: string; assocs: number }>;
  gate(
    'G13',
    'Each surveyed route_id belongs to one association',
    routeAssocConflicts.length === 0 ? 'pass' : 'warn',
    `${routeAssocConflicts.length} route_id(s) spread across associations`,
    routeAssocConflicts.slice(0, 5),
  );

  const prefixMismatch = db
    .prepare(`select count(*) as n from survey_run where shapeno not like route_id || '%'`)
    .get() as { n: number };
  const routeIdLengths = db
    .prepare('select length(route_id) as length, count(distinct route_id) as ids from survey_run group by length order by length')
    .all() as Array<{ length: number; ids: number }>;
  gate(
    'G14',
    'SHAPENO begins with ROUTE_ID',
    Number(prefixMismatch.n) === 0 ? 'pass' : 'warn',
    `${Number(prefixMismatch.n)} of ${stagedRuns} record(s) disagree; route_id lengths ${routeIdLengths
      .map((entry) => `${entry.length} chars x ${entry.ids} ids`)
      .join(', ')}`,
  );

  // Geometry vs declared survey distance: a measurement comparison, reported not fixed.
  const lengthAgreement = db
    .prepare(
      `select
         min(derived_geom_length_m / (routelengt * 1000.0)) as min,
         max(derived_geom_length_m / (routelengt * 1000.0)) as max,
         count(*) as n,
         sum(case when derived_geom_length_m < routelengt * 500 then 1 else 0 end) as under
       from survey_run where routelengt is not null and routelengt > 0 and derived_geom_length_m > 0`,
    )
    .get() as { min: number; max: number; n: number; under: number };
  gate(
    'G15',
    'Trace length vs surveyed distance is consistent enough to use',
    Number(lengthAgreement.under) === 0 ? 'pass' : 'warn',
    `${Number(lengthAgreement.under)} of ${Number(lengthAgreement.n)} traces cover less than half the surveyed distance; ratio ${Number(lengthAgreement.min).toFixed(2)}..${Number(lengthAgreement.max).toFixed(2)}`,
  );

  // WGS84 companion vs native paths (proves the 6dp re-projection belongs to the record).
  let maxTransformError = 0;
  let transformSamples = 0;
  for (const feature of features) {
    const fid = Number(feature.attributes.fid);
    const companion = geoByFid.get(fid);
    const paths = feature.geometry?.paths ?? [];
    if (!companion || paths.length === 0) continue;
    const parts = geometryParts(companion.geometry);
    const nativeFirst = paths[0]?.[0];
    const nativeLast = paths[paths.length - 1];
    const nativeLastPoint = nativeLast?.[nativeLast.length - 1];
    const geoFirst = parts[0]?.[0];
    const geoLastPart = parts[parts.length - 1];
    const geoLast = geoLastPart?.[geoLastPart.length - 1];
    if (!nativeFirst || !nativeLastPoint || !geoFirst || !geoLast) continue;
    const projectedStart = inverseMercator(nativeFirst[0] ?? 0, nativeFirst[1] ?? 0);
    const projectedEnd = inverseMercator(nativeLastPoint[0] ?? 0, nativeLastPoint[1] ?? 0);
    const startError = haversineM(projectedStart, [geoFirst[0] ?? 0, geoFirst[1] ?? 0]);
    const endError = haversineM(projectedEnd, [geoLast[0] ?? 0, geoLast[1] ?? 0]);
    maxTransformError = Math.max(maxTransformError, startError, endError);
    transformSamples += 1;
  }
  gate(
    'G16',
    'GeoJSON geometry is the re-projection of the native paths',
    maxTransformError < 1 ? 'pass' : 'warn',
    `${transformSamples} records checked; worst endpoint deviation ${maxTransformError.toFixed(3)} m (full-precision re-projection, so ~0 is expected)`,
  );

  // --- 7. Cross-record observations (reported, never resolved) -------------
  // Identity columns (fid, trackid, shapeno, shapefile, shpname) are excluded
  // from these groupings: every observation has unique ones, so grouping on
  // them can never find a repeat.
  const duplicateServiceBuckets = db
    .prepare(
      `select count(*) as groups, sum(n) as rows from (
         select count(*) as n from survey_run
         group by route_id, routeleg, originname, destname, originpnt, destpnt, fare, surveydate
         having count(*) > 1)`,
    )
    .get() as { groups: number | null; rows: number | null };

  // The same service signature ignoring the survey date: the measure used in the
  // Phase 0 findings, so the two reports can be reconciled.
  const repeatSignatures = db
    .prepare(
      `select count(*) as groups, sum(n) as rows from (
         select count(*) as n from survey_run
         group by route_id, routeleg, originname, destname, fare, routelengt, assoc_id
         having count(*) > 1)`,
    )
    .get() as { groups: number | null; rows: number | null };

  const duplicateAttributes = db
    .prepare(
      `select count(*) as groups, sum(n) as rows from (
         select count(*) as n from survey_run
         group by regionname, region_id, assoc_id, assocname, route_id, surveydate, dayofweek,
                  originname, originpnt, origintype, destname, destpnt, desttype, vianame, trnsferpnt,
                  originmuni, destmuni, assocroute, noassoc, noofvehs, noofseats, period, routeleg,
                  fare, alt_fare1, alt_fare2, alt_fare3, alt_fare4, routelengt, category, matchid,
                  spo_featur, spo_sp_nm, spo_mp_nm, spo_mn_nm, spo_dc_nm, spo_label,
                  spd_featur, spd_sp_nm, spd_mp_nm, spd_mn_nm, spd_dc_nm, spd_label,
                  shape_leng, shape__length
         having count(*) > 1)`,
    )
    .get() as { groups: number | null; rows: number | null };

  const byBucket = db
    .prepare(
      `select route_id, routeleg, count(*) as tracks from survey_run group by route_id, routeleg`,
    )
    .all() as Array<{ route_id: string; routeleg: number; tracks: number }>;
  const tracksPerBucket = new Map<number, number>();
  for (const bucket of byBucket) tracksPerBucket.set(bucket.tracks, (tracksPerBucket.get(bucket.tracks) ?? 0) + 1);

  const byDate = db
    .prepare('select substr(surveydate, 1, 10) as date, count(*) as n from survey_run group by date order by date')
    .all() as Array<{ date: string; n: number }>;
  const byLeg = db.prepare('select routeleg, count(*) as n from survey_run group by routeleg order by routeleg').all() as Array<{
    routeleg: number;
    n: number;
  }>;
  const byPeriod = db.prepare('select period, count(*) as n from survey_run group by period order by period').all() as Array<{
    period: number;
    n: number;
  }>;
  const byCategory = db
    .prepare('select category, count(*) as n from survey_run group by category order by n desc')
    .all() as Array<{ category: string; n: number }>;
  const byMuni = db
    .prepare(
      `select originmuni as muni, count(*) as n from survey_run group by originmuni order by n desc`,
    )
    .all() as Array<{ muni: string; n: number }>;
  const fareStats = db
    .prepare(
      `select count(distinct fare) as distinctFares, min(fare) as min, max(fare) as max,
              sum(case when fare = 0 then 1 else 0 end) as zero,
              sum(case when fare is null then 1 else 0 end) as nulls from survey_run`,
    )
    .get() as { distinctFares: number; min: number; max: number; zero: number; nulls: number };
  const altFareDisagreement = db
    .prepare("select count(*) as n from survey_run where quality_flags like '%alternate_fare_disagrees%'")
    .get() as { n: number };
  const routeCount = db.prepare('select count(distinct route_id) as n from survey_run').get() as { n: number };
  const assocCount = db.prepare('select count(distinct assoc_id) as n from survey_run').get() as { n: number };
  // Unordered pair count per route_id: a plain out/return route yields 1, so
  // anything above 1 means one route_id covers unrelated corridors.
  const routeMultiPair = db
    .prepare(
      `select route_id,
              count(distinct case when originname <= destname
                                  then originname || '||' || destname
                                  else destname || '||' || originname end) as pairs
         from survey_run group by route_id having pairs > 1 order by pairs desc, route_id`,
    )
    .all() as Array<{ route_id: string; pairs: number }>;
  const transferPointRows = db
    .prepare("select count(*) as n from survey_run where trnsferpnt is not null and trim(trnsferpnt) <> ''")
    .get() as { n: number };
  const viaRows = db
    .prepare("select count(*) as n from survey_run where vianame is not null and trim(vianame) <> ''")
    .get() as { n: number };

  const flagSummary = db
    .prepare('select quality_flags from survey_run')
    .all() as Array<{ quality_flags: string }>;
  const flagCounts = new Map<string, number>();
  for (const row of flagSummary) {
    for (const flag of JSON.parse(row.quality_flags) as string[]) {
      flagCounts.set(flag, (flagCounts.get(flag) ?? 0) + 1);
    }
  }

  // --- 8. Field coverage ---------------------------------------------------
  const fieldCoverage = sourceFields.map((field) => {
    const column = columnForField(field);
    const sourceNonNull = features.filter((feature) => !isNullish(feature.attributes[field])).length;
    const sourceBlank = features.filter((feature) => isBlankString(feature.attributes[field])).length;
    const stagedNonNull = Number(
      (db.prepare(`select count(${column}) as n from survey_run`).get() as { n: number }).n,
    );
    const distinct = Number(
      (db.prepare(`select count(distinct ${column}) as n from survey_run`).get() as { n: number }).n,
    );
    return { field, column, sourceNonNull, sourceBlank, stagedNonNull, distinct };
  });
  const coverageMismatch = fieldCoverage.filter((field) => field.sourceNonNull !== field.stagedNonNull);
  gate(
    'G17',
    'Per-field non-null counts survive the import',
    coverageMismatch.length === 0 ? 'pass' : 'fail',
    `${fieldCoverage.length - coverageMismatch.length}/${fieldCoverage.length} fields identical`,
    coverageMismatch,
  );

  // --- 9. Report -----------------------------------------------------------
  const failures = gates.filter((entry) => entry.status === 'fail');
  const warnings = gates.filter((entry) => entry.status === 'warn');
  for (const failure of failures) issues.push(`GATE ${failure.id} failed: ${failure.name} - ${failure.detail}`);
  for (const warning of warnings) issues.push(`GATE ${warning.id} warning: ${warning.name} - ${warning.detail}`);
  issues.push(
    'routeleg is a survey grouping code, not a direction flag; direction is deliberately not modelled here.',
    'No place resolution, rank assignment, edge generation or operational status is present in the staging layer.',
    'The staging database is offline and regenerable; it is not a production table and nothing was applied to Supabase.',
  );

  const report = {
    generatedAt,
    phase: 'Phase 1 - observation layer',
    importRunId,
    source: {
      sourceId: SOURCE_ID,
      archiveDir: path.relative(repoRoot, ARCHIVE_DIR).split(path.sep).join('/'),
      archiveSha256: sha256(checksumText),
      manifest: path.relative(repoRoot, MANIFEST_PATH).split(path.sep).join('/'),
      retrievedAt: manifest.retrievedAt,
      layerUrl: manifest.source.layerUrl,
      surveyWindow: { from: manifest.observations.surveyDateMin, to: manifest.observations.surveyDateMax },
      surveyDays: byDate.length,
      caveats: manifest.caveats,
    },
    staging: {
      engine: `node:sqlite (${process.version})`,
      database: path.relative(repoRoot, DB_PATH).split(path.sep).join('/'),
      schema: path.relative(repoRoot, SCHEMA_PATH).split(path.sep).join('/'),
      tables: { survey_source: stagedSources, survey_run: stagedRuns },
      columns: { survey_source: sourceColumns.length, survey_run: runColumns.length },
      postgresMigration: PG_MIGRATION,
      postgresMigrationApplied: false,
      rebuilt: flags.rebuild && dbExists,
      note: 'Offline staging only. The Postgres migration is a proposal and has not been applied anywhere.',
    },
    counts: {
      archiveFeatures: features.length,
      attributeFields: sourceFields.length,
      stagedRuns,
      routeIds: Number(routeCount.n),
      associations: Number(assocCount.n),
      routeLegBuckets: byBucket.length,
      tracksPerBucket: Object.fromEntries([...tracksPerBucket.entries()].sort((a, b) => a[0] - b[0])),
      bySurveyDate: byDate,
      byRouteleg: byLeg,
      byPeriod: byPeriod,
      byCategory: byCategory,
      byOriginMunicipality: byMuni,
      rowsWithTransferPoint: Number(transferPointRows.n),
      rowsWithVia: Number(viaRows.n),
    },
    qualityFlags: Object.fromEntries([...flagCounts.entries()].sort((a, b) => b[1] - a[1])),
    fieldCoverage,
    dataQuality: {
      duplicateServiceBuckets: {
        groups: Number(duplicateServiceBuckets.groups ?? 0),
        rows: Number(duplicateServiceBuckets.rows ?? 0),
        interpretation:
          'Same route_id + routeleg + endpoints + fare + date, different trackid. Repeated runs of one service, not yet merged.',
      },
      duplicateAttributeSignatures: {
        groups: Number(duplicateAttributes.groups ?? 0),
        rows: Number(duplicateAttributes.rows ?? 0),
        interpretation:
          'Every attribute identical apart from fid/trackid/shapeno/shapefile/shpname. Kept as separate observations; deduplication is a later decision.',
      },
      sameServiceIgnoringSurveyDate: {
        groups: Number(repeatSignatures.groups ?? 0),
        rows: Number(repeatSignatures.rows ?? 0),
        interpretation:
          'Same route_id + routeleg + endpoints + fare + surveyed length + association, whatever the survey day. This is the duplicate measure quoted in the Phase 0 findings.',
      },
      routeIdsCoveringSeveralCorridors: {
        count: routeMultiPair.length,
        rows: routeMultiPair,
        interpretation:
          'One route_id covering more than one unordered corridor. Normal out/return routes count as one corridor, so these are the ids that lump distinct services together.',
      },
      routeIdLengths,
      shapenoPrefixMismatches: Number(prefixMismatch.n),
      interpretationOfShapenoMismatches:
        'All six are CR207/CR208/CR209, which carry 5-character route ids while every other route id has 6. The survey codes are internally inconsistent; nothing is renamed here.',
      fares: {
        distinct: Number(fareStats.distinctFares),
        min: Number(fareStats.min),
        max: Number(fareStats.max),
        zeroFareRows: Number(fareStats.zero),
        nullFareRows: Number(fareStats.nulls),
        rowsWhereAnAlternateFareDiffers: Number(altFareDisagreement.n),
      },
      geometry: {
        recordsWithGeometry: stagedRuns,
        multipartRecords: Number(flagCounts.get('geometry_multipart') ?? 0),
        totalPoints: manifest.observations.geometryPointCount,
        traceVsSurveyedDistanceRatio: {
          min: Number(lengthAgreement.min),
          max: Number(lengthAgreement.max),
          underHalf: Number(lengthAgreement.under),
        },
        wgs84VsNativeMaxDeviationM: Math.round(maxTransformError * 1000) / 1000,
      },
      blanks: {
        vianame: fieldCoverage.find((field) => field.field === 'vianame')?.sourceBlank ?? 0,
        trnsferpnt: fieldCoverage.find((field) => field.field === 'trnsferpnt')?.sourceBlank ?? 0,
        note: 'Blank strings are preserved verbatim, not converted to null.',
      },
    },
    gates,
    summary: {
      gates: gates.length,
      passed: gates.filter((entry) => entry.status === 'pass').length,
      warned: warnings.length,
      failed: failures.length,
      verdict: failures.length === 0 ? 'pass' : 'fail',
    },
    issues,
  };

  await writeFile(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  // --- 10. Console summary -------------------------------------------------
  console.log(`Source     : ${SOURCE_ID} (${manifest.observations.featureCount} archived observations)`);
  console.log(`Archive    : ${path.relative(repoRoot, ARCHIVE_DIR)}  digest ${sha256(checksumText)}`);
  console.log(`Staging db : ${path.relative(repoRoot, DB_PATH)}`);
  console.log(`Report     : ${path.relative(repoRoot, REPORT_PATH)}`);
  console.log('');
  console.log(`survey_source ${stagedSources} row | survey_run ${stagedRuns} rows | ${runColumns.length} columns`);
  console.log(
    `route_ids ${String(routeCount.n)} | associations ${String(assocCount.n)} | survey days ${byDate.length} | buckets ${byBucket.length}`,
  );
  console.log('');
  for (const entry of gates) {
    const mark = entry.status === 'pass' ? 'PASS' : entry.status === 'warn' ? 'WARN' : 'FAIL';
    console.log(`  ${mark} ${entry.id.padEnd(3)} ${entry.name}`);
    console.log(`         ${entry.detail}`);
  }
  console.log('');
  console.log(`Verdict: ${report.summary.verdict} (${report.summary.passed}/${report.summary.gates} gates passed, ${warnings.length} warnings, ${failures.length} failures)`);
  if (failures.length > 0) process.exitCode = 1;
}

/** SQLite only binds null, number, bigint, string and Uint8Array. */
function toBinding(value: unknown): null | number | string | bigint | Uint8Array {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' || typeof value === 'bigint') return value;
  if (value instanceof Uint8Array) return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  throw new Error(`cannot bind value of type ${typeof value}: ${JSON.stringify(value)}`);
}

/** Observed value domains per field, stored with the source so a later change is visible. */
function buildValueProfile(
  features: readonly EsriFeature[],
  sourceFields: readonly string[],
): Record<string, { type: string; distinct: number; nulls: number; blanks: number; values?: unknown[]; min?: number; max?: number }> {
  const profile: Record<string, { type: string; distinct: number; nulls: number; blanks: number; values?: unknown[]; min?: number; max?: number }> = {};
  for (const field of sourceFields) {
    const raw = features.map((feature) => feature.attributes[field]);
    const present = raw.filter((value) => !isNullish(value));
    const distinctValues = [...new Set(present.map((value) => JSON.stringify(value)))].sort();
    const entry: { type: string; distinct: number; nulls: number; blanks: number; values?: unknown[]; min?: number; max?: number } = {
      type: present.length > 0 ? typeof present[0] : 'null',
      distinct: distinctValues.length,
      nulls: raw.length - present.length,
      blanks: present.filter((value) => isBlankString(value)).length,
    };
    if (distinctValues.length <= 20) {
      entry.values = distinctValues.map((value) => JSON.parse(value) as unknown);
    }
    const numbers = present.filter((value): value is number => typeof value === 'number');
    if (numbers.length === present.length && numbers.length > 0) {
      entry.min = Math.min(...numbers);
      entry.max = Math.max(...numbers);
    }
    profile[field] = entry;
  }
  return profile;
}

main().catch((error: unknown) => {
  console.error(`Staging import failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
