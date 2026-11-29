import type {
  DemandSummaryResponse,
  LatLng,
  PlanLeg,
  PlanPriority,
  PlanResult,
  Rank,
} from '@hackathon26/shared';

/**
 * Offline journey fixtures over the canonical demo corridor.
 *
 * Every leg is copied from data/demo/joburg-corridor.json — the same rows the
 * live Supabase tables are seeded from (same ids, fares, durations and
 * geometry) — so sample mode and the live API describe one dataset instead of
 * two. That file is the source of truth; keep these numbers in sync with it.
 *
 * Corridor:
 *   Baragwanath (Soweto) <-> Bree Street (CBD) <-> Rosebank <-> Sandton
 *   Bree Street <-> MTN Noord <-> Sandton   (the faster, dearer crossing)
 *
 * Only used when EXPO_PUBLIC_USE_SAMPLE_DATA=true (offline demo mode); with the
 * flag unset planJourney() never substitutes these plans for a failed request.
 * When it is on, buildFixturePlan() still honours the cheapest / fastest /
 * easiest (fewest taxis) choice, and buildFixtureDemand() replays the file's
 * demandSignals using the same aggregation rules as GET /demand.
 */

/** Compact geometry point, matching the PlanLeg wire shape. */
const p = (lat: number, lng: number): LatLng => ({ lat, lng });

/** The corridor's ranks, trimmed from data/demo/joburg-corridor.json. */
export const RANKS: Rank[] = [
  {
    id: 'rank-bree',
    name: 'Bree Street Taxi Rank',
    area: 'Johannesburg CBD, Johannesburg',
    location: { latitude: -26.2015, longitude: 28.0375 },
    modes: ['mini_bus_taxi'],
    kind: 'formal',
  },
  {
    id: 'rank-noord',
    name: 'MTN Noord Taxi Rank',
    area: 'Johannesburg CBD, Johannesburg',
    location: { latitude: -26.2008, longitude: 28.0468 },
    modes: ['mini_bus_taxi'],
    kind: 'formal',
  },
  {
    id: 'rank-rosebank',
    name: 'Rosebank Taxi Rank',
    area: 'Rosebank, Johannesburg',
    location: { latitude: -26.1467, longitude: 28.0416 },
    modes: ['mini_bus_taxi'],
    kind: 'formal',
  },
  {
    id: 'rank-sandton',
    name: 'Sandton Taxi Rank',
    area: 'Sandton, Johannesburg',
    location: { latitude: -26.1076, longitude: 28.0567 },
    modes: ['mini_bus_taxi'],
    kind: 'formal',
  },
  {
    id: 'rank-bara',
    name: 'Baragwanath Taxi Rank',
    area: 'Soweto, Johannesburg',
    location: { latitude: -26.261, longitude: 27.943 },
    modes: ['mini_bus_taxi'],
    kind: 'formal',
  },
];

const RANK_BY_ID = new Map(RANKS.map((rank) => [rank.id, rank]));

/** A seeded route carrying its geometry. */
interface LegTemplate {
  id: string;
  fromRankId: string;
  toRankId: string;
  fareZar: number;
  estimatedMinutes: number;
  path: LatLng[];
}

