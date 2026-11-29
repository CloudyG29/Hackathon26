import { randomUUID } from 'node:crypto';
import { Router, type Response } from 'express';
import { z } from 'zod';
import type { MarshalRoute, MarshalRouteListResponse } from '@hackathon26/shared';
import { supabase } from '../db';
import { describeDataLayerError, errorMessage } from '../errors';

const router = Router();

/**
 * Marshal (operator) endpoints: list routes, create/update one directed route,
 * toggle a strike block.
 *
 * The flat `routes` table is (id, from_rank_id, to_rank_id, fare, time_mins,
 * is_blocked, path) plus two columns added later by migration 0004: `source`
 * (fare provenance) and `updated_at`. This module never assumes those two
 * exist — a database that has not had the migration still accepts writes, the
 * operator just loses provenance until it is applied.
 */

/** The subset of a PostgREST error this module reacts to. */
interface DataError {
  code?: string;
  message: string;
}

const PROVENANCE_WARNING =
  'Saved without source/updated_at: the database has not had supabase/migrations/0004_flat_schema_upserts.sql applied yet.';

const latLngSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

const routeWriteSchema = z
  .object({
    id: z.string().min(1).optional(),
    fromRankId: z.string().min(1),
    toRankId: z.string().min(1),
    fareZar: z.number().min(0),
    minutes: z.number().positive(),
    isBlocked: z.boolean().optional(),
    /** Surveyed geometry; omitted or null means the map falls back to a line. */
    path: z.array(latLngSchema).min(2).nullable().optional(),
  })
  .refine((body) => body.fromRankId !== body.toRankId, {
    message: 'A route needs two different ranks',
    path: ['toRankId'],
  });

/** PostgREST says PGRST204 / 42703 when a selected or written column is absent. */
function isMissingColumn(error: DataError): boolean {
  if (error.code === 'PGRST204' || error.code === '42703') return true;
  return /column .* does not exist|could not find the .* column|schema cache/i.test(error.message);
}

function asError(error: DataError): Error {
  return new Error(error.code ? `${error.code}: ${error.message}` : error.message);
}

/**
 * Run a write with the provenance columns, retrying without them when the
 * database predates the migration. `withoutProvenance` lets the response say
 * so instead of quietly dropping the information.
 */
interface WriteOutcome<Row> {
  data: Row[] | null;
  error: DataError | null;
}

interface RouteRow {
  id: string;
  from_rank_id: string;
  to_rank_id: string;
  fare: number;
  time_mins: number;
  is_blocked: boolean;
  path: unknown;
  source?: string | null;
  updated_at?: string | null;
}

interface RankNameRow {
  id: string;
  name: string;
}

interface RouteRows {
  rows: RouteRow[];
  hasSource: boolean;
  hasUpdatedAt: boolean;
}

async function loadRouteRows(): Promise<RouteRows> {
  if (!supabase) throw new Error('Database not configured');

  const full = await supabase
    .from('routes')
    .select('id, from_rank_id, to_rank_id, fare, time_mins, is_blocked, path, source, updated_at')
    .order('from_rank_id');

  if (!full.error) {
    return { rows: (full.data ?? []) as RouteRow[], hasSource: true, hasUpdatedAt: true };
  }
  if (!isMissingColumn(full.error)) throw asError(full.error);

  const base = await supabase
    .from('routes')
    .select('id, from_rank_id, to_rank_id, fare, time_mins, is_blocked, path')
    .order('from_rank_id');
  if (base.error) throw asError(base.error);

  return { rows: (base.data ?? []) as RouteRow[], hasSource: false, hasUpdatedAt: false };
}

function fail(res: Response, error: unknown): void {
  const failure = describeDataLayerError(error);
  res.status(failure.status).json({ error: failure.error, message: errorMessage(error) });
}

function notConfigured(res: Response): void {
  res.status(503).json({ error: 'Database not configured' });
}

/**
 * The marshal's route list. Until this existed the only way to learn a route
 * id (needed for the block toggle) was to open the database, which made the
 * working endpoint unusable in practice.
 */
router.get('/routes', async (_req, res) => {
  if (!supabase) return notConfigured(res);

  try {
    const [routeRows, ranks] = await Promise.all([
      loadRouteRows(),
      supabase.from('ranks').select('id, name'),
    ]);
    if (ranks.error) throw asError(ranks.error);

    const names = new Map(
      ((ranks.data ?? []) as RankNameRow[]).map((rank) => [rank.id, rank.name]),
    );
    const routes: MarshalRoute[] = routeRows.rows.map((row) => ({
      id: row.id,
      fromRankId: row.from_rank_id,
      fromName: names.get(row.from_rank_id) ?? row.from_rank_id,
      toRankId: row.to_rank_id,
      toName: names.get(row.to_rank_id) ?? row.to_rank_id,
      fareZar: row.fare,
      minutes: row.time_mins,
      isBlocked: row.is_blocked,
      hasPath: Array.isArray(row.path) && row.path.length >= 2,
      source: row.source ?? null,
      updatedAt: row.updated_at ?? null,
    }));

    const body: MarshalRouteListResponse = {
      routes,
      capabilities: { hasSource: routeRows.hasSource, hasUpdatedAt: routeRows.hasUpdatedAt },
    };
    res.json(body);
  } catch (error) {
    fail(res, error);
  }
});

