// Round 4: geographic coverage within Tshwane + cleaned-record sample for inspection
import { readFileSync, writeFileSync } from 'node:fs';
const root = 'C:/Users/Administrator/OneDrive/Desktop/sd/Hackathon26';
const ranks = JSON.parse(readFileSync(root + '/data/seed/ranks.json', 'utf8')).ranks;
const routes = JSON.parse(readFileSync(root + '/data/seed/routes.json', 'utf8')).routes;
const legs = JSON.parse(readFileSync(root + '/data/seed/legs.json', 'utf8')).legs;
const raw = JSON.parse(readFileSync(root + '/.qoder/csir/records-no-geom.json', 'utf8')).features.map((f) => f.attributes);

const byId = new Map(ranks.map((r) => [r.id, r]));
const area = (r) => (r.area ?? '').split(',')[0].trim() || 'Unknown';
const degree = new Map(ranks.map((r) => [r.id, 0]));
for (const l of legs) { degree.set(l.fromRankId, (degree.get(l.fromRankId) ?? 0) + 1); degree.set(l.toRankId, (degree.get(l.toRankId) ?? 0) + 1); }

const out = {};

// ---- served vs unserved ranks
const facility = ranks.filter((r) => r.id.startsWith('rank-f'));
out.ranksByOrigin = {
  total: ranks.length,
  fromFacilitySurvey: facility.length,
  derivedFromTrackEndpoints: ranks.length - facility.length,
  facilityUnserved: facility.filter((r) => (degree.get(r.id) ?? 0) === 0).length,
  derivedUnserved: ranks.filter((r) => !r.id.startsWith('rank-f') && (degree.get(r.id) ?? 0) === 0).length,
};
out.facilityUnservedSamples = facility.filter((r) => (degree.get(r.id) ?? 0) === 0).map((r) => r.name).slice(0, 25);

// ---- area coverage
const areaStats = new Map();
for (const r of ranks) {
  const a = area(r);
  if (!areaStats.has(a)) areaStats.set(a, { ranks: 0, served: 0, legs: 0 });
  const s = areaStats.get(a);
  s.ranks++;
  if ((degree.get(r.id) ?? 0) > 0) s.served++;
}
for (const l of legs) {
  for (const id of [l.fromRankId, l.toRankId]) {
    const r = byId.get(id);
    if (!r) continue;
    const s = areaStats.get(area(r));
    if (s) s.legs++;
  }
}
out.areas = [...areaStats.entries()]
  .sort((a, b) => b[1].ranks - a[1].ranks)
  .map(([name, s]) => ({ area: name, ranks: s.ranks, served: s.served, legEndpoints: s.legs }));

// ---- named Tshwane townships presence in the survey
const towns = ['Mamelodi', 'Atteridgeville', 'Saulsville', 'Soshanguve', 'Mabopane', 'Ga-Rankuwa', 'Garankuwa', 'Hammanskraal', 'Temba', 'Centurion', 'Laudium', 'Eersterust', 'Bronkhorstspruit', 'Bronkhorspruit', 'Ekangala', 'Refilwe', 'Cullinan', 'Olievenhoutbosch', 'Nellmapius', 'Erasmuskloof', 'Menlyn', 'Wonderboom', 'Pretoria North', 'Akasia', 'Winterveldt', 'Stinkwater', 'Zithobeni', 'Rethabiseng', 'Sunderland Ridge', 'Pretoria Cbd', 'Marabastad'];
out.townships = towns.map((t) => {
  const re = new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const hit = ranks.filter((r) => re.test(`${r.name} ${r.area ?? ''}`));
  const tracks = raw.filter((f) => re.test(`${f.originname} ${f.destname} ${f.originpnt} ${f.destpnt}`));
  return { town: t, seedRanks: hit.length, servedRanks: hit.filter((r) => (degree.get(r.id) ?? 0) > 0).length, sourceTracks: tracks.length };
});

// ---- cross-border / out-of-municipality traffic in the source
out.municipalityFlow = (() => {
  const m = new Map();
  for (const f of raw) {
    const key = `${f.originmuni ?? 'null'} -> ${f.destmuni ?? 'null'}`;
    m.set(key, (m.get(key) ?? 0) + 1);
  }
  return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([flow, tracks]) => ({ flow, tracks }));
})();

// ---- distance band coverage (how far do surveyed corridors reach?)
out.distanceBands = (() => {
  const bands = [[0, 5], [5, 15], [15, 30], [30, 50], [50, 100], [100, 1000]];
  return bands.map(([lo, hi]) => ({
    bandKm: `${lo}-${hi}`,
    tracks: raw.filter((f) => typeof f.routelengt === 'number' && f.routelengt >= lo && f.routelengt < hi).length,
  }));
})();

// ---- cleaned sample: source row -> normalised record with explicit provenance
const normName = (v) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : v);
const sampleFids = [74, 75, 76, 77, 631, 148, 517, 496];
out.cleanedSample = sampleFids.map((fid) => {
  const f = raw.find((x) => x.fid === fid);
  return {
    source: {
      layer: 'CSIR Hosted/Tshwane_Taxi_Routes_shp/FeatureServer/0',
      fid: f.fid,
      route_id: f.route_id,
      shapeno: f.shapeno,
      trackid: f.trackid,
      matchid: f.matchid,
      surveydate: new Date(f.surveydate).toISOString().slice(0, 10),
      dayofweek: f.dayofweek,
      period: f.period,
    },
    observed: {
      origin_label: normName(f.originname),
      origin_boarding_point: normName(f.originpnt),
      dest_label: normName(f.destname),
      dest_boarding_point: normName(f.destpnt),
      via_label: normName(f.vianame) || null,
      transfer_point_label: normName(f.trnsferpnt) || null,
      fare_zar: f.fare,
      alt_fares_zar: [f.alt_fare1, f.alt_fare2, f.alt_fare3, f.alt_fare4],
      route_length_km: f.routelengt,
      category: f.category,
      seats: f.noofseats,
      association: normName(f.assocname),
      assoc_id: f.assoc_id,
      origin_municipality: normName(f.originmuni),
      dest_municipality: normName(f.destmuni),
      routeleg: f.routeleg,
    },
    inferred: {
      from_rank_id: null,
      to_rank_id: null,
      direction: null,
      note: 'rank resolution, direction and mode are NOT in the source; they must be recorded separately with a rule id and confidence',
    },
    quality_flags: [
      f.originmuni !== f.destmuni ? 'cross_municipality' : null,
      f.fare === 0 ? 'fare_missing' : null,
      [f.alt_fare1, f.alt_fare2, f.alt_fare3, f.alt_fare4].some((v) => v && v !== f.fare) ? 'alternate_fare_differs' : null,
      normName(f.destpnt) && normName(f.destpnt).toLowerCase().includes('corner') ? 'boarding_point_is_street_corner' : null,
    ].filter(Boolean),
  };
});

writeFileSync(root + '/.qoder/csir/coverage.json', JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2).slice(0, 9000));
