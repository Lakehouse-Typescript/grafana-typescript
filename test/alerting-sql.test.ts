import assert from "node:assert/strict";
import test from "node:test";

import type { DataFrame } from "../src/datasources/query.js";
import { evaluateAlertingSql } from "../src/resources/alerting-sql.js";

const limits = { maxInputCells: 100_000, maxOutputCells: 100_000, maxQueryLength: 10_000, timeoutMs: 20_000 };
const start = Date.parse("2024-01-01T10:00:00Z");
const hour = 60 * 60 * 1_000;

const requests: DataFrame = {
  schema: {
    refId: "A",
    fields: [
      { name: "host", type: "string" },
      { name: "status", type: "string" },
      { name: "ts", type: "time" },
      { name: "value", type: "number" },
    ],
  },
  data: {
    values: [
      ["web_1", "webx2", "db", "100%"],
      ["99", "200", "500", "1000"],
      [start, start + hour, start + 2 * hour, start + 3 * hour + 500],
      [1, 2, 3, 4.5],
    ],
  },
};

async function evaluate(query: string, frames: DataFrame[] = [requests]) {
  return (await evaluateAlertingSql(query, new Map([["A", frames]]), new AbortController().signal, limits)).series;
}

async function scalar(expression: string): Promise<number | null | undefined> {
  return (await evaluate(`SELECT ${expression} AS result`))[0]?.values[0];
}

async function hostsWhere(condition: string): Promise<string[]> {
  return (await evaluate(`SELECT host, value FROM A WHERE ${condition} ORDER BY value`)).map(({ labels }) => labels.host!);
}

test("SQL arithmetic follows MySQL for division and remainders", async () => {
  const expected: Array<[string, number | null]> = [
    ["5 / 2", 2.5],
    ["7 / 2 / 2", 1.75],
    ["1 - 7 / 2", -2.5],
    ["2 * 3 / 4", 1.5],
    ["1 / 0", null],
    ["5 % 0", null],
    ["5.5 % 2", 1.5],
    ["-5.5 % 2", -1.5],
    ["5.5 % -2", 1.5],
    ["2 * 5.5 % 3", 2],
    ["2 * -5.5 % 3", -2],
    ["5.5 % 2 * 3", 4.5],
    ["10 - 5.5 % 2", 8.5],
    ["7 / 2 % 2", 1.5],
    ["(3.5 + 2) % (1 + 1)", 1.5],
    ["ABS(-5.5) % ABS(2)", 1.5],
    ["9.5 % (5.5 % 3)", 2],
  ];
  for (const [expression, value] of expected) {
    assert.equal(await scalar(expression), value, expression);
  }
  const ratio = await evaluate("SELECT SUM(CASE WHEN value > 2 THEN 1 ELSE 0 END) / COUNT(*) AS ratio FROM A");
  assert.deepEqual(ratio, [{ labels: {}, values: [0.5] }]);
});

test("SQL || is a logical OR that binds more loosely than AND", async () => {
  assert.deepEqual(await hostsWhere("value > 3 || value < 2"), ["web_1", "100%"]);
  assert.deepEqual(await hostsWhere("value > 3 || value < 2 AND host = 'db'"), ["100%"]);
  assert.equal(await scalar("2 || 0"), 1);
});

test("SQL compares text with numbers as numbers", async () => {
  assert.deepEqual(await hostsWhere("status >= 500"), ["db", "100%"]);
  assert.deepEqual(await hostsWhere("500 <= A.`status`"), ["db", "100%"]);
  assert.deepEqual(await hostsWhere("NOT status >= 500"), ["web_1", "webx2"]);
  assert.deepEqual(await hostsWhere("COALESCE(status, '0') >= 500"), ["db", "100%"]);
  assert.deepEqual(await hostsWhere("status > -1 AND status < (60 * 5)"), ["web_1", "webx2"]);
  assert.deepEqual(await hostsWhere("status BETWEEN 100 AND 999"), ["webx2", "db"]);
  assert.deepEqual(await hostsWhere("TRIM(status) NOT IN (200, 500)"), ["web_1", "100%"]);
  assert.deepEqual(await hostsWhere("status >= '5'"), ["web_1", "db"]);
  assert.equal(await scalar("'10' = 10"), 1);
});

