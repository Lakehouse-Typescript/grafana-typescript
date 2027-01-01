import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { SqliteDatabase } from "../src/database/sqlite-database.js";

test("opens, probes, and closes an in-memory SQLite database", () => {
  const database = new SqliteDatabase(":memory:");

  assert.doesNotThrow(() => database.ping());
  assert.doesNotThrow(() => database.close());
  assert.throws(() => database.ping());
  assert.doesNotThrow(() => database.close());
});

test("SQLite startup preserves empty files and reopens initialized databases", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "grafana-reopen-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "grafana.db");
  new SqliteDatabase(path).close();
  new SqliteDatabase(path).close();
  writeFileSync(path, "");
  assert.throws(() => new SqliteDatabase(path), /is empty/);
  assert.equal(statSync(path).size, 0);
});