const LEG_TEMPLATES: LegTemplate[] = [
  {
    id: 'rt-bara-bree',
    fromRankId: 'rank-bara',
    toRankId: 'rank-bree',
    fareZar: 22,
    estimatedMinutes: 30,
    path: [
      p(-26.261, 27.943), p(-26.2545, 27.961), p(-26.245, 27.9825), p(-26.231, 28.005),
      p(-26.216, 28.0215), p(-26.206, 28.031), p(-26.2015, 28.0375),
    ],
  },
  {
    id: 'rt-bree-bara',
    fromRankId: 'rank-bree',
    toRankId: 'rank-bara',
    fareZar: 22,
    estimatedMinutes: 30,
    path: [
      p(-26.2015, 28.0375), p(-26.206, 28.031), p(-26.216, 28.0215), p(-26.231, 28.005),
      p(-26.245, 27.9825), p(-26.2545, 27.961), p(-26.261, 27.943),
    ],
  },
  {
    id: 'rt-bree-noord',
    fromRankId: 'rank-bree',
    toRankId: 'rank-noord',
    fareZar: 10,
    estimatedMinutes: 8,
    path: [p(-26.2015, 28.0375), p(-26.2012, 28.042), p(-26.2008, 28.0468)],
  },
  {
    id: 'rt-bree-rosebank',
    fromRankId: 'rank-bree',
    toRankId: 'rank-rosebank',
    fareZar: 18,
    estimatedMinutes: 20,
    path: [
      p(-26.2015, 28.0375), p(-26.1915, 28.0355), p(-26.179, 28.0368), p(-26.1655, 28.0385),
      p(-26.1545, 28.0402), p(-26.1467, 28.0416),
    ],
  },
  {
    id: 'rt-noord-bree',
    fromRankId: 'rank-noord',
    toRankId: 'rank-bree',
    fareZar: 10,
    estimatedMinutes: 8,
    path: [p(-26.2008, 28.0468), p(-26.2012, 28.042), p(-26.2015, 28.0375)],
  },
  {
    id: 'rt-noord-sandton',
    fromRankId: 'rank-noord',
    toRankId: 'rank-sandton',
    fareZar: 35,
    estimatedMinutes: 25,
    path: [
      p(-26.2008, 28.0468), p(-26.188, 28.052), p(-26.169, 28.0595), p(-26.148, 28.065),
      p(-26.124, 28.0665), p(-26.112, 28.0615), p(-26.1076, 28.0567),
    ],
  },
  {
    id: 'rt-rose-sandton',
    fromRankId: 'rank-rosebank',
    toRankId: 'rank-sandton',
    fareZar: 15,
    estimatedMinutes: 15,
    path: [
      p(-26.1467, 28.0416), p(-26.137, 28.0455), p(-26.1265, 28.0502), p(-26.116, 28.0538),
      p(-26.1076, 28.0567),
    ],
  },
  {
    id: 'rt-rosebank-bree',
    fromRankId: 'rank-rosebank',
    toRankId: 'rank-bree',
    fareZar: 18,
    estimatedMinutes: 20,
    path: [
      p(-26.1467, 28.0416), p(-26.1545, 28.0402), p(-26.1655, 28.0385), p(-26.179, 28.0368),
      p(-26.1915, 28.0355), p(-26.2015, 28.0375),
    ],
  },
  {
    id: 'rt-sandton-noord',
    fromRankId: 'rank-sandton',
    toRankId: 'rank-noord',
    fareZar: 35,
    estimatedMinutes: 25,
    path: [
      p(-26.1076, 28.0567), p(-26.112, 28.0615), p(-26.124, 28.0665), p(-26.148, 28.065),
      p(-26.169, 28.0595), p(-26.188, 28.052), p(-26.2008, 28.0468),
    ],
  },
  {
    id: 'rt-sandton-rose',
    fromRankId: 'rank-sandton',
    toRankId: 'rank-rosebank',
    fareZar: 15,
    estimatedMinutes: 15,
    path: [
      p(-26.1076, 28.0567), p(-26.116, 28.0538), p(-26.1265, 28.0502), p(-26.137, 28.0455),
      p(-26.1467, 28.0416),
    ],
  },
];

/**
 * Ordered leg chains that span the corridor. Slicing any chain between two
 * ranks produces a plausible journey for that pair, exactly like the live
 * planner walking the same seeded routes.
 */
