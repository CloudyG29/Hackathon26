/**
 * Shared domain model for the long-distance commuter navigator.
 *
 * This package is intentionally TYPES-ONLY. Type-only symbols are erased at
 * build time, so the mobile bundler never has to resolve any runtime code from
 * another workspace. When you need runtime helpers (fare maths, formatters),
 * add them here — Expo's monorepo support already watches this folder.
 */

/** How a single leg of a journey is travelled. */
export type TransportMode =
  | 'long_distance_taxi'
  | 'mini_bus_taxi'
  | 'local_bus'
  | 'metro_train'
  | 'walk';

export interface GeoPoint {
  latitude: number;
  longitude: number;
}

/**
 * A place a commuter can get on, get off, or change vehicles.
 * Covers long-distance taxi ranks, bus terminals and interchanges.
 */
export interface Rank {
  id: string;
  name: string;
  /** e.g. "Bree Street Taxi Rank, Johannesburg" */
  area?: string;
  location: GeoPoint;
  /** Which vehicle types depart from here. Used to match valid transfers. */
  modes: TransportMode[];
  /**
   * Visual landmark guidance for first-time visitors.
   * e.g. "Look for the yellow container stalls on the north side."
   */
  landmarkNotes?: string;
  /** Photo of the rank entrance / boarding area. */
  landmarkPhotoUrl?: string;
  /** Paid facilities: toilets, guarded parking, indoor waiting area. */
  facilities?: string[];
  /** Formal rank vs informal roadside loading point (from the facility survey). */
  kind?: 'formal' | 'informal';
}

/** One hop of a journey, from one rank to the next. */
export interface Leg {
  id: string;
  mode: TransportMode;
  fromRankId: string;
  toRankId: string;
  /** Fare in South African rand for this leg only. */
  fareZar: number;
  estimatedMinutes: number;
  distanceKm?: number;
  /** 0..1 — how often this leg runs on schedule. Drives the "reliable" ranking. */
  reliability?: number;
  /** True when a vehicle only departs once full (common for long-distance taxis). */
  departsWhenFull?: boolean;
  /** Geometric path between the two ranks, for drawing the map line. */
  path?: GeoPoint[];
  /** The taxi route this hop belongs to, when the hop came from route data. */
  routeId?: string;
  /** Direction of travel along the parent taxi route. */
  direction?: 'out' | 'return';
}

/** What a commuter must physically do at a change-over, and what to watch for. */
export interface Transfer {
  rankId: string;
  /** Walking time between the drop-off and the next boarding point. */
  walkMinutes?: number;
  /** e.g. "Ask for the Mbombela-bound row, not the local row." */
  instructions?: string;
  landmarkNotes?: string;
}

/** Historical multi-priority tags from the master option-cards UI. */
export type RoutePriority = 'cheapest' | 'fastest' | 'easiest' | 'safest';

/** A complete journey from origin to destination. */
export interface RouteOption {
  id: string;
  /** Human label shown on the card, e.g. "Cheapest route". */
  label: string;
  /** Which priorities this option satisfies — one option can satisfy several. */
  tags: RoutePriority[];
  legs: Leg[];
  transfers: Transfer[];
  totalFareZar: number;
  /**
   * Cash the commuter should actually carry. Usually higher than totalFareZar
   * because change is scarce and fares are rounded up to the nearest note/coin.
   */
  cashNeededZar: number;
  totalMinutes: number;
  totalDistanceKm: number;
  transferCount: number;
}

/** Per-leg fare lines, so the user sees exactly what they are paying for. */
export interface FareLineItem {
  legId: string;
  mode: TransportMode;
  fromName: string;
  toName: string;
  fareZar: number;
}

export interface FareBreakdown {
  lineItems: FareLineItem[];
  totalFareZar: number;
  cashNeededZar: number;
  /** Practical warnings, e.g. "Operators rarely have change before 06:00." */
  notes?: string[];
}

/** An endpoint of a journey: either a known rank or a free-text/geo location. */
export interface JourneyEndpoint {
  label: string;
  rankId?: string;
  location?: GeoPoint;
}

/**
 * Journey-map API contract (GET /ranks, POST /routes/plan).
 *
 * These are the exact wire shapes the backend serves and the mobile app is
 * built against. The short field names (rankId/lat/lng) deliberately differ
 * from the fuller domain model above — rename only in agreement with the
 * mobile team.
 */

