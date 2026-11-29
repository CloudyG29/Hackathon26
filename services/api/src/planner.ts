/**
 * Journey planner behind POST /routes/plan.
 *
 * Loads ranks and legs from Supabase and searches the directed rank graph for
 * the cheapest, fastest and easiest option. Properties the demo depends on:
 *
 * - Live rerouting: the network is fetched fresh on every plan, so a strike
 *   toggled via `PATCH /marshal/:id/block` reroutes on the next request.
 * - Road-following geometry: a leg uses the DB `path` when it has one and
 *   falls back to the straight line between the two ranks otherwise, so the
 *   planner always returns drawable geometry.
 * - Deterministic: equal-cost paths are compared with an epsilon so float
 *   noise cannot flip the winner between reruns; genuine ties fall through to
 *   structural tie-breaks (fewer legs, then the lexicographically smallest
 *   rank sequence, then edge ids).
 * - Missing data never looks free: unknown minutes are charged a large
 *   penalty (an "instant" leg would win every search) and an unknown fare is
 *   charged the same penalty.
 * - Geometry guardrails: a plan that doubles back, detours far beyond the
 *   straight-line distance, chains more legs than a commuter can follow or
 *   changes taxis at an approximate town node is rejected and the search is
 *   retried without that transfer. When the two ranks are close enough, a
 *   walk leg replaces an absurd taxi plan.
 *
 * Mirrors services/routing/src/routing/planner.py — keep the rules in sync.
 */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LatLng, PlanLeg, RoutePriority, TransportMode } from '@hackathon26/shared';
import { supabase } from './db';

/** Priorities the planner can rank for ('safest' needs time-of-day weighting — later). */
export type PlanPriority = Exclude<RoutePriority, 'safest'>;

export const PLAN_PRIORITIES: readonly PlanPriority[] = ['cheapest', 'fastest', 'easiest'];

/**
 * Guardrail tuning. The Python twin carries the same values — change both or
 * the two engines stop agreeing on which journeys are acceptable.
 */

/** Charged for unknown fares/minutes so a missing value never looks free or instant. */
export const MISSING_COST_PENALTY = 1_000_000;

/** Costs within this distance count as equal — the epsilon that keeps reruns stable. */
export const COST_EPSILON = 1e-9;

/** More taxi legs than this is not a journey a first-time commuter can follow. */
export const MAX_PLAN_LEGS = 3;

/** A plan longer than this multiple of the straight-line distance is a detour. */
export const MAX_DETOUR_RATIO = 3;

/** ...but only once it also wastes more than this many kilometres. */
export const MAX_DETOUR_EXTRA_KM = 30;

/** Straight-line distance under which walking beats any taxi plan. */
export const MAX_WALK_KM = 2;

/** Average walking speed used to turn distance into minutes. */
export const WALK_SPEED_KMH = 4.8;

/** Consecutive legs turning more than this angle are doubling back. */
export const MAX_REVERSAL_DEGREES = 90;

/** Rejected plans may blacklist this many transfer nodes before giving up. */
const MAX_SANITY_RETRIES = 5;

/**
 * Approximate ranks are town nodes whose surveyed track ended inside the
 * Tshwane study area: the pin is a name-based guess, not a surveyed facility.
 * They are fine as the start or end of a trip, never as a place to change
 * taxis. The live ranks table has no notes column, so the seed corpus (which
 * carries the importer's landmark notes) is the only source.
 */
const APPROXIMATE_RANK_NOTE = /location is approximate|resolved by name only/i;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

let approximateRankIdsPromise: Promise<Set<string>> | undefined;

function loadApproximateTownRankIds(): Promise<Set<string>> {
  approximateRankIdsPromise ??= readApproximateTownRankIds();
  return approximateRankIdsPromise;
}

