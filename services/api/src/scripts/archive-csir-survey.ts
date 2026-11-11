/**
 * Phase 0 - preserve the original CSIR taxi survey extract, immutably.
 *
 * The existing data/seed/ files are a *derived* artefact: they were built by
 * import-csir.ts from this same ArcGIS layer, and every modelling decision it
 * made (endpoint -> rank resolution, direction, splitting one survey route_id
 * into several pairs) is baked into them. Before that derivation is rebuilt,
 * the raw observations have to be pinned to disk so later phases can always be
 * re-derived and re-checked against the source instead of against a previous
 * guess.
 *
 * What it does
 *   1. Fetches the layer metadata, the portal item record, the feature count,
 *      and all 661 observations twice: once as native Esri JSON in the layer's
 *      own SRID (lossless, full precision) and once as WGS84 GeoJSON (the form
 *      PostGIS will store).
 *   2. Writes them, verbatim, into data/survey/raw/csir-tshwane-taxi-routes/.
 *   3. Writes CHECKSUMS.sha256 (sha256sum format) over those files and a
 *      manifest holding the source URL, retrieval timestamp, survey dates,
 *      counts, caveats and checksums.
 *
 * What it deliberately does NOT do
 *   - It does not touch data/seed/, Supabase, or any table.
 *   - It does not fix, filter, deduplicate, resolve or reorder anything. Blank
 *     strings, typos and duplicate rows are archived exactly as published.
 *   - It does not overwrite an existing archive: if CHECKSUMS.sha256 is already
 *     there, the run verifies instead of fetching, and fails on drift. Pass
 *     --force only to deliberately replace an archive that was never published.
 *
 * Usage (from the repo root)
 *   npm run archive:survey --workspace @hackathon26/api
 *   npm run archive:survey --workspace @hackathon26/api -- --verify
 *   npm run archive:survey --workspace @hackathon26/api -- --force
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

export const SOURCE_ID = 'csir-tshwane-taxi-routes';
export const SERVICE_ROOT =
  'https://pta-gis-2-web1.csir.co.za/server2/rest/services/Hosted/Tshwane_Taxi_Routes_shp/FeatureServer';
const LAYER_ID = 0;
const LAYER_URL = `${SERVICE_ROOT}/${LAYER_ID}`;

const ARCHIVE_DIR = path.join(repoRoot, 'data/survey/raw', SOURCE_ID);
const CHECKSUM_FILE = 'CHECKSUMS.sha256';
const MANIFEST_PATH = path.join(repoRoot, 'data/survey/csir-survey-manifest.json');

/** Files are fetched in this order so the archive is reproducible. */
type Artifact = {
  file: string;
  url: string;
  /** Metadata responses are small; the observation payloads are not. */
  label: string;
};

const ARTIFACTS: readonly Artifact[] = [
  {
    file: 'service.json',
    url: `${SERVICE_ROOT}?f=json`,
    label: 'FeatureServer root metadata',
  },
  {
    file: `layer-${LAYER_ID}.json`,
    url: `${LAYER_URL}?f=json`,
    label: 'layer metadata (50 field definitions, extent, capabilities)',
  },
  {
    file: 'count.json',
    url: `${LAYER_URL}/query?where=1%3D1&returnCountOnly=true&f=json`,
    label: 'feature count',
  },
  {
    file: 'observations-native-3857.json',
    url:
      `${LAYER_URL}/query?where=1%3D1&outFields=*&returnGeometry=true` +
      '&outSR=102100&f=json&resultRecordCount=2000',
    label: 'all observations, native Web Mercator (102100), full precision geometry',
  },
  {
    file: 'observations-wgs84-4326.geojson',
    url:
      `${LAYER_URL}/query?where=1%3D1&outFields=*&returnGeometry=true` +
      '&outSR=4326&f=geojson&geometryPrecision=6',
    label: 'all observations, WGS84 GeoJSON - same 661 records, second coordinate system',
  },
];

const USER_AGENT = 'Hackathon26-TransitGuide/0.1 (survey archive; phase 0)';