/** One rank as returned by GET /ranks (search field + autocomplete list). */
export interface RankSuggestion {
  rankId: string;
  name: string;
  /** Town/city context ("Temba, Hammanskraal"). Search matches it too. */
  area?: string;
  lat: number;
  lng: number;
}

/** Wire-format geographic point used in journey-map payloads. */
export interface LatLng {
  lat: number;
  lng: number;
}

/**
 * Priorities the planner supports today: cheapest (fare), fastest (time) and
 * easiest (fewest taxi changes). 'safest' needs time-of-day reliability
 * weighting the engines do not model yet — see RoutePriority.
 */
export type PlanPriority = Exclude<RoutePriority, 'safest'>;

/** Request body for POST /routes/plan. */
export interface PlanJourneyRequest {
  fromRankId: string;
  toRankId: string;
  /** Defaults to "cheapest" when omitted. */
  priority?: PlanPriority;
}

/**
 * One ordered leg of a planned journey (the wire shape engines and the API
 * emit for POST /routes/plan options). Unlike `Leg` (catalogue shape), a
 * planned leg is already resolved: geometry, fare and, when known, duration
 * and mode.
 */
export interface PlanLeg {
  fromRankId: string;
  /** Rank name, for the leg-by-leg breakdown list. */
  fromName: string;
  toRankId: string;
  toName: string;
  /** The leg's geometry ({lat,lng} points), for drawing the map line. */
  path: LatLng[];
  /** Fare in rand, including the planner's imputed value for unknown fares. */
  fareZar: number;
  /** Traversal minutes. Present only when the source duration is known. */
  minutes?: number;
  /** Vehicle type, when the data carries one. */
  mode?: TransportMode;
}

/** Response body for POST /routes/plan (200 OK; a 404 carries { error, message }). */
export interface PlanResult {
  legs: PlanLeg[];
  totalFareZar: number;
  legCount: number;
}

// ---------------------------------------------------------------------------
// Deprecated aliases for the names above. Kept so services/api keeps
// compiling against the renamed contract types — do not use in new code.
// ---------------------------------------------------------------------------

/** @deprecated Use {@link RankSuggestion}. */
export type RankSearchResult = RankSuggestion;

/** @deprecated Use {@link PlanLeg}. */
export type PlanJourneyLeg = PlanLeg;

/** @deprecated Use {@link PlanResult}. */
export type PlanJourneyResponse = PlanResult;

/** A taxi association: the operator behind one or more taxi routes. */
export interface TaxiAssociation {
  id: string;
  name: string;
}

/** Distance band of a taxi route, from the route survey. */
export type TaxiRouteCategory = 'short' | 'medium' | 'long';

/**
 * A taxi route as a marshal manages it: a named service between two ranks,
 * operated by one association. Each route carries two directed legs ("out" and
 * "return") because fares and travel times differ by direction. Blocking a
 * route (strike) disables both legs at once.
 */
export interface TaxiRoute {
  id: string;
  /** Human label, e.g. "Marabastad ↔ Marble Hall". */
  label: string;
  associationId?: string;
  category: TaxiRouteCategory;
  mode: TransportMode;
  /** Seats per vehicle: 9 = minibus, 15 = quantum/sprinter. */
  seats?: number;
  /** Strike toggle. Blocked routes are excluded from journey planning. */
  isBlocked: boolean;
  blockedReason?: string;
  blockedAt?: string;
  /** Provenance, e.g. "CSIR taxi route survey (route_id CR0008, 2018-12-07)". */
  sourceNote?: string;
}

/**
 * Demand is stored as one row per "I want to travel" tap on a corridor, and
 * aggregated at read time. This mirrors the flat `demand_signals` table
 * (id, user_id, from_rank_id, to_rank_id, created_at); the API and the mobile
 * app speak the camelCase shapes below.
 */
export interface DemandSignal {
  id: string;
  userId: string;
  fromRankId: string;
  toRankId: string;
  /** ISO timestamp of the tap. */
  createdAt: string;
}