async function readApproximateTownRankIds(): Promise<Set<string>> {
  const ids = new Set<string>();
  try {
    const raw = await readFile(path.join(repoRoot, 'data', 'seed', 'ranks.json'), 'utf8');
    const seed = JSON.parse(raw) as {
      ranks?: Array<{ id?: string; landmarkNotes?: string; landmark_notes?: string }>;
    };
    for (const rank of seed.ranks ?? []) {
      const note = rank.landmarkNotes ?? rank.landmark_notes ?? '';
      if (rank.id && APPROXIMATE_RANK_NOTE.test(note)) ids.add(rank.id);
    }
  } catch {
    // Corpus unavailable (e.g. deployed without the data folder): the ban
    // silently degrades to the other geometry guardrails.
  }
  return ids;
}

interface RankRow {
  id: string;
  name: string | null;
  lat: unknown;
  lng: unknown;
}

interface RouteRow {
  id: unknown;
  from_rank_id: string;
  to_rank_id: string;
  fare: unknown;
  time_mins: unknown;
  is_blocked: boolean | null;
  path: LatLng[] | null;
}

export interface PlanEdge {
  id: string;
  fromRankId: string;
  toRankId: string;
  /** Known fare, or the imputed penalty when the source fare is missing. */
  fareZar: number;
  /** Known duration in minutes; null when the source value is missing. */
  minutes: number | null;
  /** Road-following geometry, or the straight-line fallback between ranks. */
  path: LatLng[];
  /** Only walk legs created by the planner carry a mode; DB rows do not. */
  mode: TransportMode | null;
}

export interface PlanOption {
  priority: PlanPriority;
  legs: PlanLeg[];
  totalFareZar: number;
  /** Sum of known leg minutes; null when any leg's duration is unknown. */
  totalMinutes: number | null;
}

export interface PlanResponse {
  planId: string;
  originRankId: string;
  destinationRankId: string;
  generatedAt: string;
  options: PlanOption[];
}

/** Error carrying the HTTP status the /routes/plan handler should respond with. */
export class PlanError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'PlanError';
  }
}

export interface PlanRouteInput {
  fromRankId: string;
  toRankId: string;
  /** Defaults to all three supported priorities when omitted. */
  priorities?: readonly RoutePriority[];
}

export async function planRoute(input: PlanRouteInput): Promise<PlanResponse> {
  const network = await loadNetwork();
  const options = planNetwork(network, input);

  return {
    planId: randomUUID(),
    originRankId: input.fromRankId,
    destinationRankId: input.toRankId,
    generatedAt: new Date().toISOString(),
    options,
  };
}

/**
 * Pure planning step: search, validate, retry and fall back to walking without
 * touching the database, so the guardrails are unit-testable.
 */
export function planNetwork(network: RankNetwork, input: PlanRouteInput): PlanOption[] {
  const { rankIds, names, coords, approximateTownRankIds, edges } = network;

  if (input.fromRankId === input.toRankId) {
    throw new PlanError(400, 'Origin and destination must be different ranks.');
  }

  if (!rankIds.has(input.fromRankId)) {
    throw new PlanError(404, `Origin rank not found in network: ${input.fromRankId}`);
  }
  if (!rankIds.has(input.toRankId)) {
    throw new PlanError(404, `Destination rank not found in network: ${input.toRankId}`);
  }

  // 'safest' needs time-of-day reliability weighting the engine doesn't model
  // yet; requesting only that would leave nothing to compute, so fall back to
  // the supported set.
  const requested = new Set<RoutePriority>(input.priorities ?? PLAN_PRIORITIES);
  const priorities = PLAN_PRIORITIES.filter((priority) => requested.has(priority));
  const effective = priorities.length > 0 ? priorities : PLAN_PRIORITIES;

  const options: PlanOption[] = [];
  for (const priority of effective) {
    const option = planPriority(
      edges,
      coords,
      approximateTownRankIds,
      names,
      input.fromRankId,
      input.toRankId,
      priority,
    );
    if (option) options.push(option);
  }

  if (options.length === 0) {
    throw new PlanError(404, 'No viable route exists between these ranks.');
  }

  return options;
}

export interface RankNetwork {
  rankIds: Set<string>;
  /** Rank ids to display names, for the leg-by-leg breakdown. */
  names: Map<string, string>;
  coords: Map<string, LatLng>;
  /** Town nodes that must never be used as an intermediate transfer. */
  approximateTownRankIds: Set<string>;
  edges: PlanEdge[];
}

