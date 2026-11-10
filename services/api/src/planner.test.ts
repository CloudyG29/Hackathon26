/**
 * Geometry guardrail tests for the Express planner.
 *
 * Mirrors services/routing/tests/test_guardrails.py: the same fixtures and the
 * same expectations, so a change that fixes one engine but not the other fails
 * here. Run with `npm test` (node:test + tsx, no extra dependency).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { LatLng } from '@hackathon26/shared';
import {
  MAX_PLAN_LEGS,
  MAX_WALK_KM,
  MISSING_COST_PENALTY,
  PlanError,
  planNetwork,
  type PlanEdge,
  type RankNetwork,
  type PlanOption,
} from './planner';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

const APPROXIMATE_NOTE =
  'Shopping Centre destination - the surveyed track ends inside the Tshwane study area, so this location is approximate.';

interface RankSpec {
  id: string;
  lat: number;
  lng: number;
  notes?: string;
}

interface EdgeSpec {
  id: string;
  from: string;
  to: string;
  fare: number;
  minutes: number;
}

/** Build the planner's loaded-network shape from test fixtures. */
function network(rankSpecs: RankSpec[], edgeSpecs: EdgeSpec[]): RankNetwork {
  const rankIds = new Set<string>();
  const names = new Map<string, string>();
  const coords = new Map<string, LatLng>();
  const approximateTownRankIds = new Set<string>();

  for (const spec of rankSpecs) {
    rankIds.add(spec.id);
    names.set(spec.id, `${spec.id} Rank`);
    coords.set(spec.id, { lat: spec.lat, lng: spec.lng });
    if (spec.notes && /location is approximate|resolved by name only/i.test(spec.notes)) {
      approximateTownRankIds.add(spec.id);
    }
  }

  const edges: PlanEdge[] = edgeSpecs.map((spec) => {
    const from = coords.get(spec.from)!;
    const to = coords.get(spec.to)!;
    return {
      id: spec.id,
      fromRankId: spec.from,
      toRankId: spec.to,
      fareZar: spec.fare,
      minutes: spec.minutes,
      path: [from, to],
      mode: null,
    };
  });

  return { rankIds, names, coords, approximateTownRankIds, edges };
}

function hops(option: PlanOption): string[] {
  return option.legs.map((leg) => `${leg.fromRankId}->${leg.toRankId}`);
}

function optionFor(options: PlanOption[], priority: PlanOption['priority']): PlanOption {
  const found = options.find((option) => option.priority === priority);
  assert.ok(found, `missing ${priority} option`);
  return found;
}

test('missing-cost penalty matches the Python twin', () => {
  // services/routing/src/routing/planner.py: MISSING_COST_PENALTY = 1_000_000
  assert.equal(MISSING_COST_PENALTY, 1_000_000);
  assert.equal(MAX_PLAN_LEGS, 3);
  assert.equal(MAX_WALK_KM, 2);
});

test('Mogul Street to Schubart Park walks instead of the 81 km loop', () => {
  // The documented failure: ranks 1.1 km apart planned 81 km apart via Soutpan.
  const seedRanks = JSON.parse(
    readFileSync(path.join(repoRoot, 'data', 'seed', 'ranks.json'), 'utf8'),
  ).ranks as Array<{ id: string; name: string; location: { latitude: number; longitude: number } }>;
  const seedLegs = JSON.parse(
    readFileSync(path.join(repoRoot, 'data', 'seed', 'legs.json'), 'utf8'),
  ).legs as Array<{
    id: string;
    fromRankId: string;
    toRankId: string;
    fareZar?: number;
    estimatedMinutes?: number;
    path?: Array<{ latitude: number; longitude: number }>;
  }>;

  const coords = new Map<string, LatLng>();
  for (const rank of seedRanks) {
    coords.set(rank.id, { lat: rank.location.latitude, lng: rank.location.longitude });
  }

  const networkFromSeed: RankNetwork = {
    rankIds: new Set(seedRanks.map((rank) => rank.id)),
    names: new Map(seedRanks.map((rank) => [rank.id, rank.name])),
    coords,
    approximateTownRankIds: new Set(),
    edges: seedLegs
      .filter((leg) => coords.has(leg.fromRankId) && coords.has(leg.toRankId))
      .map((leg) => ({
        id: leg.id,
        fromRankId: leg.fromRankId,
        toRankId: leg.toRankId,
        fareZar: leg.fareZar ?? MISSING_COST_PENALTY,
        minutes: leg.estimatedMinutes ?? null,
        path:
          leg.path && leg.path.length >= 2
            ? leg.path.map((point) => ({ lat: point.latitude, lng: point.longitude }))
            : [coords.get(leg.fromRankId)!, coords.get(leg.toRankId)!],
        mode: null,
      })),
  };

  const options = planNetwork(networkFromSeed, {
    fromRankId: 'rank-f40',
    toRankId: 'rank-f45',
  });

  for (const option of options) {
    assert.deepEqual(hops(option), ['rank-f40->rank-f45']);
    assert.equal(option.legs[0]!.mode, 'walk');
    assert.equal(option.totalFareZar, 0);
    // Walk pace, not an 81 km taxi ride.
    assert.ok((option.totalMinutes ?? 0) <= 20, `walk took ${option.totalMinutes} minutes`);
  }
});

