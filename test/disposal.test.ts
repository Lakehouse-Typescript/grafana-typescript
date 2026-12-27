import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SqliteDatabase, AlertRuleEvaluator, AlertingConfigSyncWorker } from '../src/index.js';

test('SqliteDatabase forwards close failures on disposal', () => {
  const resource = Object.create(SqliteDatabase.prototype);
  const failure = new Error('Cleanup failed');
  let calls = 0;
  resource.close = () => {
    calls++;
    throw failure;
  };
  assert.throws(() => resource[Symbol.dispose](), error => error === failure);
  assert.equal(calls, 1);
});

test('AlertRuleEvaluator forwards stop failures on disposal', async () => {
  const resource = Object.create(AlertRuleEvaluator.prototype);
  const failure = new Error('Cleanup failed');
  let calls = 0;
  resource.stop = async () => {
    calls++;
    throw failure;
  };
  await assert.rejects(resource[Symbol.asyncDispose](), error => error === failure);
  assert.equal(calls, 1);
});

test('AlertingConfigSyncWorker forwards stop failures on disposal', () => {
  const resource = Object.create(AlertingConfigSyncWorker.prototype);
  const failure = new Error('Cleanup failed');
  let calls = 0;
  resource.stop = () => {
    calls++;
    throw failure;
  };
  assert.throws(() => resource[Symbol.dispose](), error => error === failure);
  assert.equal(calls, 1);
});