/**
 * Fetch the network fresh on every plan. Blocked legs ("strikes") are
 * filtered here, so toggling `is_blocked` in the DB reroutes the next plan.
 */
async function loadNetwork(): Promise<RankNetwork> {
  if (!supabase) throw new PlanError(503, 'Database not configured');

  const [ranksResult, routesResult] = await Promise.all([
    supabase.from('ranks').select('id, name, lat, lng'),
    supabase
      .from('routes')
      .select('id, from_rank_id, to_rank_id, fare, time_mins, is_blocked, path'),
  ]);

  if (ranksResult.error) {
    throw new Error(`Failed to load ranks: ${errorText(ranksResult.error)}`);
  }
  if (routesResult.error) {
    throw new Error(`Failed to load routes: ${errorText(routesResult.error)}`);
  }

  const rankIds = new Set<string>();
  const names = new Map<string, string>();
  const coords = new Map<string, LatLng>();
  for (const row of (ranksResult.data ?? []) as RankRow[]) {
    rankIds.add(row.id);
    if (row.name) names.set(row.id, row.name);
    const lat = optNumber(row.lat);
    const lng = optNumber(row.lng);
    if (lat !== null && lng !== null) coords.set(row.id, { lat, lng });
  }

  const edges: PlanEdge[] = [];
  for (const row of (routesResult.data ?? []) as RouteRow[]) {
    if (row.is_blocked) continue;
    edges.push({
      id: String(row.id),
      fromRankId: row.from_rank_id,
      toRankId: row.to_rank_id,
      // Imputed: an unknown fare must never look free.
      fareZar: optNumber(row.fare) ?? MISSING_COST_PENALTY,
      minutes: optNumber(row.time_mins),
      path: resolvePath(row, coords),
      mode: null,
    });
  }

  return {
    rankIds,
    names,
    coords,
    approximateTownRankIds: await loadApproximateTownRankIds(),
    edges,
  };
}

/** Supabase errors carry a Postgres/PostgREST code worth keeping in the message. */
function errorText(error: { message: string; code?: string }): string {
  return error.code ? `${error.code}: ${error.message}` : error.message;
}

/**
 * Prefer the road-following DB path; fall back to the straight line between
 * ranks.
 *
 * `routes.path` is jsonb holding the shared wire format — an array of
 * `{ lat, lng }` objects (migration 0003, seeded from data/seed/legs.json) —
 * so each point is copied onto the plan legs as-is. Points are validated
 * because the column is nullable and any importer could write a malformed
 * array: a path that is missing, empty or unusable becomes the straight line.
 */
function resolvePath(row: RouteRow, coords: Map<string, LatLng>): LatLng[] {
  const stored = Array.isArray(row.path)
    ? row.path.filter(isLatLng).map((point) => ({ lat: point.lat, lng: point.lng }))
    : [];
  if (stored.length >= 2) return stored;

  return [coords.get(row.from_rank_id), coords.get(row.to_rank_id)]
    .filter((point): point is LatLng => point !== undefined)
    .map((point) => ({ lat: point.lat, lng: point.lng }));
}

/** A usable geometry point: both coordinates present and finite. */
function isLatLng(point: unknown): point is LatLng {
  if (typeof point !== 'object' || point === null) return false;
  const { lat, lng } = point as { lat?: unknown; lng?: unknown };
  return (
    typeof lat === 'number' && Number.isFinite(lat) && typeof lng === 'number' && Number.isFinite(lng)
  );
}

/** Coerce a Supabase cell to a finite number, or null when unusable. */
function optNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/** Cost tuple compared lexicographically, componentwise with the epsilon. */
type Cost = [primary: number, secondary: number];

function edgeCost(edge: PlanEdge, priority: PlanPriority): Cost {
  const minutes = edge.minutes ?? MISSING_COST_PENALTY;
  switch (priority) {
    case 'cheapest':
      return [edge.fareZar, minutes];
    case 'fastest':
      return [minutes, edge.fareZar];
    case 'easiest':
      return [1, minutes]; // fewest legs, then minutes
  }
}

