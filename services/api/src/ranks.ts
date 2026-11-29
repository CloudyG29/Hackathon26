import type { RankSearchResult } from '@hackathon26/shared';
import { supabase } from './db';

interface RankRow {
  id: string;
  name: string;
  area: string | null;
  city: string | null;
  lat: number;
  lng: number;
}

/** "Sandton" + "Johannesburg" -> "Sandton, Johannesburg", as the seed files phrase it. */
function areaLabel(row: RankRow): string | undefined {
  const area = row.area?.trim();
  const city = row.city?.trim();
  if (area && city && !area.toLowerCase().includes(city.toLowerCase())) return `${area}, ${city}`;
  return area || city || undefined;
}

/**
 * Ranks for the search box: no query returns the full list (initial
 * autocomplete population); a query matches the rank name, its suburb/locality
 * or its city case-insensitively, so "Sandton" and "Soweto" both work.
 *
 * Place names come from the ranks table itself. The previous version joined the
 * data/seed corpus by id, which silently produced no area at all for any rank
 * the corpus did not contain (every row of the deployed demo corridor).
 */
export async function fetchRanks(query?: string): Promise<RankSearchResult[]> {
  if (!supabase) {
    throw new Error('Supabase credentials are not configured (services/api/.env)');
  }

  const { data, error } = await supabase
    .from('ranks')
    .select('id, name, area, city, lat, lng')
    .order('name', { ascending: true });
  if (error) throw new Error(`${error.code || 'error'}: ${error.message}`);

  const rows = (data ?? []) as RankRow[];
  const search = query?.trim().toLowerCase();

  const matches = search
    ? rows.filter((row) =>
        [row.name, row.area, row.city].some((value) => value?.toLowerCase().includes(search) ?? false),
      )
    : rows;

  return matches.map((row) => ({
    rankId: row.id,
    name: row.name,
    area: areaLabel(row),
    lat: Number(row.lat),
    lng: Number(row.lng),
  }));
}