const TRUNKS: string[][] = [
  // Soweto to Sandton along the CBD/Rosebank spine.
  ['rt-bara-bree', 'rt-bree-rosebank', 'rt-rose-sandton'],
  ['rt-sandton-rose', 'rt-rosebank-bree', 'rt-bree-bara'],
  // Noord is the faster, dearer way between the CBD and Sandton.
  ['rt-bree-noord', 'rt-noord-sandton'],
  ['rt-sandton-noord', 'rt-noord-bree'],
  // Crossing from one spine to the other.
  ['rt-bara-bree', 'rt-bree-noord', 'rt-noord-sandton'],
  ['rt-sandton-noord', 'rt-noord-bree', 'rt-bree-bara'],
  ['rt-rosebank-bree', 'rt-bree-noord', 'rt-noord-sandton'],
  ['rt-sandton-noord', 'rt-noord-bree', 'rt-bree-rosebank'],
  // Single legs, so every adjacent pair is reachable in both directions.
  ['rt-bara-bree'],
  ['rt-bree-bara'],
  ['rt-bree-rosebank'],
  ['rt-rosebank-bree'],
  ['rt-rose-sandton'],
  ['rt-sandton-rose'],
  ['rt-bree-noord'],
  ['rt-noord-bree'],
  ['rt-noord-sandton'],
  ['rt-sandton-noord'],
];

/**
 * Builds a plan over the seeded corridor for the requested rank pair, in the
 * exact POST /routes/plan wire shape and honouring the same priority choice.
 * Unreachable or reverse-direction pairs return null - the same meaning as
 * the API's 404 "no route found".
 */
export function buildFixturePlan(
  fromRankId: string,
  toRankId: string,
  priority: PlanPriority = 'cheapest',
): PlanResult | null {
  const options: RouteOptionLite[] = TRUNKS.map((trunk) => sliceTrunk(trunk, fromRankId, toRankId))
    .filter((option): option is RouteOptionLite => option !== null);
  if (options.length === 0) return null;

  options.sort((a, b) => {
    if (priority === 'fastest') {
      return a.totalMinutes - b.totalMinutes || a.totalFareZar - b.totalFareZar;
    }
    if (priority === 'easiest') {
      return (
        a.legs.length - b.legs.length ||
        a.totalMinutes - b.totalMinutes ||
        a.totalFareZar - b.totalFareZar
      );
    }
    return a.totalFareZar - b.totalFareZar || a.totalMinutes - b.totalMinutes;
  });
  const best = options[0]!;

  const legs: PlanLeg[] = best.legs.map((leg) => {
    const from = RANK_BY_ID.get(leg.fromRankId);
    const to = RANK_BY_ID.get(leg.toRankId);
    return {
      fromRankId: leg.fromRankId,
      fromName: from?.name ?? leg.fromRankId,
      toRankId: leg.toRankId,
      toName: to?.name ?? leg.toRankId,
      path: leg.path,
      fareZar: leg.fareZar,
    };
  });

  return {
    legs,
    totalFareZar: best.totalFareZar,
    legCount: legs.length,
  };
}

/** Internal slice of a trunk: seeded leg templates plus the totals we display. */
interface RouteOptionLite {
  legs: LegTemplate[];
  totalFareZar: number;
  totalMinutes: number;
}

/** Slices one trunk between the origin and destination ranks, if it serves both in order. */
function sliceTrunk(trunk: string[], fromRankId: string, toRankId: string): RouteOptionLite | null {
  const legs = trunk
    .map((id) => LEG_TEMPLATES.find((template) => template.id === id))
    .filter((template): template is LegTemplate => Boolean(template));
  if (legs.length === 0) return null;

  const rankSequence = [legs[0]!.fromRankId, ...legs.map((leg) => leg.toRankId)];
  const start = rankSequence.indexOf(fromRankId);
  const end = rankSequence.indexOf(toRankId);
  if (start === -1 || end === -1 || end <= start) return null;

  const chosen = legs.slice(start, end);
  return {
    legs: chosen,
    totalFareZar: chosen.reduce((sum, leg) => sum + leg.fareZar, 0),
    totalMinutes: chosen.reduce((sum, leg) => sum + leg.estimatedMinutes, 0),
  };
}

/** Window the demo taps were recorded over; matches demandSignals[].windowHours. */
export const FIXTURE_DEMAND_WINDOW_HOURS = 24;

/** Same cut-off as services/api/src/demand.ts, so badges appear in both modes. */
const FIXTURE_HIGH_DEMAND_INTENSITY = 0.6;

