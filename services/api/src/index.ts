import 'dotenv/config';
import cors from 'cors';
import express, { type Response } from 'express';
import { z } from 'zod';
import type { HealthResponse, PlanPriority, PlanResult } from '@hackathon26/shared';
import { config, hasSupabaseCredentials, marshalAuthEnabled } from './config';
import { probeDatabase } from './db';
import { describeDataLayerError, errorMessage } from './errors';
import { PlanError, planRoute } from './planner';
import { fetchRanks } from './ranks';
import { requireMarshalToken } from './auth';
import demandRoutes from './routes/demand';
import marshalRoutes from './routes/marshal';

/** Runtime copy of the shared PlanPriority union, kept in sync by `satisfies`. */
const PLAN_PRIORITIES = [
  'cheapest',
  'fastest',
  'easiest',
] as const satisfies readonly PlanPriority[];

const planRequestSchema = z.object({
  fromRankId: z.string().min(1),
  toRankId: z.string().min(1),
  priority: z.enum(PLAN_PRIORITIES).optional(),
});

const app = express();
const startedAt = Date.now();

/**
 * CORS: restricted to CORS_ORIGIN when it is set. Reflecting every origin is a
 * localhost convenience only — it lets any web page call the marshal endpoints,
 * which is why the token guard below exists as well.
 */
app.use(cors(config.corsOrigins.length > 0 ? { origin: config.corsOrigins } : undefined));
app.use(express.json());

// Commuter demand (open) and marshal operations (operator token).
app.use('/demand', demandRoutes);
app.use('/marshal', requireMarshalToken, marshalRoutes);

/**
 * Liveness plus a real data-layer probe: credentials being configured is not
 * the same as the database answering, so 'ok' is only reported after a
 * round-trip succeeds. 'degraded' carries the reason and the source class.
 */
app.get('/health', async (_req, res) => {
  const probe = await probeDatabase();
  const body: HealthResponse = {
    status: probe.dataSource === 'supabase' ? 'ok' : 'degraded',
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    dataSource: probe.dataSource,
    ...(probe.message === undefined ? {} : { message: probe.message }),
  };
  res.status(body.status === 'ok' ? 200 : 503).json(body);
});

/**
 * Rank lookup for the search box: ?q=<fragment> matches rank names or their
 * town/city (partial, case-insensitive) so "Pretoria" or "Temba" works too;
 * no query returns the full list for the initial autocomplete population.
 */
app.get('/ranks', async (req, res) => {
  const query = typeof req.query.q === 'string' ? req.query.q : undefined;
  try {
    res.json(await fetchRanks(query));
  } catch (error) {
    sendDataLayerError(res, error);
  }
});

/**
 * Journey planning for the journey-map screen. Body is
 * { fromRankId, toRankId, priority? }; the response is an ordered list of
 * legs (names + geometry + fare) plus the fare total and leg count. No path
 * is a 404 with a clear message, never a partial journey.
 */
app.post('/routes/plan', async (req, res) => {
  const parsed = planRequestSchema.safeParse(req.body);

  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid request body', issues: parsed.error.issues });
    return;
  }

  const { fromRankId, toRankId } = parsed.data;
  // The planner engine returns one option per requested priority; the app
  // asks for exactly one, so that single option is the response.
  const priority: PlanPriority = parsed.data.priority ?? 'cheapest';

  try {
    const plan = await planRoute({ fromRankId, toRankId, priorities: [priority] });
    const option = plan.options[0]!;
    const result: PlanResult = {
      legs: option.legs,
      totalFareZar: option.totalFareZar,
      legCount: option.legs.length,
    };
    res.json(result);
  } catch (error) {
    if (error instanceof PlanError) {
      const label =
        error.status === 404
          ? 'No route found'
          : error.status === 400
            ? 'Invalid request'
            : 'Database not configured';
      res.status(error.status).json({ error: label, message: error.message });
      return;
    }
    sendDataLayerError(res, error);
  }
});

/**
 * Data-layer and engine failures, answered with the status the underlying
 * failure deserves: an unapplied migration, an unreachable project and a
 * genuine bug are three different problems and must not share one label.
 */
function sendDataLayerError(res: Response, error: unknown): void {
  const failure = describeDataLayerError(error);
  res.status(failure.status).json({ error: failure.error, message: errorMessage(error) });
}

app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

app.listen(config.port, () => {
  console.log(`API listening on http://localhost:${config.port}`);
  console.log(
    hasSupabaseCredentials
      ? 'Data source: Supabase'
      : 'Data source: none (set SUPABASE_URL + SUPABASE_SECRET_KEY to use Supabase)',
  );
  if (!marshalAuthEnabled) {
    console.warn(
      'Marshal endpoints are open: set MARSHAL_TOKEN in services/api/.env to require the x-marshal-token header.',
    );
  }
  if (config.corsOrigins.length === 0) {
    console.warn('CORS accepts any origin: set CORS_ORIGIN to a comma-separated list to restrict it.');
  }
});