/** One origin → destination corridor inside the demand window. */
export interface DemandCorridor {
  fromRankId: string;
  fromName: string;
  toRankId: string;
  toName: string;
  signals: number;
  /** signals / totalSignals, 0..1. */
  share: number;
  /** signals / busiest corridor's signals, 0..1. Drives the leg badge. */
  intensity: number;
  /** Convenience flag: intensity ≥ DemandSummaryResponse.highDemandThreshold. */
  highDemand: boolean;
}

/** Demand touching one rank, from either end of a corridor. */
export interface DemandRank {
  rankId: string;
  name: string;
  /** Signals leaving or arriving at this rank in the window. */
  signals: number;
  /** signals / busiest rank's signals, 0..1. */
  intensity: number;
  /** Convenience flag: intensity ≥ DemandSummaryResponse.highDemandThreshold. */
  highDemand: boolean;
}

/** Shape returned by GET /demand?hours=<n>. */
export interface DemandSummaryResponse {
  windowHours: number;
  generatedAt: string;
  totalSignals: number;
  /** The threshold `highDemand` was computed with, so the app cannot disagree. */
  highDemandThreshold: number;
  /** Busiest corridor first. */
  corridors: DemandCorridor[];
  /** Busiest rank first; only ranks with at least one signal appear. */
  ranks: DemandRank[];
}

/**
 * @deprecated The CSIR importer's demand row, written for the abandoned
 * association schema (route_id / rank_id / passengers / signal_at). The
 * deployed flat table stores `DemandSignal` instead; only
 * services/api/src/scripts/import-csir.ts still speaks this shape.
 */
export interface LegacyDemandSignal {
  id: string;
  routeId?: string;
  rankId?: string;
  direction?: 'out' | 'return';
  passengers: number;
  signalAt: string;
  source: string;
}

/**
 * One route row as the marshal console lists it (GET /marshal/routes). Named
 * after the flat `routes` table so a marshal can map a row back to the DB.
 */
export interface MarshalRoute {
  id: string;
  fromRankId: string;
  fromName: string;
  toRankId: string;
  toName: string;
  fareZar: number;
  minutes: number;
  isBlocked: boolean;
  /** False means the row has no surveyed geometry (the map draws a straight line). */
  hasPath: boolean;
  /** Fare provenance: 'csir' survey, 'personal' verified, 'community', or null. */
  source: string | null;
  /** ISO timestamp of the last write; null when the column is absent. */
  updatedAt: string | null;
}

/** Shape returned by GET /marshal/routes. */
export interface MarshalRouteListResponse {
  routes: MarshalRoute[];
  /**
   * Optional columns the connected database does not have yet. The console
   * shows this as "apply the migration" instead of silently dropping data.
   */
  capabilities: {
    hasSource: boolean;
    hasUpdatedAt: boolean;
  };
}

/** Body for PUT /marshal (create or update one directed route). */
export interface MarshalRouteInput {
  id?: string;
  fromRankId: string;
  toRankId: string;
  fareZar: number;
  minutes: number;
  isBlocked?: boolean;
  /**
   * Surveyed geometry ({lat,lng}). Omit to leave any existing geometry
   * untouched (the upsert only writes the columns it is sent); null clears it.
   */
  path?: LatLng[] | null;
}

/** Response body for PUT /marshal. */
export interface MarshalWriteResult {
  message: string;
  /** The row's id — generated by the API when the input carried none. */
  id: string;
  /** Non-fatal problems, e.g. the database lacks source/updated_at columns. */
  warnings: string[];
}

/** Response body for PATCH /marshal/:id/block. */
export interface MarshalBlockResult {
  message: string;
  /** 'both' also blocked the reverse pair. */
  scope: 'both' | 'one';
  /** Every row the call actually changed. */
  updatedIds: string[];
  warnings: string[];
}

/** Shape returned by GET /health on the API. */
export interface HealthResponse {
  /** 'ok' only when a live database round-trip succeeded. */
  status: 'ok' | 'degraded';
  uptimeSeconds: number;
  /**
   * Where data actually comes from: 'fixtures' = no credentials configured,
   * 'not-provisioned' = reachable but the tables are missing,
   * 'unreachable' = credentials set but the project cannot be reached.
   */
  dataSource: 'supabase' | 'fixtures' | 'not-provisioned' | 'unreachable';
  /** Why the source is not 'supabase'; absent when the probe succeeded. */
  message?: string;
}