/**
 * Demo taps, mirroring demandSignals in data/demo/joburg-corridor.json
 * (11 / 6 / 8 / 5 / 4 / 3 taps over 24 h, 37 in total). Keep in sync with it.
 */
const DEMAND_SIGNALS: ReadonlyArray<{ routeId: string; occurrences: number }> = [
  { routeId: 'rt-bara-bree', occurrences: 11 },
  { routeId: 'rt-bree-bara', occurrences: 6 },
  { routeId: 'rt-bree-rosebank', occurrences: 8 },
  { routeId: 'rt-rose-sandton', occurrences: 5 },
  { routeId: 'rt-sandton-rose', occurrences: 4 },
  { routeId: 'rt-noord-bree', occurrences: 3 },
];

/**
 * Builds the GET /demand payload over the seeded corridor: busiest first,
 * intensity against the busiest entry, highDemand at the same 0.6 threshold.
 * Counted straight from the per-route taps above, without expanding them into
 * 37 rows, but the rules are the API's — see services/api/src/demand.ts.
 */
export function buildFixtureDemand(
  windowHours: number = FIXTURE_DEMAND_WINDOW_HOURS,
): DemandSummaryResponse {
  const corridorCounts = new Map<string, { fromRankId: string; toRankId: string; signals: number }>();
  for (const signal of DEMAND_SIGNALS) {
    const template = LEG_TEMPLATES.find((leg) => leg.id === signal.routeId);
    if (!template) continue;
    const key = `${template.fromRankId}->${template.toRankId}`;
    const entry = corridorCounts.get(key);
    if (entry) entry.signals += signal.occurrences;
    else
      corridorCounts.set(key, {
        fromRankId: template.fromRankId,
        toRankId: template.toRankId,
        signals: signal.occurrences,
      });
  }

  const entries = [...corridorCounts.values()];
  const totalSignals = entries.reduce((sum, entry) => sum + entry.signals, 0);
  const busiestCorridor = Math.max(0, ...entries.map((entry) => entry.signals));
  const corridors = entries
    .map((entry) => {
      const intensity = busiestCorridor === 0 ? 0 : entry.signals / busiestCorridor;
      return {
        fromRankId: entry.fromRankId,
        fromName: RANK_BY_ID.get(entry.fromRankId)?.name ?? entry.fromRankId,
        toRankId: entry.toRankId,
        toName: RANK_BY_ID.get(entry.toRankId)?.name ?? entry.toRankId,
        signals: entry.signals,
        share: totalSignals === 0 ? 0 : entry.signals / totalSignals,
        intensity,
        highDemand: entry.signals > 0 && intensity >= FIXTURE_HIGH_DEMAND_INTENSITY,
      };
    })
    .sort(
      (a, b) =>
        b.signals - a.signals ||
        a.fromRankId.localeCompare(b.fromRankId) ||
        a.toRankId.localeCompare(b.toRankId),
    );

  // A corridor taps both of its endpoint ranks, exactly like the API.
  const rankSignals = new Map<string, number>();
  for (const entry of entries) {
    rankSignals.set(entry.fromRankId, (rankSignals.get(entry.fromRankId) ?? 0) + entry.signals);
    rankSignals.set(entry.toRankId, (rankSignals.get(entry.toRankId) ?? 0) + entry.signals);
  }
  const busiestRank = Math.max(0, ...rankSignals.values());
  const ranks = [...rankSignals]
    .map(([rankId, signals]) => {
      const intensity = busiestRank === 0 ? 0 : signals / busiestRank;
      return {
        rankId,
        name: RANK_BY_ID.get(rankId)?.name ?? rankId,
        signals,
        intensity,
        highDemand: signals > 0 && intensity >= FIXTURE_HIGH_DEMAND_INTENSITY,
      };
    })
    .sort((a, b) => b.signals - a.signals || a.name.localeCompare(b.name));

  return {
    windowHours,
    generatedAt: new Date().toISOString(),
    totalSignals,
    highDemandThreshold: FIXTURE_HIGH_DEMAND_INTENSITY,
    corridors,
    ranks,
  };
}
