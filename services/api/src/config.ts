/** Runtime configuration, read once at boot. */

/**
 * Secret key: Supabase renamed the legacy "service_role" key to "secret"
 * (sb_secret_...). Accept either name so old and new projects both work.
 */
const supabaseSecretKey =
  process.env.SUPABASE_SECRET_KEY ?? process.env.SUPABASE_SERVICE_ROLE_KEY;

/**
 * Browser origins allowed to call the API, from a comma-separated CORS_ORIGIN.
 * Empty means "reflect whatever origin asked", which is fine on localhost but
 * must be set before the API is reachable from anywhere else.
 */
const corsOrigins = (process.env.CORS_ORIGIN ?? '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

export const config = {
  port: Number(process.env.PORT ?? 4000),
  supabaseUrl: process.env.SUPABASE_URL,
  supabaseServiceRoleKey: supabaseSecretKey,
  /** Publishable key (legacy "anon") - for future client-side auth use. */
  supabasePublishableKey: process.env.SUPABASE_PUBLISHABLE_KEY,
  /** JSON Web Key Set, for verifying user JWTs if we add auth. */
  supabaseJwksUrl: process.env.SUPABASE_JWKS_URL,
  /**
   * Shared secret for /marshal writes. When unset the endpoints stay open so a
   * local demo works out of the box; boot prints a warning in that case.
   */
  marshalToken: process.env.MARSHAL_TOKEN?.trim() || undefined,
  corsOrigins,
} as const;

/** True when /marshal requires the x-marshal-token header. */
export const marshalAuthEnabled = Boolean(config.marshalToken);

/** True when the API has enough credentials to talk to Supabase. */
export const hasSupabaseCredentials = Boolean(
  config.supabaseUrl && config.supabaseServiceRoleKey,
);
