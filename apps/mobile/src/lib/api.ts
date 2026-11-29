/**
 * API client for the journey screen.
 *
 * Contract (agreed with the backend team):
 *   GET  /ranks?q=<text>          -> [{ rankId, name, area?, lat, lng }, ...]
 *   POST /routes/plan             -> { legs, totalFareZar, legCount } | 404
 *   Request body: { fromRankId, toRankId, priority? }
 *   POST /demand                  -> { message } (one demand signal per call)
 *   Request body: { from_rank_id, to_rank_id }
 *   GET  /demand?hours=<n>        -> DemandSummaryResponse
 *   GET  /marshal/routes          -> MarshalRouteListResponse
 *   PUT  /marshal                 -> MarshalWriteResult
 *   PATCH /marshal/:id/block      -> MarshalBlockResult
 *
 * The marshal calls carry the shared secret in the x-marshal-token header.
 *
 * Live data is the only default: a failed call raises an ApiError the screen
 * turns into a visible message. Sample data is opt-in and never substitutes
 * itself — set EXPO_PUBLIC_USE_SAMPLE_DATA=true (see .env.example) and plans
 * come from the seeded fixtures, always labelled as sample data on screen.
 *
 * Default base URL: whatever host served the JS bundle, because that is the
 * only address a physical phone has proven it can reach the dev machine on.
 * The platform aliases remain the fallback (see resolveApiBaseUrl).
 */

import Constants from 'expo-constants';
import { Platform } from 'react-native';
import type {
  DemandSummaryResponse,
  MarshalBlockResult,
  MarshalRoute,
  MarshalRouteInput,
  MarshalRouteListResponse,
  MarshalWriteResult,
  PlanPriority,
  PlanResult,
  RankSuggestion,
} from '@hackathon26/shared';
import { buildFixtureDemand, buildFixturePlan } from './fixtures';
import { stubSearchRanks } from './stubs';

/** Opt-in offline demo mode. Never enabled implicitly. */
export const SAMPLE_DATA = process.env.EXPO_PUBLIC_USE_SAMPLE_DATA === 'true';

/**
 * Bail out after this long. RN's fetch has no timeout of its own: a dropped SYN
 * hangs for ~30 s (kernel retries) before rejecting, which reads as a frozen
 * UI. 10 s leaves room for a cold API plus a cold database query while still
 * failing visibly.
 */
const REQUEST_TIMEOUT_MS = 10_000;

/** Port services/api listens on in development (PORT in services/api/.env). */
const API_PORT = 4000;

/**
 * Host Metro served this bundle from, i.e. the machine running `expo start`.
 *
 * A physical phone is the case that matters: 10.0.2.2 is the Android
 * emulator's host alias (nowhere on a handset) and localhost is the handset
 * itself, so neither platform default reaches the API. The host that delivered
 * the bundle is already proven reachable from the device, so the API sits on
 * the same host, one port over.
 *
 * Only a bare IPv4 literal is trusted. A tunneled dev server reports a remote
 * *.exp.direct host that cannot serve the local API, so that case falls back
 * to the platform default instead of inventing a host. Also null outside
 * development, where the embedded config carries no hostUri.
 */