test('a cheap detour through a distant transfer is rejected', () => {
  const net = network(
    [
      { id: 'A', lat: -26.0, lng: 28.0 },
      { id: 'Y', lat: -25.0, lng: 27.0 },
      { id: 'B', lat: -26.05, lng: 28.05 },
    ],
    [
      { id: 'a-y', from: 'A', to: 'Y', fare: 5, minutes: 30 },
      { id: 'y-b', from: 'Y', to: 'B', fare: 5, minutes: 30 },
      { id: 'direct', from: 'A', to: 'B', fare: 100, minutes: 200 },
    ],
  );

  const cheapest = optionFor(planNetwork(net, { fromRankId: 'A', toRankId: 'B' }), 'cheapest');

  assert.deepEqual(hops(cheapest), ['A->B']);
  assert.equal(cheapest.totalFareZar, 100);
});

test('doubling back is rejected', () => {
  const net = network(
    [
      { id: 'A', lat: -26.0, lng: 28.0 },
      { id: 'X', lat: -26.2, lng: 28.2 },
      { id: 'B', lat: -26.1, lng: 28.1 },
    ],
    [
      { id: 'a-x', from: 'A', to: 'X', fare: 20, minutes: 40 },
      { id: 'x-b', from: 'X', to: 'B', fare: 20, minutes: 40 },
      { id: 'direct', from: 'A', to: 'B', fare: 100, minutes: 200 },
    ],
  );

  const cheapest = optionFor(planNetwork(net, { fromRankId: 'A', toRankId: 'B' }), 'cheapest');

  assert.deepEqual(hops(cheapest), ['A->B']);
});

test('an approximate town node is not used as a transfer', () => {
  const net = network(
    [
      { id: 'A', lat: -26.0, lng: 28.0 },
      { id: 'T', lat: -26.1, lng: 28.1, notes: APPROXIMATE_NOTE },
      { id: 'B', lat: -26.2, lng: 28.2 },
    ],
    [
      { id: 'a-t', from: 'A', to: 'T', fare: 10, minutes: 40 },
      { id: 't-b', from: 'T', to: 'B', fare: 10, minutes: 40 },
      { id: 'direct', from: 'A', to: 'B', fare: 100, minutes: 200 },
    ],
  );

  const cheapest = optionFor(planNetwork(net, { fromRankId: 'A', toRankId: 'B' }), 'cheapest');
  assert.deepEqual(hops(cheapest), ['A->B']);

  // ...but the same node is a legitimate destination.
  const destination = optionFor(planNetwork(net, { fromRankId: 'A', toRankId: 'T' }), 'cheapest');
  assert.deepEqual(hops(destination), ['A->T']);
});

test('a four-leg chain is refused in favour of walking', () => {
  const net = network(
    [
      { id: 'A', lat: -26.0, lng: 28.0 },
      { id: 'N1', lat: -26.002, lng: 28.002 },
      { id: 'N2', lat: -26.004, lng: 28.004 },
      { id: 'N3', lat: -26.006, lng: 28.006 },
      { id: 'B', lat: -26.008, lng: 28.008 },
    ],
    [
      { id: 'a-n1', from: 'A', to: 'N1', fare: 1, minutes: 2 },
      { id: 'n1-n2', from: 'N1', to: 'N2', fare: 1, minutes: 2 },
      { id: 'n2-n3', from: 'N2', to: 'N3', fare: 1, minutes: 2 },
      { id: 'n3-b', from: 'N3', to: 'B', fare: 1, minutes: 2 },
    ],
  );

  const cheapest = optionFor(planNetwork(net, { fromRankId: 'A', toRankId: 'B' }), 'cheapest');

  assert.deepEqual(hops(cheapest), ['A->B']);
  assert.equal(cheapest.legs[0]!.mode, 'walk');
});

test('close ranks without taxi service fall back to walking', () => {
  const net = network(
    [
      { id: 'A', lat: -26.0, lng: 28.0 },
      { id: 'B', lat: -26.01, lng: 28.01 },
    ],
    [],
  );

  const cheapest = optionFor(planNetwork(net, { fromRankId: 'A', toRankId: 'B' }), 'cheapest');

  assert.deepEqual(hops(cheapest), ['A->B']);
  assert.equal(cheapest.legs[0]!.mode, 'walk');
  assert.equal(cheapest.totalFareZar, 0);
  assert.ok((cheapest.totalMinutes ?? 0) > 0);
});

test('far apart ranks without service do not invent a walk', () => {
  const net = network(
    [
      { id: 'A', lat: -26.0, lng: 28.0 },
      { id: 'B', lat: -26.2, lng: 28.2 },
    ],
    [],
  );

  assert.throws(
    () => planNetwork(net, { fromRankId: 'A', toRankId: 'B' }),
    (error: unknown) =>
      error instanceof PlanError && error.status === 404 && /No viable route/.test(error.message),
  );
});

test('the same rank as origin and destination is a bad request', () => {
  const net = network([{ id: 'A', lat: -26.0, lng: 28.0 }], []);

  assert.throws(
    () => planNetwork(net, { fromRankId: 'A', toRankId: 'A' }),
    (error: unknown) => error instanceof PlanError && error.status === 400,
  );
});
