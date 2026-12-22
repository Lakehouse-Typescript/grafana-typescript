import assert from "node:assert/strict";
import test from "node:test";

import type { HealthDatabase } from "../src/database/database.js";
import { DatabaseHealth } from "../src/health/database-health.js";

test("caches healthy and failing database checks for the configured duration", async () => {
  let currentTime = 1_000;
  let fail = false;
  let calls = 0;
  const database: HealthDatabase = {
    ping() {
      calls += 1;
      if (fail) {
        throw new Error("database unavailable");
      }
    },
  };
  const health = new DatabaseHealth(database, 5_000, () => currentTime);

  assert.equal(await health.isHealthy(), true);
  fail = true;
  currentTime += 4_999;
  assert.equal(await health.isHealthy(), true);
  assert.equal(calls, 1);

  currentTime += 1;
  assert.equal(await health.isHealthy(), false);
  assert.equal(calls, 2);

  fail = false;
  currentTime += 5_000;
  assert.equal(await health.isHealthy(), true);
  assert.equal(calls, 3);
});

test("shares a database probe across concurrent health requests", async () => {
  let calls = 0;
  let finishProbe: (() => void) | undefined;
  const database: HealthDatabase = {
    async ping() {
      calls += 1;
      await new Promise<void>((resolve) => {
        finishProbe = resolve;
      });
    },
  };
  const health = new DatabaseHealth(database, 5_000);

  const first = health.isHealthy();
  const second = health.isHealthy();
  assert.equal(calls, 1);
  finishProbe?.();

  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(calls, 1);
});

test("rechecks when the monotonic clock moves backwards", async () => {
  let currentTime = 1_000;
  let calls = 0;
  const health = new DatabaseHealth(
    {
      ping() {
        calls += 1;
      },
    },
    5_000,
    () => currentTime,
  );

  assert.equal(await health.isHealthy(), true);
  currentTime = 500;
  assert.equal(await health.isHealthy(), true);
  assert.equal(calls, 2);
});
