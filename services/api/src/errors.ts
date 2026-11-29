/**
 * Classification of data-layer failures.
 *
 * Every endpoint used to answer "Planning unavailable" whatever went wrong, so
 * a dead database, an unapplied migration and a genuine bug all looked the
 * same to the app. These helpers map the underlying PostgREST/Node error text
 * onto a status plus a label a commuter (and the demo operator) can act on.
 */

export interface DataLayerFailure {
  /** HTTP status the endpoint should answer with. */
  status: number;
  /** Short machine-facing label; the detailed message travels separately. */
  error: string;
}

/** Table missing / schema cache stale: migrations or the CSIR import never ran. */
const NOT_PROVISIONED = /PGRST205|PGRST204|does not exist|Could not find the table|schema cache/i;

/** Host or network unreachable: wrong project URL, DNS failure, offline. */
const UNREACHABLE =
  /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|fetch failed|aborted|network/i;

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Status and label for a data-layer failure.
 *
 * Both upstream cases are 503 (the service is up, its dependency is not) and
 * carry different labels; anything unrecognised is a 500 so real bugs are not
 * hidden behind a retryable status.
 */
export function describeDataLayerError(error: unknown): DataLayerFailure {
  const message = errorMessage(error);
  if (NOT_PROVISIONED.test(message)) {
    return { status: 503, error: 'Data not provisioned' };
  }
  if (UNREACHABLE.test(message)) {
    return { status: 503, error: 'Database unreachable' };
  }
  return { status: 500, error: 'Data layer failure' };
}