/**
 * Create or update one directed route.
 *
 * Body is camelCase (shared MarshalRouteInput). Two behaviours changed from
 * the previous version, which always answered 503: `taxi_association` is no
 * longer sent (the flat table has no such column), and `path` is written when
 * supplied so a new route is not silently drawn as a straight line.
 */
router.put('/', async (req, res) => {
  const db = supabase;
  if (!db) return notConfigured(res);

  const parsed = routeWriteSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid body', issues: parsed.error.issues });
  }

  // An upsert merges on the primary key, so the row needs one: without it the
  // database generates an id the caller never learns and the block toggle can
  // never address the row again.
  const id = parsed.data.id ?? randomUUID();
  const base: Record<string, unknown> = {
    id,
    from_rank_id: parsed.data.fromRankId,
    to_rank_id: parsed.data.toRankId,
    fare: parsed.data.fareZar,
    time_mins: parsed.data.minutes,
    is_blocked: parsed.data.isBlocked ?? false,
  };
  // Geometry is only written when the caller sent it: an upsert updates just
  // the columns it receives, so a fare-only edit from the marshal console must
  // omit `path` or it would erase the surveyed line. An explicit null clears it.
  if (parsed.data.path !== undefined) base.path = parsed.data.path;

  try {
    let saved = (await db
      .from('routes')
      .upsert({ ...base, source: 'personal', updated_at: new Date().toISOString() })
      .select('id')) as WriteOutcome<{ id: string }>;
    let withoutProvenance = false;

    if (saved.error && isMissingColumn(saved.error)) {
      saved = (await db.from('routes').upsert(base).select('id')) as WriteOutcome<{ id: string }>;
      withoutProvenance = true;
    }
    if (saved.error) throw asError(saved.error);

    const persisted = (saved.data ?? [])[0];
    res.json({
      message: 'Route saved',
      id: persisted?.id ?? id,
      warnings: withoutProvenance ? [PROVENANCE_WARNING] : [],
    });
  } catch (error) {
    fail(res, error);
  }
});

/**
 * Toggle a strike block.
 *
 * `?scope=both` (the default) blocks the reverse pair too, because a blocked
 * taxi service is not direction-specific and the shared TaxiRoute contract
 * says blocking disables both legs. Pass ?scope=one for a genuine
 * one-direction closure.
 */
router.patch('/:id/block', async (req, res) => {
  const db = supabase;
  if (!db) return notConfigured(res);

  const { id } = req.params;
  const requested = req.body?.is_blocked ?? req.body?.isBlocked;
  if (typeof requested !== 'boolean') {
    return res.status(400).json({ error: 'is_blocked must be a boolean' });
  }

  const scope = req.query.scope === 'one' ? 'one' : 'both';
  const base: Record<string, unknown> = { is_blocked: requested };

  try {
    // select() echoes the updated rows, which is how a missing id is detected:
    // an update that matches nothing still reports success otherwise.
    type BlockedRow = { id: string; from_rank_id: string; to_rank_id: string };
    let updated = (await db
      .from('routes')
      .update({ ...base, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select('id, from_rank_id, to_rank_id')) as WriteOutcome<BlockedRow>;
    let withoutProvenance = false;

    if (updated.error && isMissingColumn(updated.error)) {
      updated = (await db
        .from('routes')
        .update(base)
        .eq('id', id)
        .select('id, from_rank_id, to_rank_id')) as WriteOutcome<BlockedRow>;
      withoutProvenance = true;
    }
    if (updated.error) throw asError(updated.error);

    const row = (updated.data ?? [])[0];
    if (!row) {
      return res.status(404).json({ error: 'Route not found', message: `No route with id ${id}` });
    }

    const updatedIds = [row.id];
    const warnings = withoutProvenance ? [PROVENANCE_WARNING] : [];

    if (scope === 'both') {
      const mirrorPatch = withoutProvenance
        ? base
        : { ...base, updated_at: new Date().toISOString() };
      const mirror = await db
        .from('routes')
        .update(mirrorPatch)
        .eq('from_rank_id', row.to_rank_id)
        .eq('to_rank_id', row.from_rank_id)
        .select('id');

      if (mirror.error) {
        // The requested row is already blocked; a missing return leg is worth
        // reporting but must not turn the call into a failure.
        warnings.push(`Reverse direction not updated: ${mirror.error.message}`);
      } else {
        updatedIds.push(...((mirror.data ?? []) as Array<{ id: string }>).map((match) => match.id));
      }
    }

    res.json({
      message: `Route block status updated to ${requested}`,
      scope,
      updatedIds,
      warnings,
    });
  } catch (error) {
    fail(res, error);
  }
});

export default router;