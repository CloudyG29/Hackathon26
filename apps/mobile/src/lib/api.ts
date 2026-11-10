/**
 * API client for the journey screen.
 *
 * Contract (agreed with the backend team):
 *   GET  /ranks?q=<text>          -> [{ rankId, name, area?, lat, lng }, ...]
 *   POST /routes/plan             -> { legs, totalFareZar, legCount } | 404
 *   Request body: { fromRankId, toRankId, priority? }
 *   POST /demand                  -> { message } (one demand signal per call)
 *   Request body: { from_rank_id, to_rank_id }
 *
 * Live data is the only default: a failed call raises an ApiError the screen
 * turns into a visible message. Sample data is opt-in and never substitutes
 * itself — set EXPO_PUBLIC_USE_SAMPLE_DATA=true (see .env.example) and plans
 * come from the seeded fixtures, always labelled as sample data on screen.
 *
 * Default base URL: the Android emulator cannot reach the dev machine via
 * localhost, so it gets the 10.0.2.2 host alias instead (see .env.example).
 */

import { Platform } from 'react-native';
import type { PlanPriority, PlanResult, RankSuggestion } from '@hackathon26/shared';
import { buildFixturePlan } from './fixtures';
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

export const apiBaseUrl =
  process.env.EXPO_PUBLIC_API_URL ??
  (Platform.OS === 'android' ? 'http://10.0.2.2:4000' : 'http://localhost:4000');

// The mobile app speaks the same wire shapes as the backend, straight from
// the shared package.
export type { PlanPriority, PlanResult, RankSuggestion };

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
