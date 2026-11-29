/**
 * Marshal auth tests.
 *
 * The live probe caught this: with MARSHAL_TOKEN unset the running API answered
 * 401 to every /marshal request while boot claimed the endpoints were open, so
 * the whole console was unreachable in the default local setup.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { marshalRequestAllowed } from './auth';

test('no configured token lets a request without a header through', () => {
  // The local demo path: MARSHAL_TOKEN unset means the guard is off.
  assert.equal(marshalRequestAllowed(undefined, undefined), true);
  assert.equal(marshalRequestAllowed('anything', undefined), true);
});

test('a configured token rejects a missing or wrong header', () => {
  assert.equal(marshalRequestAllowed(undefined, 'secret-token'), false);
  assert.equal(marshalRequestAllowed('', 'secret-token'), false);
  assert.equal(marshalRequestAllowed('secret-tokeN', 'secret-token'), false);
  // Different length must be rejected before the constant-time compare.
  assert.equal(marshalRequestAllowed('secret', 'secret-token'), false);
});

test('the matching token is accepted', () => {
  assert.equal(marshalRequestAllowed('secret-token', 'secret-token'), true);
});