function devServerHost(): string | null {
  const hostUri = Constants.expoConfig?.hostUri;
  if (!hostUri) return null;
  // "<host>:<port>" — drop any scheme and the Metro port.
  const [host] = hostUri.replace(/^[a-z]+:\/\//i, '').split(':');
  if (host === undefined || !/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return null;
  return host;
}

/**
 * EXPO_PUBLIC_API_URL wins when set (a deployed API, or a LAN IP the dev
 * server host cannot supply); otherwise the dev server host, otherwise the
 * per-platform localhost alias.
 */
export const apiBaseUrl = resolveApiBaseUrl();

function resolveApiBaseUrl(): string {
  const configured = process.env.EXPO_PUBLIC_API_URL;
  if (configured) return configured;

  const host = devServerHost() ?? (Platform.OS === 'android' ? '10.0.2.2' : 'localhost');
  return `http://${host}:${API_PORT}`;
}

// The mobile app speaks the same wire shapes as the backend, straight from
// the shared package.
export type {
  DemandSummaryResponse,
  MarshalBlockResult,
  MarshalRoute,
  MarshalRouteInput,
  MarshalRouteListResponse,
  MarshalWriteResult,
  PlanPriority,
  PlanResult,
  RankSuggestion,
};

/** Where the currently displayed plan came from, shown as a badge on screen. */
export type PlanSource = 'api' | 'fixtures';

/** Why a request failed, so screens can say something useful. */
export type ApiFailureKind = 'timeout' | 'unreachable' | 'http' | 'invalid-response';

export class ApiError extends Error {
  constructor(
    readonly kind: ApiFailureKind,
    message: string,
    /** HTTP status, when the server answered at all. */
    readonly status?: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }

  /** One sentence for the UI; technical detail stays in `message`. */
  get userMessage(): string {
    switch (this.kind) {
      case 'timeout':
        return `The transit API did not answer within ${REQUEST_TIMEOUT_MS / 1000} seconds.`;
      case 'unreachable':
        return `Could not reach the transit API at ${apiBaseUrl}. Is services/api running?`;
      case 'invalid-response':
        return 'The transit API returned data this app cannot read.';
      case 'http':
        return this.message;
    }
  }
}

interface ApiResponse {
  status: number;
  body: unknown;
}

/**
 * One round-trip: aborts on timeout, surfaces the status and the parsed body.
 * Anything below a real HTTP response (DNS failure, refused connection, abort)
 * becomes an ApiError, never an empty result.
 */
async function request(path: string, init?: RequestInit): Promise<ApiResponse> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(`${apiBaseUrl}${path}`, {
      ...init,
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json', ...init?.headers },
    });
  } catch (error) {
    if (controller.signal.aborted) {
      throw new ApiError('timeout', `Request to ${path} timed out after ${REQUEST_TIMEOUT_MS} ms`);
    }
    throw new ApiError('unreachable', error instanceof Error ? error.message : String(error));
  } finally {
    clearTimeout(timeout);
  }

  // Error bodies are JSON in this API, but a proxy may answer with HTML.
  const body = await response.json().catch(() => null);
  return { status: response.status, body };
}

/** Turn a non-2xx answer into an ApiError carrying the server's own wording. */
function httpFailure(path: string, response: ApiResponse): ApiError {
  const detail = describeBody(response.body);
  const suffix = detail ? `: ${detail}` : '';
  return new ApiError('http', `${path} failed with HTTP ${response.status}${suffix}`, response.status);
}

function describeBody(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null;
  const record = body as Record<string, unknown>;
  const label = typeof record.error === 'string' ? record.error : null;
  const message = typeof record.message === 'string' ? record.message : null;
  if (label && message) return `${label} (${message})`;
  return label ?? message;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

/** Server-authored extra warnings are advisory; never let them break parsing. */
function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function isRankSuggestion(value: unknown): value is RankSuggestion {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.rankId === 'string' &&
    typeof record.name === 'string' &&
    isFiniteNumber(record.lat) &&
    isFiniteNumber(record.lng)
  );
}

function isPlanResult(value: unknown): value is PlanResult {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.legs) || record.legs.length === 0) return false;
  if (!isFiniteNumber(record.totalFareZar) || !isFiniteNumber(record.legCount)) return false;

  return record.legs.every((leg) => {
    if (typeof leg !== 'object' || leg === null) return false;
    const hop = leg as Record<string, unknown>;
    const points = hop.path;
    return (
      typeof hop.fromRankId === 'string' &&
      typeof hop.toRankId === 'string' &&
      typeof hop.fromName === 'string' &&
      typeof hop.toName === 'string' &&
      isFiniteNumber(hop.fareZar) &&
      Array.isArray(points) &&
      points.length >= 2 &&
      points.every(
        (point) =>
          typeof point === 'object' &&
          point !== null &&
          isFiniteNumber((point as Record<string, unknown>).lat) &&
          isFiniteNumber((point as Record<string, unknown>).lng),
      )
    );
  });
}

