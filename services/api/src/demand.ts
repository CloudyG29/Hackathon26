import type { DemandCorridor, DemandRank } from '@hackathon26/shared';

/**
 * Demand aggregation, kept pure so it can be tested without a database and so
 * the API and its tests cannot drift apart.
 *
 * The flat `demand_signals` table stores one row per tap with a corridor
 * (from_rank_id, to_rank_id) and a created_at timestamp. GET /demand counts
 * those rows inside a time window and derives two views:
 *
 *   corridors — one entry per origin -> destination pair, busiest first;
 *   ranks     — one entry per rank, counting signals from either end.
 *
 * Both views carry an `intensity` against their own busiest entry, so the app
 * can badge "high demand" without knowing the absolute volume (and without
 * inventing its own threshold).
 */

/** Share of the busiest entry's signals at which a corridor or rank is "high demand". */
export const HIGH_DEMAND_INTENSITY = 0.6;

/** Widest window GET /demand accepts; anything outside is clamped. */
export const MAX_DEMAND_WINDOW_HOURS = 168;

/** One demand tap, already mapped out of the snake_case database row. */
export interface DemandRow {
  fromRankId: string;
  toRankId: string;
}

export interface DemandAggregation {
  totalSignals: number;
  corridors: DemandCorridor[];
  ranks: DemandRank[];
}

/**
 * Clamp ?hours= to something a query can use. Absent or unparseable values
 * fall back to 24 h; the cap keeps a stray ?hours=999999 from scanning the
 * whole table.
 */
export function clampWindowHours(raw: unknown): number {
  const parsed = typeof raw === 'number' ? raw : Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 24;
  return Math.min(Math.round(parsed), MAX_DEMAND_WINDOW_HOURS);
}

/** Count rows per key, preserving first-seen order for stable tie-breaks. */
function countBy<T>(rows: readonly T[], keyOf: (row: T) => string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const key = keyOf(row);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

export function summariseDemand(
  rows: readonly DemandRow[],
  names: ReadonlyMap<string, string>,
  threshold: number = HIGH_DEMAND_INTENSITY,
): DemandAggregation {
  const totalSignals = rows.length;
  const nameOf = (rankId: string): string => names.get(rankId) ?? rankId;

  // Corridors: one entry per directed pair.
  const corridorCounts = countBy(rows, (row) => `${row.fromRankId}->${row.toRankId}`);
  const busiestCorridor = Math.max(0, ...corridorCounts.values());
  const corridors: DemandCorridor[] = [];
  for (const [key, signals] of corridorCounts) {
    const [fromRankId = '', toRankId = ''] = key.split('->');
    const intensity = busiestCorridor === 0 ? 0 : signals / busiestCorridor;
    corridors.push({
      fromRankId,
      fromName: nameOf(fromRankId),
      toRankId,
      toName: nameOf(toRankId),
      signals,
      share: totalSignals === 0 ? 0 : signals / totalSignals,
      intensity,
      highDemand: signals > 0 && intensity >= threshold,
    });
  }
  corridors.sort(
    (a, b) =>
      b.signals - a.signals ||
      a.fromRankId.localeCompare(b.fromRankId) ||
      a.toRankId.localeCompare(b.toRankId),
  );

  // Ranks: a corridor signal touches both of its endpoints.
  const rankSignals = new Map<string, number>();
  for (const row of rows) {
    rankSignals.set(row.fromRankId, (rankSignals.get(row.fromRankId) ?? 0) + 1);
    rankSignals.set(row.toRankId, (rankSignals.get(row.toRankId) ?? 0) + 1);
  }
  const busiest = Math.max(0, ...rankSignals.values());
  const ranks: DemandRank[] = [...rankSignals].map(([rankId, signals]) => {
    const intensity = busiest === 0 ? 0 : signals / busiest;
    return {
      rankId,
      name: nameOf(rankId),
      signals,
      intensity,
      highDemand: signals > 0 && intensity >= threshold,
    };
  });
  ranks.sort((a, b) => b.signals - a.signals || a.name.localeCompare(b.name));

  return { totalSignals, corridors, ranks };
}