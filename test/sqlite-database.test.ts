import assert from "node:assert/strict";
import test from "node:test";

import { SqliteDatabase } from "../src/database/sqlite-database.js";

test("opens, probes, and closes an in-memory SQLite database", () => {
  const database = new SqliteDatabase(":memory:");

  assert.doesNotThrow(() => database.ping());
  assert.doesNotThrow(() => database.close());
  assert.throws(() => database.ping());
  assert.doesNotThrow(() => database.close());
});
