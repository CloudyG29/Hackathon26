import { Router } from 'express';
import { z } from 'zod';
import type { DemandSummaryResponse } from '@hackathon26/shared';
import { supabase } from '../db';
import { HIGH_DEMAND_INTENSITY, clampWindowHours, summariseDemand } from '../demand';
import { describeDataLayerError } from '../errors';

const router = Router();

/**
 * One "I want to travel" tap for a corridor.
 *
 * The deployed flat demand_signals table is
 * (id, user_id, from_rank_id, to_rank_id, created_at). The timestamp column
 * used to be read here as `timestamp`, which does not exist, so every GET
 * answered 503 while POST worked — demand was write-only. Keep the column
 * name in one place: it is `created_at`, here and in supabase/migrations.
 */
const demandSchema = z
  .object({
    from_rank_id: z.string().min(1),
    to_rank_id: z.string().min(1),
    user_id: z.string().min(1).optional(),
  })
  .refine((body) => body.from_rank_id !== body.to_rank_id, {
    message: 'from_rank_id and to_rank_id must be different ranks',
    path: ['to_rank_id'],
  });

interface SignalRow {
  from_rank_id: string;
  to_rank_id: string;
  created_at: string;
}

interface RankNameRow {
  id: string;
  name: string;
}

// Record commuter demand
router.post('/', async (req, res) => {
  if (!supabase) {
    return res.status(503).json({ error: 'Database not configured' });
  }

  const parsed = demandSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid body', issues: parsed.error.issues });
  }

  const { from_rank_id, to_rank_id, user_id } = parsed.data;
  const { error } = await supabase.from('demand_signals').insert({
    user_id: user_id ?? 'transitguide-mobile',
    from_rank_id,
    to_rank_id,
  });

  if (error) {
    const failure = describeDataLayerError(`${error.code ?? ''}: ${error.message}`);
    return res.status(failure.status).json({ error: failure.error, message: error.message });
  }

  res.status(201).json({ message: 'Demand signal recorded' });
});

/**
 * Aggregated demand for the last ?hours= (default 24, clamped to a week).
 *
 * Answers two questions the app actually asks: which corridors are hot
 * (`corridors`, busiest first) and which ranks are hot (`ranks`, with an
 * `intensity` against the busiest rank so a badge needs no absolute volume).
 * An empty window is a valid answer with no entries, never an error.
 */
router.get('/', async (req, res) => {
  if (!supabase) {
    return res.status(503).json({ error: 'Database not configured' });
  }

  const windowHours = clampWindowHours(req.query.hours);
  const cutoff = new Date(Date.now() - windowHours * 60 * 60 * 1000).toISOString();

  // Rank names come from the ranks table, not a seed file: the live ids must
  // resolve to their real names or every corridor would show an id.
  const [signals, ranks] = await Promise.all([
    supabase
      .from('demand_signals')
      .select('from_rank_id, to_rank_id, created_at')
      .gte('created_at', cutoff),
    supabase.from('ranks').select('id, name'),
  ]);

  const failure = [signals.error, ranks.error].find(Boolean);
  if (failure) {
    const classified = describeDataLayerError(`${failure.code ?? ''}: ${failure.message}`);
    return res.status(classified.status).json({
      error: classified.error,
      message: failure.message,
    });
  }

  const rows = ((signals.data ?? []) as SignalRow[]).map((row) => ({
    fromRankId: row.from_rank_id,
    toRankId: row.to_rank_id,
  }));
  const names = new Map(((ranks.data ?? []) as RankNameRow[]).map((rank) => [rank.id, rank.name]));
  const aggregation = summariseDemand(rows, names);

  const body: DemandSummaryResponse = {
    windowHours,
    generatedAt: new Date().toISOString(),
    totalSignals: aggregation.totalSignals,
    highDemandThreshold: HIGH_DEMAND_INTENSITY,
    corridors: aggregation.corridors,
    ranks: aggregation.ranks,
  };
  res.json(body);
});

export default router;