/**
 * Rank autocomplete. Raises on failure instead of quietly showing the seeded
 * ranks: an empty suggestion list and a broken API must not look the same.
 */
export async function searchRanks(query: string): Promise<RankSuggestion[]> {
  if (SAMPLE_DATA) return stubSearchRanks(query);

  const response = await request(`/ranks?q=${encodeURIComponent(query)}`);
  if (response.status !== 200) throw httpFailure('/ranks', response);
  if (!Array.isArray(response.body) || !response.body.every(isRankSuggestion)) {
    throw new ApiError('invalid-response', 'GET /ranks did not return a list of ranks', 200);
  }
  return response.body;
}

export interface PlanCallResult {
  /** null only for a real "no route between these ranks" answer. */
  plan: PlanResult | null;
  source: PlanSource;
}

/**
 * Plan a journey. A 404 means "no route", an empty plan and nothing else; any
 * other failure raises so the screen can offer a retry.
 */
export async function planJourney(
  fromRankId: string,
  toRankId: string,
  priority: PlanPriority = 'cheapest',
): Promise<PlanCallResult> {
  if (SAMPLE_DATA) {
    return { plan: buildFixturePlan(fromRankId, toRankId, priority), source: 'fixtures' };
  }

  const response = await request('/routes/plan', {
    method: 'POST',
    body: JSON.stringify({ fromRankId, toRankId, priority }),
  });
  if (response.status === 404) return { plan: null, source: 'api' };
  if (response.status !== 200) throw httpFailure('/routes/plan', response);
  if (!isPlanResult(response.body)) {
    throw new ApiError('invalid-response', 'POST /routes/plan returned an unreadable plan', 200);
  }
  return { plan: response.body, source: 'api' };
}

/**
 * Reports a demand signal for the searched corridor. Resolves true only when
 * the API accepted the signal — the caller shows the result, so an offline
 * tap must not claim "marshals notified".
 */
export async function reportDemand(fromRankId: string, toRankId: string): Promise<boolean> {
  if (SAMPLE_DATA) return true;
  try {
    const response = await request('/demand', {
      method: 'POST',
      body: JSON.stringify({ from_rank_id: fromRankId, to_rank_id: toRankId }),
    });
    return response.status === 201 || response.status === 200;
  } catch {
    return false;
  }
}

function isDemandCorridor(value: unknown): boolean {
  const corridor = asRecord(value);
  return Boolean(
    corridor &&
      typeof corridor.fromRankId === 'string' &&
      typeof corridor.toRankId === 'string' &&
      isFiniteNumber(corridor.signals) &&
      typeof corridor.highDemand === 'boolean',
  );
}

function isDemandRank(value: unknown): boolean {
  const rank = asRecord(value);
  return Boolean(
    rank &&
      typeof rank.rankId === 'string' &&
      isFiniteNumber(rank.signals) &&
      typeof rank.highDemand === 'boolean',
  );
}

/**
 * Shape check for GET /demand. The badge only reads the flags, but a payload
 * with the wrong keys would badge the wrong corridor, so the fields it reads
 * are required rather than defaulted.
 */
function isDemandSummary(value: unknown): value is DemandSummaryResponse {
  const summary = asRecord(value);
  if (!summary) return false;
  return (
    isFiniteNumber(summary.windowHours) &&
    isFiniteNumber(summary.totalSignals) &&
    isFiniteNumber(summary.highDemandThreshold) &&
    Array.isArray(summary.corridors) &&
    summary.corridors.every(isDemandCorridor) &&
    Array.isArray(summary.ranks) &&
    summary.ranks.every(isDemandRank)
  );
}

/**
 * Current demand across the network. Returns null instead of raising: demand
 * is decoration on a journey that is already planned, and a failed lookup must
 * not replace a working plan with an error screen. A null here means "no badge".
 */
