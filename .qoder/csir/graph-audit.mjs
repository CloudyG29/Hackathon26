// Round 3: directed-graph coverage audit over data/seed + geometry provenance of key legs
import { readFileSync, writeFileSync } from 'node:fs';
const root = 'C:/Users/Administrator/OneDrive/Desktop/sd/Hackathon26';
const ranks = JSON.parse(readFileSync(root + '/data/seed/ranks.json', 'utf8')).ranks;
const routes = JSON.parse(readFileSync(root + '/data/seed/routes.json', 'utf8')).routes;
const legs = JSON.parse(readFileSync(root + '/data/seed/legs.json', 'utf8')).legs;
const geo = JSON.parse(readFileSync(root + '/.qoder/csir/geom-4326.json', 'utf8')).features;

const R = 6371000, rad = (d) => (d * Math.PI) / 180;
const hav = (a, b) => {
  const dLat = rad(b.latitude - a.latitude), dLon = rad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};
const ll = (p) => (Array.isArray(p) ? { latitude: p[1], longitude: p[0] } : { latitude: p.latitude, longitude: p.longitude });
const partsOf = (g) => (!g ? [] : g.type === 'MultiLineString' ? g.coordinates : [g.coordinates]);
const out = {};

// ---- directed graph shape
const byId = new Map(ranks.map((r) => [r.id, r]));
const outDeg = new Map(ranks.map((r) => [r.id, 0]));
const inDeg = new Map(ranks.map((r) => [r.id, 0]));
for (const l of legs) { outDeg.set(l.fromRankId, (outDeg.get(l.fromRankId) ?? 0) + 1); inDeg.set(l.toRankId, (inDeg.get(l.toRankId) ?? 0) + 1); }
out.rankDegree = {
  ranks: ranks.length,
  noOutgoing: [...outDeg.values()].filter((v) => v === 0).length,
  noIncoming: [...inDeg.values()].filter((v) => v === 0).length,
  isolated: ranks.filter((r) => (outDeg.get(r.id) ?? 0) === 0 && (inDeg.get(r.id) ?? 0) === 0).length,
  sinkOnly: ranks.filter((r) => (outDeg.get(r.id) ?? 0) === 0 && (inDeg.get(r.id) ?? 0) > 0).length,
  sourceOnly: ranks.filter((r) => (outDeg.get(r.id) ?? 0) > 0 && (inDeg.get(r.id) ?? 0) === 0).length,
};
// weakly connected components
const adj = new Map(ranks.map((r) => [r.id, new Set()]));
for (const l of legs) { adj.get(l.fromRankId)?.add(l.toRankId); adj.get(l.toRankId)?.add(l.fromRankId); }
const seen = new Set(); const comps = [];
for (const r of ranks) {
  if (seen.has(r.id)) continue;
  const q = [r.id]; seen.add(r.id); const comp = [];
  while (q.length) { const cur = q.pop(); comp.push(cur); for (const n of adj.get(cur) ?? []) if (!seen.has(n)) { seen.add(n); q.push(n); } }
  comps.push(comp.sort());
}
comps.sort((a, b) => b.length - a.length);
out.components = { count: comps.length, sizes: comps.map((c) => c.length).slice(0, 12), largest: comps[0]?.length };

// ---- min-fare Dijkstra f40 -> f45 (what the planner does, no guardrails)
function dijkstra(from, to) {
  const dist = new Map([[from, 0]]);
  const prev = new Map();
  const visited = new Set();
  const edges = new Map();
  for (const l of legs) { if (!edges.has(l.fromRankId)) edges.set(l.fromRankId, []); edges.get(l.fromRankId).push(l); }
  for (;;) {
    let cur, best = Infinity;
    for (const [n, d] of dist) if (!visited.has(n) && d < best) { best = d; cur = n; }
    if (cur === undefined) return null;
    if (cur === to) break;
    visited.add(cur);
    for (const e of edges.get(cur) ?? []) {
      const nd = best + e.fareZar;
      if (nd < (dist.get(e.toRankId) ?? Infinity)) { dist.set(e.toRankId, nd); prev.set(e.toRankId, e); }
    }
  }
  const path = []; let cur = to;
  while (cur !== from) { const e = prev.get(cur); if (!e) return null; path.unshift(e); cur = e.fromRankId; }
  return path;
}
const p = dijkstra('rank-f40', 'rank-f45');
out.f40tof45 = p
  ? {
      fare: p.reduce((s, l) => s + l.fareZar, 0),
      km: +p.reduce((s, l) => s + (l.distanceKm ?? 0), 0).toFixed(1),
      legs: p.map((l) => ({ id: l.id, from: byId.get(l.fromRankId)?.name, to: byId.get(l.toRankId)?.name, km: l.distanceKm, fare: l.fareZar })),
      straightLineKm: +(hav(byId.get('rank-f40').location, byId.get('rank-f45').location) / 1000).toFixed(2),
    }
  : null;

