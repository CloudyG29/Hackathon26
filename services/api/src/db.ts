import { createClient } from '@supabase/supabase-js';
import { config, hasSupabaseCredentials } from './config';
import { describeDataLayerError, errorMessage } from './errors';

/**
 * Server-side Supabase client, or null when env vars are missing so the API can
 * still boot against local fixtures during development.
 *
 * Uses the service-role key to sidestep row-level security for the hackathon.
 * Before real users touch this, switch to per-request clients carrying the
 * caller's access token.
 */
export const supabase = hasSupabaseCredentials
  ? createClient(config.supabaseUrl!, config.supabaseServiceRoleKey!, {
      auth: { persistSession: false },
    })
  : null;

/** Where the API's data actually comes from, as reported by GET /health. */
export type DataSourceStatus = 'supabase' | 'fixtures' | 'not-provisioned' | 'unreachable';

export interface DatabaseProbe {
  dataSource: DataSourceStatus;
  /** Why the source is not plain 'supabase'; absent when the probe succeeded. */
  message?: string;
}

/** Upper bound on the health probe so a black-holed host cannot stall /health. */
const PROBE_TIMEOUT_MS = 3000;

/**
 * Round-trip check against the configured project. Credentials being present
 * is not the same as the database being reachable or provisioned — the API
 * used to report 'ok' while every query failed with ENOTFOUND.
 */
export async function probeDatabase(): Promise<DatabaseProbe> {
  if (!supabase) {
    return {
      dataSource: 'fixtures',
      message: 'SUPABASE_URL and SUPABASE_SECRET_KEY are not set (see services/api/.env.example)',
    };
  }

  try {
    const { error } = await supabase
      .from('ranks')
      .select('id')
      .limit(1)
      .abortSignal(AbortSignal.timeout(PROBE_TIMEOUT_MS));

    if (!error) return { dataSource: 'supabase' };

    const detail = error.code ? `${error.code}: ${error.message}` : error.message;
    const failure = describeDataLayerError(detail);
    return {
      dataSource: failure.error === 'Data not provisioned' ? 'not-provisioned' : 'unreachable',
      message: detail,
    };
  } catch (error) {
    return { dataSource: 'unreachable', message: errorMessage(error) };
  }
}