export async function fetchDemand(hours = 24): Promise<DemandSummaryResponse | null> {
  if (SAMPLE_DATA) return buildFixtureDemand(hours);
  try {
    const response = await request(`/demand?hours=${hours}`);
    if (response.status !== 200) return null;
    return isDemandSummary(response.body) ? response.body : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Marshal console. These calls do raise on failure: the operator is staring at
// the result of the write and needs to know it did not land.
// ---------------------------------------------------------------------------

/** Header carrying the shared secret (MARSHAL_TOKEN in services/api/.env). */
const MARSHAL_TOKEN_HEADER = 'x-marshal-token';

function marshalHeaders(token: string): Record<string, string> {
  return { [MARSHAL_TOKEN_HEADER]: token.trim() };
}

function isMarshalRoute(value: unknown): boolean {
  const route = asRecord(value);
  return Boolean(
    route &&
      typeof route.id === 'string' &&
      typeof route.fromRankId === 'string' &&
      typeof route.toRankId === 'string' &&
      isFiniteNumber(route.fareZar) &&
      isFiniteNumber(route.minutes) &&
      typeof route.isBlocked === 'boolean' &&
      typeof route.hasPath === 'boolean',
  );
}

/** Every route the marshals manage, with the capabilities the DB actually has. */
export async function listMarshalRoutes(token: string): Promise<MarshalRouteListResponse> {
  const response = await request('/marshal/routes', { headers: marshalHeaders(token) });
  if (response.status !== 200) throw httpFailure('/marshal/routes', response);

  const body = asRecord(response.body);
  const capabilities = asRecord(body?.capabilities);
  if (!body || !capabilities || !Array.isArray(body.routes) || !body.routes.every(isMarshalRoute)) {
    throw new ApiError('invalid-response', 'GET /marshal/routes returned an unreadable route list', 200);
  }
  return {
    routes: body.routes as MarshalRoute[],
    capabilities: {
      hasSource: capabilities.hasSource === true,
      hasUpdatedAt: capabilities.hasUpdatedAt === true,
    },
  };
}

/** Create or update one directed route. The API generates the id when absent. */
export async function saveMarshalRoute(
  token: string,
  input: MarshalRouteInput,
): Promise<MarshalWriteResult> {
  const response = await request('/marshal', {
    method: 'PUT',
    headers: marshalHeaders(token),
    body: JSON.stringify(input),
  });
  if (response.status !== 200) throw httpFailure('/marshal', response);

  const body = asRecord(response.body);
  if (!body || typeof body.id !== 'string') {
    throw new ApiError('invalid-response', 'PUT /marshal did not return the saved route id', 200);
  }
  return {
    message: typeof body.message === 'string' ? body.message : 'Route saved',
    id: body.id,
    warnings: asStringArray(body.warnings),
  };
}

/**
 * Toggle a strike block. Defaults to scope 'both' because a blocked service is
 * not direction-specific; pass 'one' for a genuine one-way closure.
 */
export async function setRouteBlocked(
  token: string,
  routeId: string,
  isBlocked: boolean,
  scope: 'both' | 'one' = 'both',
): Promise<MarshalBlockResult> {
  const path = `/marshal/${encodeURIComponent(routeId)}/block`;
  const query = scope === 'one' ? '?scope=one' : '';
  const response = await request(`${path}${query}`, {
    method: 'PATCH',
    headers: marshalHeaders(token),
    body: JSON.stringify({ is_blocked: isBlocked }),
  });
  if (response.status !== 200) throw httpFailure(path, response);

  const body = asRecord(response.body);
  if (!body || !Array.isArray(body.updatedIds)) {
    throw new ApiError('invalid-response', `${path} did not report which rows changed`, 200);
  }
  return {
    message: typeof body.message === 'string' ? body.message : 'Route block status updated',
    scope: body.scope === 'one' ? 'one' : 'both',
    updatedIds: asStringArray(body.updatedIds),
    warnings: asStringArray(body.warnings),
  };
}
