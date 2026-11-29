// Round 2: forensic checks on specific records + seed<->source reconciliation
import { readFileSync, writeFileSync } from 'node:fs';
const root = 'C:/Users/Administrator/OneDrive/Desktop/sd/Hackathon26';
const raw = JSON.parse(readFileSync(root + '/.qoder/csir/records-no-geom.json', 'utf8')).features.map((f) => f.attributes);
const seedRanks = JSON.parse(readFileSync(root + '/data/seed/ranks.json', 'utf8')).ranks;
const seedRoutes = JSON.parse(readFileSync(root + '/data/seed/routes.json', 'utf8')).routes;
const seedLegs = JSON.parse(readFileSync(root + '/data/seed/legs.json', 'utf8')).legs;

const S = (v) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : v);
const N = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const pick = (f) => ({
  fid: f.fid, route_id: f.route_id, routeleg: f.routeleg, tracking: f.trackid, matchid: f.matchid,
  date: N(f.surveydate) ? new Date(f.surveydate).toISOString().slice(0, 10) : null, day: S(f.dayofweek), period: f.period,
  origin: S(f.originname), originPnt: S(f.originpnt), dest: S(f.destname), destPnt: S(f.destpnt), via: S(f.vianame), xfer: S(f.trnsferpnt),
  fare: N(f.fare), alt: [f.alt_fare1, f.alt_fare2, f.alt_fare3, f.alt_fare4].map((v) => N(v)),
  km: N(f.routelengt), shpKm: f.shape_leng ? +(f.shape_leng / 1000).toFixed(2) : null,
  assoc: S(f.assocname), category: S(f.category), seats: f.noofseats, vehs: f.noofvehs,
});

const out = {};
for (const rid of ['CR0034', 'CR0050', 'CR0019', 'CR0055', 'CR0066']) {
  out[rid] = raw.filter((f) => S(f.route_id) === rid).map(pick);
}

// alt fare semantics: how many nonzero, and does alt differ from fare
out.altFareProfile = (() => {
  const rows = raw.map((f) => [N(f.fare), N(f.alt_fare1), N(f.alt_fare2), N(f.alt_fare3), N(f.alt_fare4)]);
  const anyAltNonZero = rows.filter((r) => r.slice(1).some((v) => v && v > 0)).length;
  const altEqualsFare = rows.filter((r) => r[1] === r[0] && r[2] === r[0] && r[3] === r[0] && r[4] === r[0]).length;
  const distinctNew = rows.filter((r) => r.slice(1).some((v) => v && v > 0 && v !== r[0])).length;
  const samples = rows.filter((r) => r.slice(1).some((v) => v && v > 0 && v !== r[0])).slice(0, 12);
  return { rows: rows.length, anyAltNonZero, altAllEqualFare: altEqualsFare, altIntroducesNewValue: distinctNew, samples };
})();

// route-level consistency
out.routeConsistency = (() => {
  const m = new Map();
  for (const f of raw) {
    const rid = S(f.route_id);
    if (!m.has(rid)) m.set(rid, []);
    m.get(rid).push(f);
  }
  let multiAssoc = 0, multiCategory = 0, multiSeats = 0, multiDate = 0, multiO = 0;
  const multiAssocSamples = [], multiDateSamples = [];
  for (const [rid, list] of m) {
    const u = (fn) => new Set(list.map(fn)).size;
    if (u((f) => S(f.assocname)) > 1) { multiAssoc++; if (multiAssocSamples.length < 6) multiAssocSamples.push({ rid, assocs: [...new Set(list.map((f) => S(f.assocname)))] }); }
    if (u((f) => S(f.category)) > 1) multiCategory++;
    if (u((f) => f.noofseats) > 1) multiSeats++;
    if (u((f) => new Date(f.surveydate).toISOString().slice(0, 10)) > 1) { multiDate++; if (multiDateSamples.length < 6) multiDateSamples.push({ rid, dates: [...new Set(list.map((f) => new Date(f.surveydate).toISOString().slice(0, 10)))] }); }
    if (u((f) => S(f.originmuni)) > 1) multiO++;
  }
  return { routeIds: m.size, multiAssoc, multiCategory, multiSeats, multiDate, multiOriginMuni: multiO, multiAssocSamples, multiDateSamples };
})();

// tracks per (route,leg,pair) bucket distribution
out.tracksPerBucket = (() => {
  const m = new Map();
  for (const f of raw) {
    const key = [S(f.route_id), f.routeleg, [S(f.originname).toLowerCase(), S(f.destname).toLowerCase()].sort().join('<>')].join('|');
    m.set(key, (m.get(key) ?? 0) + 1);
  }
  const counts = {};
  for (const n of m.values()) counts[n] = (counts[n] ?? 0) + 1;
  return { buckets: m.size, tracks: raw.length, distribution: counts };
})();

