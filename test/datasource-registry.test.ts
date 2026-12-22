import assert from "node:assert/strict";
import test from "node:test";

import { DataSourceHealthRegistry } from "../src/datasources/health.js";
import { DataSourceQueryRegistry } from "../src/datasources/query.js";
import { DataSourceResourceRegistry } from "../src/datasources/plugin-resources.js";
import { DataSourceProxyRegistry } from "../src/datasources/proxy.js";

test("normalizes data-source type names during registry lookup", () => {
  const checker = { check: () => ({ status: "OK", message: "ready" }) };
  const executor = { execute: () => ({ frames: [] }) };
  const handler = { call: () => ({ status: 200 }) };
  const health = new DataSourceHealthRegistry().register(" test-type ", checker);
  const queries = new DataSourceQueryRegistry().register(" test-type ", executor);
  const resources = new DataSourceResourceRegistry().register(" test-type ", handler);

  assert.equal(health.get("test-type"), checker);
  assert.equal(health.get(" test-type "), checker);
  assert.equal(queries.get("test-type"), executor);
  assert.equal(queries.get(" test-type "), executor);
  assert.equal(resources.get("test-type"), handler);
  assert.equal(resources.get(" test-type "), handler);
});

test("normalizes proxy type, method, and path during authorization lookup", () => {
  const registry = new DataSourceProxyRegistry().register(" test-type ", [
    { method: "post", path: " api/query " },
  ]);

  assert.equal(registry.allows("test-type", "POST", "api/query"), true);
  assert.equal(registry.allows(" test-type ", " post ", " /api/query/ "), true);
  assert.equal(registry.allows(" test-type ", "POST", "api/admin"), false);
});