function addCost(a: Cost, b: Cost): Cost {
  return [a[0] + b[0], a[1] + b[1]];
}

/** Strictly less, componentwise, with the epsilon absorbing float noise. */
function costLess(a: Cost, b: Cost): boolean {
  if (Math.abs(a[0] - b[0]) > COST_EPSILON) return a[0] < b[0];
  if (Math.abs(a[1] - b[1]) > COST_EPSILON) return a[1] < b[1];
  return false;
}

function costEqual(a: Cost, b: Cost): boolean {
  return Math.abs(a[0] - b[0]) <= COST_EPSILON && Math.abs(a[1] - b[1]) <= COST_EPSILON;
}

function lexLess(a: readonly string[], b: readonly string[]): boolean {
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i++) {
    if (a[i] !== b[i]) return a[i]! < b[i]!;
  }
  return a.length < b.length;
}

/** Deterministic order for equal-cost paths: fewer legs, then ranks, then edge ids. */
function tieLess(
  a: { rankPath: readonly string[]; edgeIds: readonly string[] },
  b: { rankPath: readonly string[]; edgeIds: readonly string[] },
): boolean {
  if (a.rankPath.length !== b.rankPath.length) return a.rankPath.length < b.rankPath.length;
  if (lexLess(a.rankPath, b.rankPath)) return true;
  if (lexLess(b.rankPath, a.rankPath)) return false;
  return lexLess(a.edgeIds, b.edgeIds);
}

interface Visit {
  node: string;
  cost: Cost;
  rankPath: string[];
  edgeIds: string[];
  edges: PlanEdge[];
}

function visitBefore(a: Visit, b: Visit): boolean {
  if (costLess(a.cost, b.cost)) return true;
  if (costLess(b.cost, a.cost)) return false;
  return tieLess(a, b);
}

/**
 * Dijkstra over the directed rank graph. The frontier is scanned linearly —
 * rank networks are tiny, and this avoids heap-comparator drift.
 *
 * `blockedTransfers` are rank ids a rejected plan already used as a change-over
 * point; skipping them (except as the final destination) is how the retry
 * searches for a saner set of taxis.
 */