// return-direction sanity: does routeleg 2 travel back from leg1's destination?
out.returnLabelMismatch = (() => {
  const byRoute = new Map();
  for (const f of raw) {
    const rid = S(f.route_id);
    if (!byRoute.has(rid)) byRoute.set(rid, { 1: [], 2: [] });
    byRoute.get(rid)[f.routeleg ?? 0]?.push(f);
  }
  const issues = [];
  for (const [rid, g] of byRoute) {
    if (!g[1].length || !g[2].length) continue;
    const out1 = new Set(g[1].map((f) => `${S(f.originname).toLowerCase()}>${S(f.destname).toLowerCase()}`));
    for (const f of g[2]) {
      const back = `${S(f.originname).toLowerCase()}>${S(f.destname).toLowerCase()}`;
      const [o, d] = back.split('>');
      const mirrored = [...out1].some((k) => { const [a, b] = k.split('>'); return a === d && b === o; });
      if (!mirrored) issues.push({ rid, leg2: back, leg1Pairs: [...out1] });
    }
  }
  return { leg2Tracks: raw.filter((f) => f.routeleg === 2).length, unmatched: issues.length, samples: issues.slice(0, 12) };
})();

// name -> rank mapping used by the importer (subset): which ranks are CBD loading points
const cbd = seedRanks.filter((r) => /marabastad|pretoria cbd|bloed/i.test(`${r.name} ${r.area ?? ''}`));
out.cbdRanks = cbd.map((r) => ({ id: r.id, name: r.name, area: r.area, loc: r.location })).slice(0, 40);

// seed legs sourced from CR0034 family
out.seedCR0034 = seedRoutes.filter((r) => /cr0034/.test(r.id)).map((r) => ({
  route: r, legs: seedLegs.filter((l) => l.routeId === r.id).map((l) => ({ id: l.id, from: l.fromRankId, to: l.toRankId, km: l.distanceKm, fare: l.fareZar, dir: l.direction })),
}));
// ranks referenced
const rankIds = new Set();
for (const g of out.seedCR0034) for (const l of g.legs) { rankIds.add(l.from); rankIds.add(l.to); }
out.seedCR0034Ranks = [...rankIds].map((id) => { const r = seedRanks.find((x) => x.id === id); return { id, name: r?.name, loc: r?.location, note: (r?.landmarkNotes ?? '').slice(0, 80) }; });

// does seed contain a direct f40<->f45 leg? and what paths reach f45 from f40
out.f40f45 = {
  directLeg: seedLegs.filter((l) => (l.fromRankId === 'rank-f40' && l.toRankId === 'rank-f45') || (l.fromRankId === 'rank-f45' && l.toRankId === 'rank-f40')).map((l) => l.id),
  f40out: seedLegs.filter((l) => l.fromRankId === 'rank-f40').length,
  f45in: seedLegs.filter((l) => l.toRankId === 'rank-f45').length,
  f45out: seedLegs.filter((l) => l.fromRankId === 'rank-f45').length,
};

// seed legs with a route label that disagrees with that leg's endpoints
const nameById = new Map(seedRanks.map((r) => [r.id, r.name.toLowerCase()]));
out.seedLabelDisagreement = (() => {
  const bad = [];
  for (const route of seedRoutes) {
    const [a, b] = route.label.split('↔').map((s) => s.trim().toLowerCase());
    for (const leg of seedLegs.filter((l) => l.routeId === route.id)) {
      const from = nameById.get(leg.fromRankId) ?? '';
      const to = nameById.get(leg.toRankId) ?? '';
      const ok = (from.includes(a) || a.includes(from.split(' ').slice(-2).join(' '))) && (to.includes(b) || b.includes(to.split(' ').slice(-2).join(' ')));
      const okRev = (from.includes(b) || b.includes(from.split(' ').slice(-2).join(' '))) && (to.includes(a) || a.includes(to.split(' ').slice(-2).join(' ')));
      if (!ok && !okRev) bad.push({ leg: leg.id, route: route.id, label: route.label, from: nameById.get(leg.fromRankId), to: nameById.get(leg.toRankId) });
    }
  }
  return { mismatches: bad.length, samples: bad.slice(0, 15) };
})();

writeFileSync(root + '/.qoder/csir/forensics.json', JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2).slice(0, 12000));
