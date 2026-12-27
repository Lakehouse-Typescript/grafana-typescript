import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ResourceStoreError, isResourceStoreError,
} from '../src/error-catalog.js';
import { isResourceStoreError as fromRoot } from '../src/index.js';

test('isResourceStoreError matches the public class and statusCode', () => {
  assert.equal(fromRoot, isResourceStoreError);
  const error: unknown = new ResourceStoreError(409, 'Conflict', 'Stale version');
  assert.ok(isResourceStoreError(error));
  assert.ok(isResourceStoreError(error, 409));
  assert.ok(isResourceStoreError(error, -1, 409));
  assert.equal(isResourceStoreError(error, -1), false);
  assert.equal(isResourceStoreError({ statusCode: 409 }), false);
  assert.equal(isResourceStoreError(null), false);
});
