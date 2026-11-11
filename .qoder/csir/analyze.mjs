// Read-only analysis of the CSIR Tshwane Taxi Routes layer vs data/seed/*.json
import { readFileSync, writeFileSync } from 'node:fs';

const root = 'C:/Users/Administrator/OneDrive/Desktop/sd/Hackathon26';
const raw = JSON.parse(readFileSync(root + '/.qoder/csir/records-no-geom.json', 'utf8'));
const geo = JSON.parse(readFileSync(root + '/.qoder/csir/geom-4326.json', 'utf8'));
const seedRanks = JSON.parse(readFileSync(root + '/data/seed/ranks.json', 'utf8')).ranks;
const seedRoutes = JSON.parse(readFileSync(root + '/data/seed/routes.json', 'utf8')).routes;
const seedLegs = JSON.parse(readFileSync(root + '/data/seed/legs.json', 'utf8')).legs;
const seedAssoc = JSON.parse(readFileSync(root + '/data/seed/associations.json', 'utf8')).associations;

if (raw.error) throw new Error(JSON.stringify(raw.error));
const feats = raw.features.map((f) => f.attributes);
const geomById = new Map(geo.features.map((f) => [f.properties.fid ?? f.id, f.geometry]));
const partsOf = (g) => (!g ? [] : g.type === 'MultiLineString' ? g.coordinates : g.type === 'LineString' ? [g.coordinates] : []);

const S = (v) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : v);
const norm = (v) => {
  const s = (S(v) ?? '').toLowerCase();
  return s.replace(/\b(taxi|rank|station|terminal|st)\b/g, ' ').replace(/[^a-z0-9]/g, '');
};
const N = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const pct = (a, b) => (b ? ((100 * a) / b).toFixed(1) + '%' : 'n/a');
const uniq = (arr) => [...new Set(arr)];

const out = {};
out.recordCount = feats.length;
out.countEndpoint = raw.count;

// ---- field completeness
const fields = Object.keys(feats[0]).filter((k) => k !== 'SHAPE__Length');
out.fieldCompleteness = Object.fromEntries(
  fields.map((k) => {
    const vals = feats.map((f) => f[k]);
    const nonNull = vals.filter((v) => v !== null && v !== undefined && String(v).trim() !== '').length;
    return [k, { nonNull, pct: pct(nonNull, feats.length), distinct: uniq(vals.filter((v) => v !== null && v !== undefined)).length }];
  }),
);

// ---- routes
const byRoute = new Map();
for (const f of feats) {
  const rid = S(f.route_id) ?? `NO_ROUTE_ID:${f.fid}`;
  if (!byRoute.has(rid)) byRoute.set(rid, []);
  byRoute.get(rid).push(f);
}
out.distinctRouteIds = byRoute.size;
out.routeIdNullCount = feats.filter((f) => !S(f.route_id)).length;
out.tracksPerRoute = {};
for (const [rid, list] of byRoute) {
  const n = list.length;
  out.tracksPerRoute[n] = (out.tracksPerRoute[n] ?? 0) + 1;
}
out.routeIdSample = [...byRoute.keys()].sort().slice(0, 15);
out.routeIdLengths = uniq([...byRoute.keys()].map((k) => k.length)).sort();

