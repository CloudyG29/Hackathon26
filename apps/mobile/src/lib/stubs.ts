/**
 * Sample-mode rank search matching the agreed backend contract exactly.
 *
 * Only reachable when EXPO_PUBLIC_USE_SAMPLE_DATA=true; a failed live request
 * raises instead of landing here. The ranks are derived from the seeded
 * corridor in ./fixtures — never invented here — so every id returned by
 * search is one the fixture planner understands: pick "Hammanskraal Station"
 * in sample mode and the journey plans end to end for that rank pair.
 */

import type { RankSuggestion } from '@hackathon26/shared';
import { RANKS } from './fixtures';

export const STUB_RANKS: RankSuggestion[] = RANKS.map((rank) => ({
  rankId: rank.id,
  name: rank.name,
  area: rank.area,
  lat: rank.location.latitude,
  lng: rank.location.longitude,
}));

/** Search over the fixture rank list (same intent as GET /ranks?q=): the query
 * matches a rank name or its town/city, like the real endpoint. */
export function stubSearchRanks(query: string): RankSuggestion[] {
  const q = query.trim().toLowerCase();
  if (!q) return STUB_RANKS;
  return STUB_RANKS.filter(
    (r) => r.name.toLowerCase().includes(q) || (r.area?.toLowerCase().includes(q) ?? false),
  );
}
