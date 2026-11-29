import { timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';
import { config } from './config';

/**
 * Shared-secret guard for the marshal endpoints.
 *
 * Before this existed, anyone who could reach the API could block a corridor
 * or create a route with an invented fare, and `cors()` let any web page do it
 * from a browser. A single operator token is the least that stops that; it is
 * not a substitute for per-user auth.
 *
 * When MARSHAL_TOKEN is unset the guard passes every request so a local demo
 * still works — index.ts prints a warning at boot in that case.
 */

/** Constant-time comparison that does not leak the expected length. */
function tokenMatches(provided: string, expected: string): boolean {
  const providedBytes = Buffer.from(provided, 'utf8');
  const expectedBytes = Buffer.from(expected, 'utf8');
  if (providedBytes.length !== expectedBytes.length) return false;
  return timingSafeEqual(providedBytes, expectedBytes);
}

function presentedToken(authorization: string | undefined, header: string | undefined): string | undefined {
  if (header) return header;
  if (!authorization) return undefined;
  return authorization.replace(/^Bearer\s+/i, '');
}

/**
 * The guard's whole rule, as a pure function: with no token configured every
 * request passes (the local demo), otherwise the presented token must match.
 * Exported so the decision can be tested without an Express request.
 */
export function marshalRequestAllowed(
  presented: string | undefined,
  expected: string | undefined,
): boolean {
  if (!expected) return true;
  if (presented === undefined) return false;
  return tokenMatches(presented, expected);
}

export const requireMarshalToken: RequestHandler = (req, res, next) => {
  const presented = presentedToken(req.get('authorization'), req.get('x-marshal-token'));
  if (marshalRequestAllowed(presented, config.marshalToken)) {
    next();
    return;
  }
  res.status(401).json({
    error: 'Unauthorized',
    message:
      'Send the marshal token as the x-marshal-token header (MARSHAL_TOKEN in services/api/.env).',
  });
};