test("SQL LIKE patterns use a backslash as their default escape", async () => {
  assert.deepEqual(await hostsWhere("host LIKE 'web\\_%'"), ["web_1"]);
  assert.deepEqual(await hostsWhere("host LIKE '100\\%'"), ["100%"]);
  assert.deepEqual(await hostsWhere("host NOT LIKE CONCAT('web', '\\_', '%')"), ["webx2", "db", "100%"]);
  assert.deepEqual(await hostsWhere("host LIKE 'web%'"), ["web_1", "webx2"]);
  assert.deepEqual(await hostsWhere("host LIKE 'web|_%' ESCAPE '|'"), ["web_1"]);
});

test("SQL operator rewrites leave strings, quoted names, comments, and other operators alone", async () => {
  assert.deepEqual(
    await evaluate("SELECT 'a || b / c % d > 5' AS `x / y`, 5 / 2 AS `p % q || r` /* 1 / 2 || 3 */ -- 4 % 5\n"),
    [{ labels: { "x / y": "a || b / c % d > 5" }, values: [2.5] }],
  );
  assert.equal(await scalar("17 >> 2"), 4);
  assert.equal(await scalar("1 << 3"), 8);
  assert.equal(await scalar("'[5, 6]' -> 1 = '6'"), 1);
});

test("SQL time columns compare with MySQL date and time literals", async () => {
  for (const condition of [
    "ts >= '2024-01-01 12:00:00'",
    "ts >= '2024-01-01T12:00:00Z'",
    "'2024-01-01T14:00:00+02:00' <= ts",
    "ts >= DATE_SUB('2024-01-01 14:00:00', INTERVAL 2 HOUR)",
    "ts BETWEEN '2024-01-01T12:00:00' AND '2024-01-01 13:00:00.5'",
  ]) {
    assert.deepEqual(await hostsWhere(condition), ["db", "100%"], condition);
  }
  assert.deepEqual(await hostsWhere("ts = '2024-01-01 12:00:00'"), ["db"]);
  assert.deepEqual(await evaluate("SELECT MAX(ts) AS latest, 1 AS value FROM A"), [{ labels: { latest: "2024-01-01 13:00:00.5" }, values: [1] }]);
});

test("SQL over inputs without data returns no value instead of failing", async () => {
  assert.deepEqual(await evaluate("SELECT AVG(value) AS value FROM A", []), []);
  assert.deepEqual(await evaluate("SELECT AVG(value) AS value FROM A WHERE value > 100"), [{ labels: {}, values: [null] }]);
  assert.deepEqual(await evaluate("SELECT MAX(host) AS host, AVG(value) AS value FROM A WHERE value > 100"), [{ labels: {}, values: [null] }]);
  await assert.rejects(evaluate("SELECT AVG(value) AS value FROM missing"), /no such table: missing/);
  await assert.rejects(evaluate("SELECT host, status FROM A"), /exactly one numeric column/);
});

test("SQL week and string helpers match MySQL at their boundaries", async () => {
  const text = async (expression: string) => (await evaluate(`SELECT CONCAT('=', ${expression}) AS result, 1 AS value`))[0]?.labels.result;
  assert.equal(await text("DATE_FORMAT('2024-01-10', '%U %u')"), "=01 02");
  assert.equal(await text("WEEK('2008-12-31', 1)"), "=53");
  assert.equal(await text("WEEK('2025-01-01', 7)"), "=53");
  assert.equal(await text("RIGHT('abc', 0)"), "=");
  assert.equal(await text("RIGHT('abc', -1)"), "=");
  assert.equal(await text("RIGHT('abc', 2)"), "=bc");
  assert.equal(await text("LEFT('abc', -1)"), "=");
});

test("deeply nested SQL is rewritten without blocking the server", async () => {
  const nested = (open: string, core: string, close: string, depth: number) => open.repeat(depth) + core + close.repeat(depth);
  const startedAt = performance.now();
  assert.equal(await scalar(nested("ABS(", "5", ")", 24)), 5);
  assert.deepEqual(
    await evaluate(`SELECT ${nested("DATE_ADD(", "'2024-01-01'", ", INTERVAL 1 DAY)", 12)} AS day, 1 AS value`),
    [{ labels: { day: "2024-01-13" }, values: [1] }],
  );
  // Doubling the work at each level took about 30 seconds here.
  assert.ok(performance.now() - startedAt < 5_000);
  await assert.rejects(evaluate(`SELECT ${nested("(", "1", ")", 300)} AS value`), /nests parentheses deeper than 200 levels/);
});
