import type { PlanResult } from '@hackathon26/shared';
import type { PlanSource } from './api';

export interface SavedPlan {
  plan: PlanResult;
  /** Free-text endpoints the user searched, for the breakdown header. */
  fromLabel: string;
  toLabel: string;
  source: PlanSource;
}

/**
 * Module-level cache of the most recent plan. Keeps navigation params down
 * to nothing while the route screen pulls the full payload from here.
 * Resets when the app reloads — the route screen degrades to a
 * "plan expired" state instead of crashing.
 */
let saved: SavedPlan | null = null;

/**
 * A stored plan must be drawable: the breakdown screen indexes legs and paths
 * without guards, so half-parsed data would crash it. Anything that fails these
 * checks is treated as "no plan" and the screen offers a fresh search.
 */
function isDrawable(plan: PlanResult): boolean {
  return (
    Array.isArray(plan.legs) &&
    plan.legs.length > 0 &&
    Number.isFinite(plan.totalFareZar) &&
    plan.legs.every(
      (leg) =>
        typeof leg.fromRankId === 'string' &&
        typeof leg.toRankId === 'string' &&
        Number.isFinite(leg.fareZar) &&
        Array.isArray(leg.path) &&
        leg.path.length >= 2,
    )
  );
}

export function savePlan(next: SavedPlan): void {
  saved = next;
}

export function loadPlan(): SavedPlan | null {
  if (saved && !isDrawable(saved.plan)) saved = null;
  return saved;
}

export function clearPlan(): void {
  saved = null;
}
