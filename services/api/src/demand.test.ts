/**
 * Demand aggregation tests.
 *
 * The GET /demand bug this covers was a column-name typo, so the tests pin the
 * wire shape and the ranking rules rather than the SQL: the endpoint's own
 * query is exercised against the live database in the release check.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HIGH_DEMAND_INTENSITY,
  MAX_DEMAND_WINDOW_HOURS,
  clampWindowHours,
  summariseDemand,
  type DemandRow,
} from './demand';

const NAMES = new Map([
  ['rank-bara', 'Baragwanath Taxi Rank'],
  ['rank-bree', 'Bree Street Taxi Rank'],
  ['rank-rosebank', 'Rosebank Taxi Rank'],
]);

/** n taps on one corridor. */
function taps(fromRankId: string, toRankId: string, n: number): DemandRow[] {
  return Array.from({ length: n }, () => ({ fromRankId, toRankId }));
}

test('groups taps into corridors, busiest first', () => {
  const rows = [...taps('rank-bara', 'rank-bree', 5), ...taps('rank-bree', 'rank-rosebank', 2)];
  const { totalSignals, corridors } = summariseDemand(rows, NAMES);

  assert.equal(totalSignals, 7);
  assert.equal(corridors.length, 2);
  assert.deepEqual(
    corridors.map((corridor) => [corridor.fromRankId, corridor.toRankId, corridor.signals]),
    [
      ['rank-bara', 'rank-bree', 5],
      ['rank-bree', 'rank-rosebank', 2],
    ],
  );
  assert.equal(corridors[0]!.fromName, 'Baragwanath Taxi Rank');
  assert.equal(corridors[0]!.share, 5 / 7);
});

test('corridors carry an intensity and high-demand flag against the busiest corridor', () => {
  // Five taps on one corridor set the scale; two on another sit at 0.4.
  const rows = [...taps('rank-bara', 'rank-bree', 5), ...taps('rank-bree', 'rank-rosebank', 2)];
  const { corridors } = summariseDemand(rows, NAMES);

  assert.equal(corridors[0]!.intensity, 1);
  assert.equal(corridors[0]!.highDemand, true);
  assert.equal(corridors[1]!.intensity, 0.4);
  assert.equal(corridors[1]!.highDemand, false);
});

test('a signal counts towards both of its endpoint ranks', () => {
  const rows = taps('rank-bara', 'rank-bree', 3);
  const { ranks } = summariseDemand(rows, NAMES);

  assert.deepEqual(
    ranks.map((rank) => [rank.rankId, rank.signals]),
    [
      ['rank-bara', 3],
      ['rank-bree', 3],
    ],
  );
  assert.equal(ranks[0]!.intensity, 1);
  assert.equal(ranks[1]!.intensity, 1);
  // A rank nobody tapped never appears, so the app shows no empty badges.
  assert.equal(
    ranks.find((rank) => rank.rankId === 'rank-rosebank'),
    undefined,
  );
});

test('intensity is relative to the busiest rank and honours the threshold', () => {
  // bree is touched by 3 + 1 = 4 signals, bara by 3, rosebank by 1.
  const rows = [...taps('rank-bara', 'rank-bree', 3), ...taps('rank-bree', 'rank-rosebank', 1)];
  const { ranks } = summariseDemand(rows, NAMES);
  const byId = new Map(ranks.map((rank) => [rank.rankId, rank]));

  assert.equal(byId.get('rank-bree')!.signals, 4);
  assert.equal(byId.get('rank-bree')!.intensity, 1);
  assert.equal(byId.get('rank-bara')!.intensity, 0.75);
  assert.equal(byId.get('rank-bara')!.highDemand, true);
  assert.equal(byId.get('rank-rosebank')!.intensity, 0.25);
  assert.equal(byId.get('rank-rosebank')!.highDemand, false);
  assert.equal(HIGH_DEMAND_INTENSITY, 0.6);
});

test('an empty window is not an error and yields no entries', () => {
  const { totalSignals, corridors, ranks } = summariseDemand([], NAMES);

  assert.equal(totalSignals, 0);
  assert.deepEqual(corridors, []);
  assert.deepEqual(ranks, []);
});

test('unknown rank ids fall back to the id instead of vanishing', () => {
  const { corridors } = summariseDemand(taps('rank-ghost', 'rank-bree', 1), NAMES);

  assert.equal(corridors[0]!.fromName, 'rank-ghost');
  assert.equal(corridors[0]!.toName, 'Bree Street Taxi Rank');
});

test('window parsing clamps nonsense instead of scanning everything', () => {
  assert.equal(clampWindowHours(undefined), 24);
  assert.equal(clampWindowHours(''), 24);
  assert.equal(clampWindowHours('abc'), 24);
  assert.equal(clampWindowHours('0'), 24);
  assert.equal(clampWindowHours('-5'), 24);
  assert.equal(clampWindowHours('6'), 6);
  // Fractional hours truncate: a 6.7 h window is answered with 6 h of data.
  assert.equal(clampWindowHours('6.7'), 6);
  assert.equal(clampWindowHours('999999'), MAX_DEMAND_WINDOW_HOURS);
});