// ---- CBD adjacency: rank pairs < 2 km apart with / without a direct leg
const direct = new Set();
for (const l of legs) direct.add(`${l.fromRankId}|${l.toRankId}`);
let nearbyPairs = 0, nearbyWithDirect = 0, nearbyNoDirectAtAll = 0;
const examples = [];
for (let i = 0; i < ranks.length; i++) {
  for (let j = i + 1; j < ranks.length; j++) {
    const d = hav(ranks[i].location, ranks[j].location);
    if (d > 2000) continue;
    nearbyPairs++;
    const fwd = direct.has(`${ranks[i].id}|${ranks[j].id}`), rev = direct.has(`${ranks[j].id}|${ranks[i].id}`);
    if (fwd || rev) nearbyWithDirect++;
    if (!fwd && !rev) {
      nearbyNoDirectAtAll++;
      if (examples.length < 12) examples.push({ a: ranks[i].name, b: ranks[j].name, metres: Math.round(d) });
    }
  }
}
out.localAdjacency = { pairsUnder2km: nearbyPairs, withADirectLeg: nearbyWithDirect, noDirectLeg: nearbyNoDirectAtAll, share: +(100 * nearbyWithDirect / nearbyPairs).toFixed(1), examples };

// ---- reachability: ordered pairs with a path, and how many are absurd (>3x straight line)
// single-source BFS reachability is cheap; do it per rank, plus hop counts
const edgesOut = new Map();
for (const l of legs) { if (!edgesOut.has(l.fromRankId)) edgesOut.set(l.fromRankId, []); edgesOut.get(l.fromRankId).push(l.toRankId); }
let reachable = 0, unreachable = 0, directCount = 0;
for (const a of ranks) {
  const vis = new Set([a.id]); const q = [a.id];
  while (q.length) { const c = q.pop(); for (const n of edgesOut.get(c) ?? []) if (!vis.has(n)) { vis.add(n); q.push(n); } }
  reachable += vis.size - 1;
  unreachable += ranks.length - vis.size;
  directCount += edgesOut.get(a.id)?.length ?? 0;
}
out.reachability = { orderedPairsTotal: ranks.length * (ranks.length - 1), reachable, unreachable, pctReachable: +(100 * reachable / (ranks.length * (ranks.length - 1))).toFixed(1), directedEdges: legs.length };

// ---- geometry of fid 77 (CR0034 Soutpan -> Bloed Mall) vs rank anchors
const f77 = geo.find((f) => f.properties.fid === 77);
const line77 = partsOf(f77?.geometry).reduce((a, b) => (b.length > a.length ? b : a), []);
out.fid77 = {
  coords: line77.length,
  start: ll(line77[0]),
  end: ll(line77[line77.length - 1]),
  distEndToSchubartParkM: Math.round(hav(ll(line77[line77.length - 1]), byId.get('rank-f45').location)),
  distEndToBloedMallM: Math.round(hav(ll(line77[line77.length - 1]), byId.get('rank-bloed-mall-taxi-rank').location)),
  distEndToBloedStreetEastM: Math.round(hav(ll(line77[line77.length - 1]), byId.get('rank-f51').location)),
  seedLeg: legs.find((l) => l.id === 'leg-cr0034-4-out') && (() => { const l = legs.find((x) => x.id === 'leg-cr0034-4-out'); return { from: byId.get(l.fromRankId)?.name, to: byId.get(l.toRankId)?.name, km: l.distanceKm }; })(),
};

// ---- official municipality check: how far outside the Tshwane core do legs run?
const tshwaneCore = { minLat: -26.10, maxLat: -25.15, minLon: 27.70, maxLon: 29.00 };
const far = legs.filter((l) => {
  const r = byId.get(l.toRankId);
  return r && (r.location.latitude < tshwaneCore.minLat || r.location.latitude > tshwaneCore.maxLat || r.location.longitude < tshwaneCore.minLon || r.location.longitude > tshwaneCore.maxLon);
});
out.destinationsOutsideTshwaneBox = { count: far.length, sample: [...new Set(far.map((l) => byId.get(l.toRankId)?.name))].slice(0, 20) };

// ---- provenance coverage of the seed: how many legs carry a source survey date
const dates = routes.map((r) => (r.sourceNote.match(/surveyed (\d{4}-\d{2}-\d{2})/) ?? [])[1]).filter(Boolean);
out.provenance = {
  legsWithSourceNote: routes.filter((r) => r.sourceNote).length,
  routeDates: [...new Set(dates)].sort(),
  legsWithoutMirrorFlag: legs.filter((l) => !l.mirrored).length,
  legsWithMirrorFlag: legs.filter((l) => l.mirrored).length,
  legsWithDistance: legs.filter((l) => l.distanceKm).length,
  legsWithPath: legs.filter((l) => l.path && l.path.length >= 2).length,
};

writeFileSync(root + '/.qoder/csir/graph-audit.json', JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