// ---------------------------------------------------------------------------
// Source response shapes (only the parts this script reads)
// ---------------------------------------------------------------------------

type EsriField = { name: string; type: string; alias?: string; length?: number; nullable?: boolean };

type EsriLayerMetadata = {
  name?: string;
  geometryType?: string;
  maxRecordCount?: number;
  capabilities?: string;
  copyrightText?: string;
  description?: string;
  serviceDescription?: string;
  fields?: EsriField[];
  extent?: unknown;
  spatialReference?: { wkid?: number; latestWkid?: number };
};

type EsriServiceMetadata = {
  currentVersion?: number;
  capabilities?: string;
  maxRecordCount?: number;
  supportedExportFormats?: string;
  supportedQueryFormats?: string;
  serviceDescription?: string;
  copyrightText?: string;
  spatialReference?: { wkid?: number; latestWkid?: number };
  serviceItemId?: string;
  layers?: Array<{ id: number; name: string; geometryType: string }>;
};

type EsriFeature = {
  attributes: Record<string, unknown>;
  geometry?: { paths?: number[][][] };
};

type EsriQueryResponse = {
  features?: EsriFeature[];
  exceededTransferLimit?: boolean;
  spatialReference?: { wkid?: number; latestWkid?: number };
};

type GeoJsonFeature = {
  type: string;
  id?: number | string;
  properties?: Record<string, unknown>;
  geometry?: { type: string; coordinates: unknown } | null;
};

type GeoJsonCollection = { features?: GeoJsonFeature[] };