// ---- routeleg / shapeno / survey
out.routelegValues = [...new Set(feats.map((f) => f.routeleg))].sort();
out.routelegCounts = Object.fromEntries(
  uniq(feats.map((f) => f.routeleg)).sort().map((v) => [v, feats.filter((f) => f.routeleg === v).length]),
);
out.surveyDates = (() => {
  const counts = {};
  for (const f of feats) {
    const d = N(f.surveydate);
    const key = d ? new Date(d).toISOString().slice(0, 10) : 'null';
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
})();
out.dayOfWeek = Object.fromEntries(
  uniq(feats.map((f) => S(f.dayofweek))).sort().map((v) => [v ?? 'null', feats.filter((f) => S(f.dayofweek) === v).length]),
);
out.regionNames = Object.fromEntries(
  uniq(feats.map((f) => S(f.regionname))).sort().map((v) => [v ?? 'null', feats.filter((f) => S(f.regionname) === v).length]),
);
out.categories = Object.fromEntries(
  uniq(feats.map((f) => S(f.category))).sort().map((v) => [v ?? 'null', feats.filter((f) => S(f.category) === v).length]),
);
out.periodValues = [...new Set(feats.map((f) => f.period))].sort();
out.originTypes = Object.fromEntries(
  uniq(feats.map((f) => S(f.origintype))).sort().map((v) => [v ?? 'null', feats.filter((f) => S(f.origintype) === v).length]),
);
out.destTypes = Object.fromEntries(
  uniq(feats.map((f) => S(f.desttype))).sort().map((v) => [v ?? 'null', feats.filter((f) => S(f.desttype) === v).length]),
);

// ---- associations
out.associations = (() => {
  const m = new Map();
  for (const f of feats) {
    const name = S(f.assocname);
    const id = f.assoc_id;
    const key = `${id}|${name}`;
    m.set(key, (m.get(key) ?? 0) + 1);
  }
  return [...m.entries()].sort().map(([k, n]) => ({ key: k, tracks: n }));
})();
out.assocNames = uniq(feats.map((f) => S(f.assocname))).length;
out.assocIds = uniq(feats.map((f) => f.assoc_id)).length;

// ---- fares
const fares = feats.map((f) => N(f.fare));
out.fare = {
  nulls: fares.filter((v) => v === undefined).length,
  zeros: fares.filter((v) => v === 0).length,
  negatives: fares.filter((v) => v !== undefined && v < 0).length,
  min: Math.min(...fares.filter((v) => v !== undefined)),
  max: Math.max(...fares.filter((v) => v !== undefined)),
  distinct: uniq(fares.filter((v) => v !== undefined)).sort((a, b) => a - b),
};
out.altFares = {};
for (const k of ['alt_fare1', 'alt_fare2', 'alt_fare3', 'alt_fare4']) {
  const v = feats.map((f) => N(f[k])).filter((x) => x !== undefined);
  out.altFares[k] = { nonNull: v.length, distinct: uniq(v).sort((a, b) => a - b) };
}
// same-direction fare spread within a route+leg+pair
out.fareSpreadSameRouteLeg = (() => {
  const m = new Map();
  for (const f of feats) {
    const key = [S(f.route_id), f.routeleg, norm(f.originname), norm(f.destname)].join('|');
    if (!m.has(key)) m.set(key, []);
    const fare = N(f.fare);
    if (fare !== undefined) m.get(key).push(fare);
  }
  const spread = [...m.values()].filter((a) => uniq(a).length > 1);
  return { groups: m.size, groupsWithMultipleFareValues: spread.length, samples: spread.slice(0, 10) };
})();

// ---- distances
const dists = feats.map((f) => N(f.routelengt)).filter((v) => v !== undefined);
out.routelengt = {
  nulls: feats.length - dists.length,
  min: Math.min(...dists),
  max: Math.max(...dists),
  over50km: dists.filter((d) => d > 50).length,
  zero: dists.filter((d) => d === 0).length,
};

// ---- transfer points / via
out.vianame = {
  nonNull: feats.filter((f) => S(f.vianame)).length,
  distinct: uniq(feats.map((f) => S(f.vianame)).filter(Boolean)).length,
  samples: uniq(feats.map((f) => S(f.vianame)).filter(Boolean)).slice(0, 10),
};
out.trnsferpnt = {
  nonNull: feats.filter((f) => S(f.trnsferpnt)).length,
  distinct: uniq(feats.map((f) => S(f.trnsferpnt)).filter(Boolean)).length,
  samples: uniq(feats.map((f) => S(f.trnsferpnt)).filter(Boolean)).slice(0, 10),
};
out.originpnt = {
  nonNull: feats.filter((f) => S(f.originpnt)).length,
  distinct: uniq(feats.map((f) => S(f.originpnt)).filter(Boolean)).length,
  samples: uniq(feats.map((f) => S(f.originpnt)).filter(Boolean)).slice(0, 12),
};
out.destpnt = {
  nonNull: feats.filter((f) => S(f.destpnt)).length,
  distinct: uniq(feats.map((f) => S(f.destpnt)).filter(Boolean)).length,
  samples: uniq(feats.map((f) => S(f.destpnt)).filter(Boolean)).slice(0, 12),
};
out.originmuni = uniq(feats.map((f) => S(f.originmuni)).filter(Boolean)).sort();
out.destmuni = uniq(feats.map((f) => S(f.destmuni)).filter(Boolean)).sort();
out.originmuniCounts = Object.fromEntries(
  uniq(feats.map((f) => S(f.originmuni))).sort().map((v) => [v ?? 'null', feats.filter((f) => S(f.originmuni) === v).length]),
);
out.destmuniCounts = Object.fromEntries(
  uniq(feats.map((f) => S(f.destmuni))).sort().map((v) => [v ?? 'null', feats.filter((f) => S(f.destmuni) === v).length]),
);

// ---- duplicates / contradictions
const sig = (f) => [S(f.route_id), f.routeleg, norm(f.originname), norm(f.destname), N(f.fare), N(f.routelengt), f.assoc_id].join('|');
const sigCount = new Map();
for (const f of feats) sigCount.set(sig(f), (sigCount.get(sig(f)) ?? 0) + 1);
out.duplicateAttributeSignatures = [...sigCount.values()].filter((n) => n > 1).length;

const pairCount = new Map(); // route + unordered pair + leg
for (const f of feats) {
  const key = [S(f.route_id), [norm(f.originname), norm(f.destname)].sort().join('<>'), f.routeleg].join('|');
  pairCount.set(key, (pairCount.get(key) ?? 0) + 1);
}
out.pairLegBuckets = { total: pairCount.size, duplicated: [...pairCount.values()].filter((n) => n > 1).length };

// same route_id + routeleg -> multiple distinct destinations (contradiction)
out.routeLegMultiDest = (() => {
  const m = new Map();
  for (const f of feats) {
    const key = `${S(f.route_id)}|${f.routeleg}`;
    if (!m.has(key)) m.set(key, new Set());
    m.get(key).add(`${norm(f.originname)}>${norm(f.destname)}`);
  }
  const multi = [...m.entries()].filter(([, s]) => s.size > 1);
  return { groups: m.size, multi: multi.length, samples: multi.slice(0, 8).map(([k, s]) => ({ key: k, pairs: [...s] })) };
})();

// geometry duplicates by first/last point + length
out.geometryDuplicateEndpoints = (() => {
  const m = new Map();
  for (const f of feats) {
    const line = partsOf(geomById.get(f.fid)).reduce((a, b) => (b.length > a.length ? b : a), []);
    if (!line.length) continue;
    const a = line[0].map((v) => v.toFixed(4)).join(',');
    const b = line[line.length - 1].map((v) => v.toFixed(4)).join(',');
    const key = [a, b, Math.round(N(f.routelengt) ?? 0)].join('|');
    m.set(key, (m.get(key) ?? 0) + 1);
  }
  return { groups: m.size, duplicatedGroups: [...m.values()].filter((n) => n > 1).length };
})();

// ---- directionality in survey
const pairKey = (f) => [S(f.route_id), [norm(f.originname), norm(f.destname)].sort().join('<>')].join('|');
const pairDirs = new Map();
for (const f of feats) {
  const key = pairKey(f);
  if (!pairDirs.has(key)) pairDirs.set(key, new Map());
  const dir = `${norm(f.originname)}>${norm(f.destname)}`;
  pairDirs.get(key).set(dir, (pairDirs.get(key).get(dir) ?? 0) + 1);
}
const surveyPairs = [...pairDirs.entries()];
out.surveyPairDirections = {
  routeIdPairs: surveyPairs.length,
  bothDirections: surveyPairs.filter(([, d]) => d.size === 2).length,
  singleDirection: surveyPairs.filter(([, d]) => d.size === 1).length,
};
out.globalOrigDestPairs = (() => {
  const m = new Map();
  for (const f of feats) {
    const key = `${norm(f.originname)}>${norm(f.destname)}`;
    m.set(key, (m.get(key) ?? 0) + 1);
  }
  const keys = [...m.keys()];
  let both = 0;
  for (const k of keys) {
    const [a, b] = k.split('>');
    if (a === b) continue;
    if (m.has(`${b}>${a}`)) both++;
  }
  return { directedPairs: keys.length, withReverse: both };
})();

// ---- geography
out.geometry = (() => {
  let withGeom = 0, empty = 0, multipart = 0, points = 0;
  let minLat = 90, maxLat = -90, minLon = 180, maxLon = -180;
  const outside = [];
  for (const f of feats) {
    const g = geomById.get(f.fid);
    if (!g) { empty++; continue; }
    withGeom++;
    const parts = partsOf(g);
    if (parts.length > 1) multipart++;
    const all = parts.flat();
    points += all.length;
    for (const [lon, lat] of all) {
      minLat = Math.min(minLat, lat); maxLat = Math.max(maxLat, lat);
      minLon = Math.min(minLon, lon); maxLon = Math.max(maxLon, lon);
    }
    // endpoint sanity: inside City of Tshwane coarse bbox
    const start = all[0], end = all[all.length - 1];
    const inside = ([lon, lat]) => lat > -26.15 && lat < -25.05 && lon > 27.60 && lon < 29.05;
    if (!inside(start) || !inside(end)) outside.push({ fid: f.fid, route_id: S(f.route_id), start, end, origin: S(f.originname), dest: S(f.destname) });
  }
  return { withGeom, empty, multipart, totalPoints: points, bbox: { minLat, maxLat, minLon, maxLon }, endpointsOutsideTshwane: outside.length, outsideSamples: outside.slice(0, 12) };
})();

// ---- geometry length vs attribute length
out.lengthAgreement = (() => {
  const ratios = [];
  let geomShort = 0;
  for (const f of feats) {
    const g = geomById.get(f.fid);
    if (!g) continue;
    const parts = partsOf(g);
    const line = parts.reduce((a, b) => (b.length > a.length ? b : a), []);
    let m = 0;
    for (let i = 1; i < line.length; i++) {
      const [lon1, lat1] = line[i - 1], [lon2, lat2] = line[i];
      const R = 6371000, t = (d) => (d * Math.PI) / 180;
      const dLat = t(lat2 - lat1), dLon = t(lon2 - lon1);
      const h = Math.sin(dLat / 2) ** 2 + Math.cos(t(lat1)) * Math.cos(t(lat2)) * Math.sin(dLon / 2) ** 2;
      m += 2 * R * Math.asin(Math.sqrt(h));
    }
    const km = m / 1000;
    const attr = N(f.routelengt);
    if (attr && attr > 0) ratios.push(km / attr);
    if (attr && attr > 0 && km < attr * 0.5) geomShort++;
  }
  ratios.sort((a, b) => a - b);
  const q = (p) => ratios[Math.floor(p * (ratios.length - 1))];
  return { samples: ratios.length, min: q(0), p10: q(0.1), median: q(0.5), p90: q(0.9), max: q(1), geomLessThanHalfAttrLength: geomShort };
})();

// ---- seed comparison
out.seed = {
  ranks: seedRanks.length,
  routes: seedRoutes.length,
  legs: seedLegs.length,
  legsOut: seedLegs.filter((l) => l.direction === 'out').length,
  legsReturn: seedLegs.filter((l) => l.direction === 'return').length,
  associations: seedAssoc.length,
  seedRoutesWithReturnLeg: seedRoutes.filter((r) => seedLegs.some((l) => l.routeId === r.id && l.direction === 'return')).length,
  derivedRanks: seedRanks.filter((r) => !r.id.startsWith('rank-f')).length,
  approximateRanks: seedRanks.filter((r) => (r.landmarkNotes ?? '').includes('approximate')).length,
};

// seed route labels vs survey pairs
const seedPairSet = new Set();
for (const r of seedRoutes) {
  const [a, b] = r.label.split('↔').map((s) => norm(s));
  seedPairSet.add([a, b].sort().join('<>'));
}
const surveyPairSet = new Set(surveyPairs.map(([k]) => k.split('|')[1]));
out.pairOverlap = {
  seedUnorderedPairs: seedPairSet.size,
  surveyUnorderedPairs: surveyPairSet.size,
  shared: [...seedPairSet].filter((p) => surveyPairSet.has(p)).length,
  surveyOnly: [...surveyPairSet].filter((p) => !seedPairSet.has(p)).length,
  seedOnly: [...seedPairSet].filter((p) => !surveyPairSet.has(p)).length,
  seedOnlySamples: [...seedPairSet].filter((p) => !surveyPairSet.has(p)).slice(0, 10),
};

// name collisions: distinct coordinate clusters per normalized name in survey
out.endpointNameStats = (() => {
  const originNames = uniq(feats.map((f) => S(f.originname)).filter(Boolean));
  const destNames = uniq(feats.map((f) => S(f.destname)).filter(Boolean));
  const all = new Set([...originNames, ...destNames]);
  const normMap = new Map();
  for (const n of all) {
    const k = norm(n);
    if (!normMap.has(k)) normMap.set(k, new Set());
    normMap.get(k).add(n);
  }
  const collisions = [...normMap.entries()].filter(([, s]) => s.size > 1);
  return { distinctRawNames: all.size, distinctNormalized: normMap.size, collisionGroups: collisions.length, collisionSamples: collisions.slice(0, 8).map(([k, s]) => ({ k, names: [...s] })) };
})();

// unnamed endpoints
out.unnamedEndpoints = feats.filter((f) => !norm(f.originname) || !norm(f.destname)).length;

// ---- specific 81 km case
out.mogulSchubart = seedRanks.filter((r) => /mogul|schubart/i.test(r.name)).map((r) => ({ id: r.id, name: r.name, loc: r.location, note: (r.landmarkNotes ?? '').slice(0, 90) }));
out.mogulLegs = seedLegs.filter((l) => out.mogulSchubart.some((r) => r.id === l.fromRankId || r.id === l.toRankId)).map((l) => ({ id: l.id, from: l.fromRankId, to: l.toRankId, fare: l.fareZar, km: l.distanceKm, dir: l.direction }));

writeFileSync(root + '/.qoder/csir/analysis.json', JSON.stringify(out, null, 2));
console.log(JSON.stringify({ ...out, fieldCompleteness: undefined, associations: out.associations }, null, 2).slice(0, 14000));
