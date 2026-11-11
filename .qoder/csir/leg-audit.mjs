// Round 5: seed-leg geometry sanity, duplicate edges, fare outliers + cleaned sample export
import { readFileSync, writeFileSync } from 'node:fs';
const root = 'C:/Users/Administrator/OneDrive/Desktop/sd/Hackathon26';
const ranks = JSON.parse(readFileSync(root + '/data/seed/ranks.json', 'utf8')).ranks;
const routes = JSON.parse(readFileSync(root + '/data/seed/routes.json', 'utf8')).routes;
const legs = JSON.parse(readFileSync(root + '/data/seed/legs.json', 'utf8')).legs;
const raw = JSON.parse(readFileSync(root + '/.qoder/csir/records-no-geom.json', 'utf8')).features.map((f) => f.attributes);

const byId = new Map(ranks.map((r) => [r.id, r]));
const R = 6371000, rad = (d) => (d * Math.PI) / 180;
const hav = (a, b) => {
  const dLat = rad(b.latitude - a.latitude), dLon = rad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};
const pathKm = (path) => {
  let m = 0;
  for (let i = 1; i < path.length; i++) m += hav(path[i - 1], path[i]);
  return m / 1000;
};
const out = {};

// ---- duplicate directed edges in the seed graph
const dirCount = new Map();
for (const l of legs) {
  const k = `${l.fromRankId}>${l.toRankId}`;
  if (!dirCount.has(k)) dirCount.set(k, []);
  dirCount.get(k).push(l.id);
}
const dup = [...dirCount.entries()].filter(([, ids]) => ids.length > 1);
out.duplicateDirectedEdges = { distinctPairs: dirCount.size, pairsWithMultipleLegs: dup.length, samples: dup.slice(0, 10) };

// ---- geometry sanity of seed legs
const ratio = [];
const straightConnectors = [];
const overTwoX = [];
for (const l of legs) {
  if (!l.path || l.path.length < 2) continue;
  const a = byId.get(l.fromRankId), b = byId.get(l.toRankId);
  if (!a || !b) continue;
  const direct = hav(a.location, b.location) / 1000;
  const walked = pathKm(l.path);
  const r = direct > 0 ? walked / direct : 0;
  ratio.push(r);
  if (walked < direct * 1.02) straightConnectors.push(l.id);
  if (r > 2) overTwoX.push({ id: l.id, ratio: +r.toFixed(2), from: a.name, to: b.name, pathKm: +walked.toFixed(1), straightKm: +direct.toFixed(1) });
}
ratio.sort((x, y) => x - y);
const q = (p) => ratio[Math.floor(p * (ratio.length - 1))];
out.seedPathGeometry = {
  legs: ratio.length,
  minRatio: +q(0).toFixed(2), p10: +q(0.1).toFixed(2), median: +q(0.5).toFixed(2), p90: +q(0.9).toFixed(2), max: +q(1).toFixed(2),
  nearlyStraightLegs: straightConnectors.length,
  overTwoTimes: overTwoX.length,
  overTwoTimesSamples: overTwoX.slice(0, 8),
};

// ---- fare per km outliers
const rates = legs.filter((l) => l.distanceKm && l.fareZar > 0).map((l) => ({ id: l.id, rate: l.fareZar / l.distanceKm, fare: l.fareZar, km: l.distanceKm }));
rates.sort((a, b) => b.rate - a.rate);
out.farePerKm = { count: rates.length, max: +rates[0].rate.toFixed(2), p90: +rates[Math.floor(rates.length * 0.1)].rate.toFixed(2), median: +rates[Math.floor(rates.length / 2)].rate.toFixed(2), min: +rates[rates.length - 1].rate.toFixed(2), worstSamples: rates.slice(0, 6), cheapestSamples: rates.slice(-4) };

// ---- legs under 1 km (should be walkable, not taxi)
out.tinyLegs = legs.filter((l) => (l.distanceKm ?? 9) < 1).map((l) => ({ id: l.id, km: l.distanceKm, fare: l.fareZar, from: byId.get(l.fromRankId)?.name, to: byId.get(l.toRankId)?.name }));

// ---- cleaned sample export (18 records spanning the issue classes)
const pickFids = [74, 76, 77, 78, 79, 147, 148, 151, 152, 496, 499, 516, 517, 518, 519, 630, 631, 632];
const S = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim().replace(/\s+/g, ' ') : null);
const sample = pickFids.map((fid) => {
  const f = raw.find((x) => x.fid === fid);
  const date = new Date(f.surveydate).toISOString().slice(0, 10);
  return {
    provenance: {
      source_layer: 'CSIR Hosted/Tshwane_Taxi_Routes_shp/FeatureServer/0',
      source_fid: f.fid,
      source_trackid: f.trackid,
      source_matchid: f.matchid,
      source_route_id: f.route_id,
      source_shapeno: f.shapeno,
      survey_date: date,
      survey_day: f.dayofweek,
      survey_period: f.period,
      retrieved_at: '2026-11-11',
      licence: 'none stated by publisher',
    },
    observed: {
      route_id: f.route_id,
      routeleg: f.routeleg,
      origin_label: S(f.originname),
      origin_boarding_point: S(f.originpnt),
      destination_label: S(f.destname),
      destination_boarding_point: S(f.destpnt),
      via_label: S(f.vianame),
      transfer_point_label: S(f.trnsferpnt),
      fare_zar: f.fare,
      other_fare_values_zar: [f.alt_fare1, f.alt_fare2, f.alt_fare3, f.alt_fare4],
      route_length_km: f.routelengt,
      distance_category: S(f.category),
      seats: f.noofseats,
      vehicles: f.noofvehs,
      association_name: S(f.assocname),
      association_id: f.assoc_id,
      origin_municipality: S(f.originmuni),
      destination_municipality: S(f.destmuni),
    },
    inferred_do_not_store_as_fact: {
      from_rank_id: null,
      to_rank_id: null,
      direction: f.routeleg === 1 ? 'forward_of_recorded_leg' : 'second_leg_of_recorded_run',
      mode: 'mini_bus_taxi',
      note: 'rank identity, direction semantics and mode are derived, not surveyed; keep them in a separate resolution table with the rule that produced them',
    },
    quality_flags: [
      S(f.originmuni) !== S(f.destmuni) ? 'cross_municipality' : null,
      f.fare === 0 ? 'fare_missing' : null,
      [f.alt_fare1, f.alt_fare2, f.alt_fare3, f.alt_fare4].some((v) => v && v !== f.fare) ? 'other_fare_values_differ' : null,
      /taci/i.test(String(f.destname)) ? 'label_typo' : null,
      /^(corner|cnr)/i.test(String(f.originpnt)) ? 'boarding_point_is_street_corner' : null,
      f.routeleg === 2 ? 'second_leg_destination_differs_from_first_leg_origin' : null,
    ].filter(Boolean),
  };
});
out.cleanedSample = sample;

writeFileSync(root + '/.qoder/csir/leg-audit.json', JSON.stringify({ ...out, cleanedSample: undefined }, null, 2));
writeFileSync(root + '/.qoder/csir/sample-cleaned.json', JSON.stringify(sample, null, 2));
console.log(JSON.stringify({ ...out, cleanedSample: `written (${sample.length} records)` }, null, 2));