type PortalItem = {
  name?: string;
  title?: string;
  snippet?: string;
  summary?: string;
  description?: string;
  licenceInfo?: string;
  accessInformation?: string;
  culture?: string;
  guid?: string;
  created?: number;
  modified?: number;
  tags?: string[];
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

type Flags = { verify: boolean; force: boolean };

function readFlags(argv: readonly string[]): Flags {
  return {
    verify: argv.includes('--verify'),
    force: argv.includes('--force'),
  };
}

function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function isoDate(value: unknown): string {
  // SURVEYDATE arrives as epoch milliseconds at midnight UTC.
  return typeof value === 'number' ? new Date(value).toISOString().slice(0, 10) : 'unknown';
}

async function fetchText(url: string, label: string): Promise<string> {
  const response = await fetch(url, {
    headers: { 'user-agent': USER_AGENT, accept: 'application/json,application/geo+json' },
  });
  if (!response.ok) {
    throw new Error(`${label}: HTTP ${response.status} ${response.statusText} from ${url}`);
  }
  const text = await response.text();
  if (!text.trimStart().startsWith('{')) {
    throw new Error(`${label}: response was not JSON (first 120 chars: ${text.slice(0, 120)})`);
  }
  return text;
}

// ---------------------------------------------------------------------------
// Checksums
// ---------------------------------------------------------------------------

type ArtifactRecord = {
  file: string;
  label: string;
  requestUrl: string;
  bytes: number;
  sha256: string;
};

/** Reads an existing CHECKSUMS.sha256 into `{ file -> sha256 }`. */
async function readChecksumFile(dir: string): Promise<Map<string, string>> {
  const text = await readFile(path.join(dir, CHECKSUM_FILE), 'utf8');
  const out = new Map<string, string>();
  for (const line of text.split('\n')) {
    const match = /^([0-9a-f]{64}) {2}(.+)$/.exec(line.trim());
    if (match) {
      const [, hash, file] = match;
      if (hash && file) out.set(file, hash);
    }
  }
  return out;
}

async function verifyArchive(dir: string): Promise<{ ok: boolean; problems: string[]; archiveSha256: string }> {
  const expected = await readChecksumFile(dir);
  const problems: string[] = [];
  for (const [file, hash] of expected) {
    try {
      const actual = sha256(await readFile(path.join(dir, file)));
      if (actual !== hash) problems.push(`${file}: sha256 ${actual} != archived ${hash}`);
    } catch {
      problems.push(`${file}: missing from archive`);
    }
  }
  const checksumBytes = await readFile(path.join(dir, CHECKSUM_FILE));
  return { ok: problems.length === 0, problems, archiveSha256: sha256(checksumBytes) };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function summarize(
  native: EsriQueryResponse,
  geojson: GeoJsonCollection,
  fields: readonly EsriField[],
): Record<string, unknown> {
  const features = native.features ?? [];
  const dates = new Map<string, number>();
  let pointCount = 0;
  let multiPathFeatures = 0;
  const routeIds = new Set<string>();
  const trackIds: number[] = [];
  const associations = new Set<string>();

  for (const feature of features) {
    const attributes = feature.attributes;
    const paths = feature.geometry?.paths ?? [];
    if (paths.length > 1) multiPathFeatures += 1;
    for (const line of paths) pointCount += line.length;
    const date = isoDate(attributes.surveydate);
    dates.set(date, (dates.get(date) ?? 0) + 1);
    if (typeof attributes.route_id === 'string') routeIds.add(attributes.route_id);
    if (typeof attributes.trackid === 'number') trackIds.push(attributes.trackid);
    if (typeof attributes.assoc_id === 'number') associations.add(String(attributes.assoc_id));
  }

  const sortedDates = [...dates.keys()].sort();
  trackIds.sort((a, b) => a - b);

  return {
    featureCount: features.length,
    exceededTransferLimit: native.exceededTransferLimit ?? false,
    geojsonFeatureCount: (geojson.features ?? []).length,
    attributeFieldCount: fields.length,
    geometryPointCount: pointCount,
    multiPathFeatures,
    routeIdCount: routeIds.size,
    associationCount: associations.size,
    trackIdMin: trackIds[0] ?? null,
    trackIdMax: trackIds[trackIds.length - 1] ?? null,
    surveyDateMin: sortedDates[0] ?? null,
    surveyDateMax: sortedDates[sortedDates.length - 1] ?? null,
    surveyDates: sortedDates.map((date) => ({ date, observations: dates.get(date) ?? 0 })),
  };
}

async function main(): Promise<void> {
  const flags = readFlags(process.argv.slice(2));
  const retrievedAt = new Date().toISOString();

  await mkdir(path.dirname(ARCHIVE_DIR), { recursive: true });

  const archiveExists = await stat(path.join(ARCHIVE_DIR, CHECKSUM_FILE)).then(
    () => true,
    () => false,
  );

  // --- Verify-only, or refuse to overwrite published observations ----------
  if (archiveExists && (flags.verify || !flags.force)) {
    const result = await verifyArchive(ARCHIVE_DIR);
    console.log(`Archive: ${path.relative(repoRoot, ARCHIVE_DIR)}`);
    console.log(`Archive digest (sha256 of ${CHECKSUM_FILE}): ${result.archiveSha256}`);
    if (result.ok) {
      console.log(`Checksums verified: every archived file matches ${CHECKSUM_FILE}.`);
      console.log('Immutable archive left untouched. Pass --force to re-fetch (this replaces it).');
      return;
    }
    console.error('Checksum drift detected:');
    for (const problem of result.problems) console.error(`  - ${problem}`);
    console.error(
      '\nThe archive is immutable. Move the existing directory aside and re-run if a\n' +
        'fresh extract really should replace it; do not edit files in place.',
    );
    process.exitCode = 1;
    return;
  }

  // --- Fetch ---------------------------------------------------------------
  console.log(`Fetching ${SOURCE_ID} from ${LAYER_URL}`);
  const artifacts: Artifact[] = [...ARTIFACTS];
  const texts: string[] = await Promise.all(
    ARTIFACTS.map((artifact) => fetchText(artifact.url, artifact.label)),
  );
  const payloadFor = (file: string): string => {
    const index = artifacts.findIndex((artifact) => artifact.file === file);
    return index >= 0 ? (texts[index] ?? '') : '';
  };

  const service = JSON.parse(payloadFor('service.json') || '{}') as EsriServiceMetadata;
  const layer = JSON.parse(payloadFor('layer-0.json') || '{}') as EsriLayerMetadata;
  const count = JSON.parse(payloadFor('count.json') || '{}') as { count?: number };
  const native = JSON.parse(payloadFor('observations-native-3857.json') || '{}') as EsriQueryResponse;
  const geojson = JSON.parse(payloadFor('observations-wgs84-4326.geojson') || '{}') as GeoJsonCollection;

  // The ArcGIS portal item (www.arcgis.com/sharing/rest/content/items/<id>) is
  // not anonymously readable for this service, so the service's own public
  // itemInfo resource is archived instead. That is the authoritative record for
  // the published layer and carries the licence/access fields.
  const itemId = service.serviceItemId;
  let portalItem: PortalItem = {};
  if (itemId) {
    const itemUrl = `${SERVICE_ROOT}/info/itemInfo?f=json`;
    const itemText = await fetchText(itemUrl, 'service itemInfo (licence, access notes)');
    portalItem = JSON.parse(itemText) as PortalItem;
    artifacts.push({ file: 'item-info.json', url: itemUrl, label: 'service itemInfo: licence, access notes, title' });
    texts.push(itemText);
  }

  // --- Refuse obviously broken extracts ------------------------------------
  const features = native.features ?? [];
  if (count.count !== undefined && count.count !== features.length) {
    throw new Error(`count query said ${count.count} features but the extract returned ${features.length}`);
  }
  if (features.length === 0) throw new Error('extract returned no features');
  if ((geojson.features ?? []).length !== features.length) {
    throw new Error(
      `GeoJSON export returned ${(geojson.features ?? []).length} features, native returned ${features.length}`,
    );
  }

  // --- Write, verbatim -----------------------------------------------------
  await mkdir(ARCHIVE_DIR, { recursive: true });
  const records: ArtifactRecord[] = [];
  for (const [index, artifact] of artifacts.entries()) {
    const text = texts[index] ?? '';
    // Exactly one trailing newline, LF, no reformatting of the payload.
    const payload = text.endsWith('\n') ? text : `${text}\n`;
    await writeFile(path.join(ARCHIVE_DIR, artifact.file), payload, 'utf8');
    records.push({
      file: artifact.file,
      label: artifact.label,
      requestUrl: artifact.url,
      bytes: Buffer.byteLength(payload, 'utf8'),
      sha256: sha256(payload),
    });
  }

  records.sort((a, b) => a.file.localeCompare(b.file));
  const checksumBody = records.map((record) => `${record.sha256}  ${record.file}`).join('\n');
  const checksumPayload = `${checksumBody}\n`;
  await writeFile(path.join(ARCHIVE_DIR, CHECKSUM_FILE), checksumPayload, 'utf8');

  // --- Manifest ------------------------------------------------------------
  const fieldManifest = (layer.fields ?? []).map((field) => ({
    name: field.name,
    type: field.type,
    alias: field.alias ?? null,
    length: field.length ?? null,
    nullable: field.nullable ?? null,
  }));

  const summary = summarize(native, geojson, layer.fields ?? []);
  const surveyDateMin = summary.surveyDateMin;
  const surveyDateMax = summary.surveyDateMax;

  const manifest = {
    schemaVersion: 1,
    phase: 'Phase 0 - preserve the original data',
    sourceId: SOURCE_ID,
    retrievedAt,
    retrievedBy: 'services/api/src/scripts/archive-csir-survey.ts',
    source: {
      serviceUrl: SERVICE_ROOT,
      layerUrl: LAYER_URL,
      layerId: LAYER_ID,
      layerName: layer.name ?? service.layers?.[0]?.name ?? null,
      publisher: 'Council for Scientific and Industrial Research (CSIR), South Africa',
      itemId: itemId ?? null,
      itemTitle: portalItem.title ?? null,
      itemModified: portalItem.modified ? new Date(portalItem.modified).toISOString() : null,
      itemCreated: portalItem.created ? new Date(portalItem.created).toISOString() : null,
      serviceVersion: service.currentVersion ?? null,
      capabilities: service.capabilities ?? null,
      geometryType: layer.geometryType ?? null,
      nativeSrid: layer.spatialReference?.latestWkid ?? service.spatialReference?.latestWkid ?? null,
      declaredMaxRecordCount: layer.maxRecordCount ?? service.maxRecordCount ?? null,
      supportedExportFormats: service.supportedExportFormats ?? null,
      licence: portalItem.licenceInfo || null,
      accessInformation: portalItem.accessInformation || null,
      description: portalItem.description || layer.description || null,
    },
    observations: summary,
    surveyWindow: { from: surveyDateMin, to: surveyDateMax },
    fieldManifest,
    artifacts: records,
    checksumFile: `${path.basename(ARCHIVE_DIR)}/${CHECKSUM_FILE}`,
    archiveBytes: records.reduce((total, record) => total + record.bytes, 0),
    archiveSha256: sha256(checksumPayload),
    archiveSha256Meaning:
      'sha256 of CHECKSUMS.sha256, i.e. a single digest over every artifact hash in the archive.',
    caveats: [
      'The service is query-only (capabilities: Query) and publishes no description, summary, licence or access notes; absence of a licence is recorded as null, not assumed. The ArcGIS portal item behind it is not anonymously readable, so the service itemInfo resource is archived as the authoritative metadata record.',
      'SURVEYDATE is the only date field and arrives as epoch milliseconds at midnight UTC. It is the survey date, not a validity or revision date.',
      'NOOFVEHS is 0 in every row, so fleet size is not observed by this survey even though the column exists.',
      'VIANAME (604 of 661) and TRNSFERPNT (587 of 661) hold a single space instead of null. Blanks are archived and stored verbatim and flagged as blank; they are never coerced to null, because "not recorded" and "recorded as empty" are different claims.',
      'CATEGORY carries the source typo "Long Distactance >=101km" and DESTMUNI carries "Cityr of Tshwane". Both are archived unedited.',
      'Both observation payloads carry all 50 attributes, so they are redundant on attributes and differ only in geometry: the native 102100 extract and the WGS84 export are the same trace in two coordinate systems.',
      'The GeoJSON document carries no crs member (RFC 7946 default). EPSG:4326 is asserted from the explicit outSR=4326 request parameter, not from the payload itself.',
      'geometryPrecision=6 was requested for the WGS84 export but the server returned full precision (up to 14 decimal places), so the re-projection is not rounded. Phase 1 confirms this by inverse-projecting the native paths: worst endpoint deviation is below a millimetre.',
      'ROUTELEG is a survey grouping code (1 or 2). It is not a direction flag: 19 records marked routeleg 2 do not leave the leg-1 destination, and one route_id can hold two unrelated pairs.',
      'No field states whether a surveyed service still runs. Operational status is unknown for every row and must never be inferred from presence in this extract.',
      'Re-fetching later may return different bytes. Never edit an archived file: a new extract gets its own archive and its own survey_source row.',
    ],
  };

  await mkdir(path.dirname(MANIFEST_PATH), { recursive: true });
  await writeFile(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  // --- Report --------------------------------------------------------------
  console.log(`\nArchive:  ${path.relative(repoRoot, ARCHIVE_DIR)}`);
  console.log(`Manifest: ${path.relative(repoRoot, MANIFEST_PATH)}`);
  console.log('');
  for (const record of records) {
    console.log(`  ${record.file.padEnd(36)} ${String(record.bytes).padStart(9)} B  ${record.sha256}`);
  }
  const surveyDays = summary.surveyDates as Array<{ date: string; observations: number }>;
  console.log(`\n  features ${String(summary.featureCount)} | fields ${String(summary.attributeFieldCount)} | points ${String(summary.geometryPointCount)}`);
  console.log(`  survey ${String(surveyDateMin)} .. ${String(surveyDateMax)} (${surveyDays.length} days)`);
  console.log(`\nArchive digest (sha256 of ${CHECKSUM_FILE}): ${manifest.archiveSha256}`);
}

main().catch((error: unknown) => {
  console.error(`Archive failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