function search(
  allEdges: PlanEdge[],
  origin: string,
  destination: string,
  priority: PlanPriority,
  blockedTransfers: ReadonlySet<string>,
): PlanEdge[] | null {
  const adjacency = new Map<string, PlanEdge[]>();
  for (const edge of allEdges) {
    const list = adjacency.get(edge.fromRankId) ?? [];
    list.push(edge);
    adjacency.set(edge.fromRankId, list);
  }
  // Stable expansion order keeps equal-cost exploration deterministic (same
  // key as the Python twin: the edge id).
  for (const list of adjacency.values()) {
    list.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  const best = new Map<string, { cost: Cost; rankPath: string[]; edgeIds: string[] }>([
    [origin, { cost: [0, 0], rankPath: [origin], edgeIds: [] }],
  ]);
  const settled = new Set<string>();
  const frontier: Visit[] = [
    { node: origin, cost: [0, 0], rankPath: [origin], edgeIds: [], edges: [] },
  ];

  while (frontier.length > 0) {
    let bestIndex = 0;
    for (let i = 1; i < frontier.length; i++) {
      if (visitBefore(frontier[i]!, frontier[bestIndex]!)) bestIndex = i;
    }
    const current = frontier.splice(bestIndex, 1)[0]!;
    if (settled.has(current.node)) continue;
    settled.add(current.node);
    if (current.node === destination) return current.edges;
    // Hard cap on changes of vehicle, whatever the ranking wants.
    if (current.edges.length >= MAX_PLAN_LEGS) continue;

    for (const edge of adjacency.get(current.node) ?? []) {
      if (settled.has(edge.toRankId)) continue;
      if (edge.toRankId !== destination && blockedTransfers.has(edge.toRankId)) continue;
      const cost = addCost(current.cost, edgeCost(edge, priority));
      const rankPath = [...current.rankPath, edge.toRankId];
      const edgeIds = [...current.edgeIds, edge.id];
      const incumbent = best.get(edge.toRankId);
      const improves =
        incumbent === undefined ||
        costLess(cost, incumbent.cost) ||
        (costEqual(cost, incumbent.cost) && tieLess({ rankPath, edgeIds }, incumbent));
      if (improves) {
        best.set(edge.toRankId, { cost, rankPath, edgeIds });
        frontier.push({
          node: edge.toRankId,
          cost,
          rankPath,
          edgeIds,
          edges: [...current.edges, edge],
        });
      }
    }
  }
  return null;
}

/** Why a plan failed the geometry guardrails, and which transfer to retry without. */
export interface SanityProblem {
  reason: 'too-many-legs' | 'approximate-town-transfer' | 'doubling-back' | 'detour';
  /** Transfer node to blacklist for the next attempt; absent when no retry can help. */
  transferNode?: string;
}

/**
 * Best plan for one priority: search, reject geometrically nonsensical results,
 * retry without the offending change-over point, and fall back to walking when
 * the two ranks are close enough to make any taxi plan absurd.
 */
function planPriority(
  edges: PlanEdge[],
  coords: Map<string, LatLng>,
  approximateTownRankIds: Set<string>,
  names: Map<string, string>,
  origin: string,
  destination: string,
  priority: PlanPriority,
): PlanOption | null {
  const blockedTransfers = new Set<string>();

  for (let attempt = 0; attempt <= MAX_SANITY_RETRIES; attempt++) {
    const path = search(edges, origin, destination, priority, blockedTransfers);
    if (!path) break;

    const problem = findSanityProblem(path, coords, approximateTownRankIds);
    if (!problem) return toOption(priority, path, names);

    if (!problem.transferNode || blockedTransfers.has(problem.transferNode)) break;
    blockedTransfers.add(problem.transferNode);
  }

  return walkOption(priority, origin, destination, coords, names);
}

/**
 * The geometry guardrails. A plan is rejected when it chains too many taxis,
 * changes at an approximate town node, doubles back, or wanders far beyond the
 * straight-line distance between the endpoints.
 */
export function findSanityProblem(
  pathEdges: PlanEdge[],
  coords: Map<string, LatLng>,
  approximateTownRankIds: ReadonlySet<string>,
): SanityProblem | null {
  if (pathEdges.length > MAX_PLAN_LEGS) return { reason: 'too-many-legs' };

  // A town node whose pin is a name-based guess is not a real interchange.
  for (let i = 0; i < pathEdges.length - 1; i++) {
    const transfer = pathEdges[i]!.toRankId;
    if (approximateTownRankIds.has(transfer)) {
      return { reason: 'approximate-town-transfer', transferNode: transfer };
    }
  }

  // Two consecutive legs pointing back at each other is an out-and-back trip.
  for (let i = 1; i < pathEdges.length; i++) {
    const previous = legVector(pathEdges[i - 1]!, coords);
    const next = legVector(pathEdges[i]!, coords);
    if (!previous || !next) continue;
    if (turnDegrees(previous, next) >= MAX_REVERSAL_DEGREES) {
      return { reason: 'doubling-back', transferNode: pathEdges[i - 1]!.toRankId };
    }
  }

  const start = coords.get(pathEdges[0]!.fromRankId);
  const end = coords.get(pathEdges[pathEdges.length - 1]!.toRankId);
  if (!start || !end) return null;

  const directKm = distanceKm(start, end);
  if (directKm <= 0) return null;
  const totalKm = pathEdges.reduce((sum, edge) => sum + legLengthKm(edge, coords), 0);
  if (totalKm <= directKm * MAX_DETOUR_RATIO || totalKm - directKm <= MAX_DETOUR_EXTRA_KM) {
    return null;
  }

  // Blacklist the transfer that wanders furthest off the direct line.
  let worst: { node: string; detourKm: number } | null = null;
  for (let i = 0; i < pathEdges.length - 1; i++) {
    const node = pathEdges[i]!.toRankId;
    const point = coords.get(node);
    if (!point) continue;
    const detourKm = distanceKm(start, point) + distanceKm(point, end);
    if (!worst || detourKm > worst.detourKm) worst = { node, detourKm };
  }
  return worst ? { reason: 'detour', transferNode: worst.node } : { reason: 'detour' };
}

/** A short trip on foot, offered instead of an absurd taxi plan. */
function walkOption(
  priority: PlanPriority,
  origin: string,
  destination: string,
  coords: Map<string, LatLng>,
  names: Map<string, string>,
): PlanOption | null {
  const start = coords.get(origin);
  const end = coords.get(destination);
  if (!start || !end) return null;

  const km = distanceKm(start, end);
  if (km > MAX_WALK_KM) return null;

  const minutes = Math.max(1, Math.round((km / WALK_SPEED_KMH) * 60));
  const leg: PlanLeg = {
    fromRankId: origin,
    fromName: names.get(origin) ?? origin,
    toRankId: destination,
    toName: names.get(destination) ?? destination,
    path: [
      { lat: start.lat, lng: start.lng },
      { lat: end.lat, lng: end.lng },
    ],
    fareZar: 0,
    minutes,
    mode: 'walk',
  };

  return { priority, legs: [leg], totalFareZar: 0, totalMinutes: minutes };
}

interface Vector {
  east: number;
  north: number;
}

/** Direction of travel of one leg, in longitude-corrected degrees. */
function legVector(edge: PlanEdge, coords: Map<string, LatLng>): Vector | null {
  const from = coords.get(edge.fromRankId);
  const to = coords.get(edge.toRankId);
  if (from && to) return vectorBetween(from, to);

  const start = edge.path[0];
  const end = edge.path[edge.path.length - 1];
  return start && end ? vectorBetween(start, end) : null;
}

function vectorBetween(from: LatLng, to: LatLng): Vector {
  const midLatRad = ((from.lat + to.lat) / 2) * (Math.PI / 180);
  return { east: (to.lng - from.lng) * Math.cos(midLatRad), north: to.lat - from.lat };
}

/** Angle between two travel directions, in degrees (0 = straight on). */
function turnDegrees(a: Vector, b: Vector): number {
  const magnitude = Math.hypot(a.east, a.north) * Math.hypot(b.east, b.north);
  if (magnitude === 0) return 0;
  const cosine = (a.east * b.east + a.north * b.north) / magnitude;
  return (Math.acos(Math.min(1, Math.max(-1, cosine))) * 180) / Math.PI;
}

/** Distance travelled by one leg: surveyed geometry when present, else rank to rank. */
function legLengthKm(edge: PlanEdge, coords: Map<string, LatLng>): number {
  if (edge.path.length >= 2) return pathLengthKm(edge.path);
  const from = coords.get(edge.fromRankId);
  const to = coords.get(edge.toRankId);
  return from && to ? distanceKm(from, to) : 0;
}

function pathLengthKm(points: LatLng[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) total += distanceKm(points[i - 1]!, points[i]!);
  return total;
}

/** Great-circle distance in kilometres. */
function distanceKm(a: LatLng, b: LatLng): number {
  const earthRadiusKm = 6371;
  const toRad = (degrees: number) => (degrees * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * earthRadiusKm * Math.asin(Math.sqrt(h));
}

function toOption(
  priority: PlanPriority,
  pathEdges: PlanEdge[],
  names: Map<string, string>,
): PlanOption {
  const legs: PlanLeg[] = pathEdges.map((edge) => ({
    fromRankId: edge.fromRankId,
    fromName: names.get(edge.fromRankId) ?? edge.fromRankId,
    toRankId: edge.toRankId,
    toName: names.get(edge.toRankId) ?? edge.toRankId,
    path: edge.path,
    fareZar: round2(edge.fareZar),
    ...(edge.minutes === null ? {} : { minutes: edge.minutes }),
    ...(edge.mode === null ? {} : { mode: edge.mode }),
  }));

  return {
    priority,
    legs,
    totalFareZar: round2(pathEdges.reduce((sum, edge) => sum + edge.fareZar, 0)),
    totalMinutes: pathEdges.every((edge) => edge.minutes !== null)
      ? pathEdges.reduce((sum, edge) => sum + (edge.minutes ?? 0), 0)
      : null,
  };
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}
