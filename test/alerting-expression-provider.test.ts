import assert from "node:assert/strict";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { DataSourceQueryRegistry, type DataFrame, type DataSourceQueryExecutionContext } from "../src/datasources/query.js";
import { DataSourceStore } from "../src/datasources/store.js";
import { UserStore } from "../src/identity/user-store.js";
import { alertRuleDefinition } from "../src/resources/alerting.js";
import { DataSourceAlertRuleEvaluationProvider } from "../src/resources/alerting-expression-provider.js";
import type { AlertRuleEvaluationContext } from "../src/resources/alerting-evaluator-worker.js";
import { folderDefinition } from "../src/resources/routes.js";
import type { ApiResource } from "../src/resources/resource-store.js";
import { ResourceStore } from "../src/resources/resource-store.js";

const secretKey = "alerting-expression-test-secret-key-32-bytes";

function alertRule(expressions: Record<string, unknown>, labels: Record<string, string> = {}): ApiResource {
  return {
    apiVersion: "rules.alerting.grafana.app/v1beta1",
    kind: "AlertRule",
    metadata: {
      name: "expression-rule",
      namespace: "default",
      uid: "expression-rule-uid",
      resourceVersion: "1",
      generation: 1,
      creationTimestamp: new Date(0).toISOString(),
      labels: {},
      annotations: {},
    },
    spec: { title: "Expression rule", expressions, labels },
  };
}

function evaluationContext(rule: ApiResource, scheduledAt = 2_000_000): AlertRuleEvaluationContext {
  return {
    namespace: "default",
    rule,
    scheduledAt: new Date(scheduledAt).toISOString(),
    previousInstances: [],
    signal: new AbortController().signal,
  };
}

async function stores(context: { after(callback: () => void | Promise<void>): void }) {
  const database = new SqliteDatabase(":memory:");
  context.after(() => database.close());
  const users = new UserStore(database);
  await users.ensureInitialAdmin({
    disableInitialAdminCreation: false,
    adminUser: "admin",
    adminPassword: "admin",
    adminEmail: "admin@localhost",
  });
  const dataSources = new DataSourceStore(database, secretKey);
  dataSources.create(1, {
    uid: "metrics",
    name: "Metrics",
    type: "mock-metrics",
    secureJsonData: { token: "query-secret" },
  });
  return { dataSources };
}

function timeSeriesFrame(refId: string, values: Array<{ host: string; value: number }>): DataFrame {
  return {
    schema: {
      refId,
      fields: [
        { name: "time", type: "time" },
        ...values.map(({ host }) => ({ name: "value", type: "number", labels: { host } })),
      ],
    },
    data: {
      values: [
        [1_000_000, 1_500_000, 2_000_000],
        ...values.map(({ value }) => [value - 10, value - 5, value]),
      ],
    },
  };
}

function labelledTimeSeriesFrame(
  refId: string,
  values: Array<{ labels: Record<string, string>; value: number }>,
  times = [1_000, 2_000, 3_000],
): DataFrame {
  return {
    schema: {
      refId,
      fields: [
        { name: "time", type: "time" },
        ...values.map(({ labels }) => ({ name: "value", type: "number", labels })),
      ],
    },
    data: {
      values: [times, ...values.map(({ value }) => times.map((_, index) => value + index))],
    },
  };
}

test("runs data-source queries and evaluates reduce and threshold expressions per label", async (context) => {
  const { dataSources } = await stores(context);
  const calls: DataSourceQueryExecutionContext[] = [];
  const queryRegistry = new DataSourceQueryRegistry().register("mock-metrics", {
    execute(queryContext) {
      calls.push(queryContext);
      return { frames: [timeSeriesFrame(queryContext.query.refId, [{ host: "api-a", value: 80 }, { host: "api-b", value: 40 }])] };
    },
  });
  const provider = new DataSourceAlertRuleEvaluationProvider({ dataSources, queryRegistry });
  const result = await provider.evaluate(evaluationContext(alertRule({
    A: {
      datasourceUID: "metrics",
      queryType: "instant",
      relativeTimeRange: { from: "5m", to: "0" },
      model: { type: "range", expr: "request_rate", refId: "A" },
    },
    B: {
      datasourceUID: "__expr__",
      model: { type: "reduce", expression: "A", reducer: "mean" },
    },
    C: {
      datasourceUID: "__expr__",
      source: true,
      model: {
        type: "threshold",
        expression: "B",
        conditions: [{ evaluator: { type: "gt", params: [50] } }],
      },
    },
  }, { team: "platform" })));

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.query.from, 1_700_000);
  assert.equal(calls[0]?.query.to, 2_000_000);
  assert.equal(calls[0]?.query.maxDataPoints, 43_200);
  assert.equal(calls[0]?.secureJsonData.token, "query-secret");
  assert.deepEqual(result.instances, [
    { labels: { host: "api-a", team: "platform" }, state: "Alerting", values: { A: 80, B: 75, C: 1 } },
    { labels: { host: "api-b", team: "platform" }, state: "Normal", values: { A: 40, B: 35, C: 0 } },
  ]);
});

test("math expressions join query series by labels and reject executable input", async (context) => {
  const { dataSources } = await stores(context);
  const queryRegistry = new DataSourceQueryRegistry().register("mock-metrics", {
    execute({ query }) {
      const values = query.refId === "A"
        ? [{ host: "api-a", value: 80 }, { host: "api-b", value: 30 }]
        : [{ host: "api-a", value: 60 }, { host: "api-b", value: 40 }];
      return { frames: [timeSeriesFrame(query.refId, values)] };
    },
  });
  const provider = new DataSourceAlertRuleEvaluationProvider({ dataSources, queryRegistry });
  const query = (refId: string) => ({
    datasourceUID: "metrics",
    relativeTimeRange: { from: "5m", to: "0" },
    model: { expr: `metric_${refId}`, refId },
  });
  const result = await provider.evaluate(evaluationContext(alertRule({
    A: query("A"),
    B: query("B"),
    C: { datasourceUID: "__expr__", source: true, model: { type: "math", expression: "$A > $B" } },
  })));

  assert.deepEqual(result.instances.map(({ labels, state, values }) => ({ labels, state, values })), [
    { labels: { host: "api-a" }, state: "Alerting", values: { A: 80, B: 60, C: 1 } },
    { labels: { host: "api-b" }, state: "Normal", values: { A: 30, B: 40, C: 0 } },
  ]);

  await assert.rejects(provider.evaluate(evaluationContext(alertRule({
    A: query("A"),
    B: { datasourceUID: "__expr__", source: true, model: { type: "math", expression: "globalThis.process.exit()" } },
  }))), /unsupported character/);
});

test("returns NoData for empty query results and redacts query secrets from errors", async (context) => {
  const { dataSources } = await stores(context);
  let failQuery = false;
  const queryRegistry = new DataSourceQueryRegistry().register("mock-metrics", {
    execute() {
      if (failQuery) {
        throw new Error("request failed with query-secret");
      }
      return { frames: [] };
    },
  });
  const provider = new DataSourceAlertRuleEvaluationProvider({ dataSources, queryRegistry });
  const rule = alertRule({
    A: {
      datasourceUID: "metrics",
      relativeTimeRange: { from: "5m", to: "0" },
      source: true,
      model: { expr: "request_rate", refId: "A" },
    },
  });
  assert.deepEqual(await provider.evaluate(evaluationContext(rule)), { instances: [{ labels: {}, state: "NoData" }] });

  failQuery = true;
  await assert.rejects(provider.evaluate(evaluationContext(rule)), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, "request failed with [redacted]");
    return true;
  });
});

test("turns timestamped table rows into labelled alert instances", async (context) => {
  const { dataSources } = await stores(context);
  const queryRegistry = new DataSourceQueryRegistry().register("mock-metrics", {
    execute({ query }) {
      return {
        frames: [{
          schema: {
            refId: query.refId,
            fields: [
              { name: "time", type: "time" },
              { name: "region", type: "string" },
              { name: "request_rate", type: "number" },
            ],
          },
          data: { values: [[1_900_000, 2_000_000], ["west", "east"], [80, 30]] },
        }],
      };
    },
  });
  const provider = new DataSourceAlertRuleEvaluationProvider({ dataSources, queryRegistry });
  const result = await provider.evaluate(evaluationContext(alertRule({
    A: {
      datasourceUID: "metrics",
      relativeTimeRange: { from: "5m", to: "0" },
      source: true,
      model: { refId: "A", expr: "request_rate" },
    },
  })));
  assert.deepEqual(result.instances, [
    { labels: { region: "west" }, state: "Alerting", values: { A: 80 } },
    { labels: { region: "east" }, state: "Alerting", values: { A: 30 } },
  ]);
});

test("runs SQL alert expressions over query tables, CTEs, and joins", async (context) => {
  const { dataSources } = await stores(context);
  const queryRegistry = new DataSourceQueryRegistry().register("mock-metrics", {
    execute({ query }) {
      const values = query.refId === "A"
        ? { numbers: [30, 5], numberName: "value" }
        : { numbers: [20, 10], numberName: "threshold" };
      return {
        frames: [{
          schema: {
            refId: query.refId,
            fields: [
              { name: "service", type: "string" },
              { name: values.numberName, type: "number" },
            ],
          },
          data: { values: [["api", "worker"], values.numbers] },
        }],
      };
    },
  });
  const provider = new DataSourceAlertRuleEvaluationProvider({ dataSources, queryRegistry });
  const query = (refId: string) => ({
    datasourceUID: "metrics",
    relativeTimeRange: { from: 300, to: 0 },
    model: { refId, expr: `metric_${refId}` },
  });
  const result = await provider.evaluate(evaluationContext(alertRule({
    A: query("A"),
    B: query("B"),
    C: {
      datasourceUID: "__expr__",
      relativeTimeRange: { from: 300, to: 0 },
      source: true,
      model: {
        type: "sql",
        format: "alerting",
        expression: "WITH samples AS (SELECT service, value FROM A) SELECT samples.service, samples.value - B.threshold AS value FROM samples JOIN B USING (service) ORDER BY service",
      },
    },
  })));

  assert.deepEqual(result.instances, [
    { labels: { service: "api" }, state: "Alerting", values: { A: 30, B: 20, C: 10 } },
    { labels: { service: "worker" }, state: "Normal", values: { A: 5, B: 10, C: -5 } },
  ]);
});

test("converts labelled time series to SQL long format", async (context) => {
  const { dataSources } = await stores(context);
  const queryRegistry = new DataSourceQueryRegistry().register("mock-metrics", {
    execute({ query }) {
      return {
        frames: [{
          schema: {
            refId: query.refId,
            fields: [
              { name: "time", type: "time" },
              { name: "request_rate", type: "number", labels: { host: "api-a" } },
              { name: "request_rate", type: "number", labels: { host: "api-b" } },
            ],
          },
          data: { values: [[1_000, 2_000], [80, 81], [30, 31]] },
        }],
      };
    },
  });
  const provider = new DataSourceAlertRuleEvaluationProvider({ dataSources, queryRegistry });
  const result = await provider.evaluate(evaluationContext(alertRule({
    A: {
      datasourceUID: "metrics",
      relativeTimeRange: { from: 300, to: 0 },
      model: { expr: "request_rate" },
    },
    B: {
      datasourceUID: "__expr__",
      relativeTimeRange: { from: 300, to: 0 },
      source: true,
      model: { type: "sql", format: "alerting", expression: "SELECT host, AVG(__value__) AS value FROM A GROUP BY host ORDER BY host" },
    },
  })));

  assert.deepEqual(result.instances, [
    { labels: { host: "api-a" }, state: "Alerting", values: { A: 81, B: 80.5 } },
    { labels: { host: "api-b" }, state: "Alerting", values: { A: 31, B: 30.5 } },
  ]);
});

test("validates SQL alert output, enforces cell limits, and rejects writes", async (context) => {
  const { dataSources } = await stores(context);
  const queryRegistry = new DataSourceQueryRegistry().register("mock-metrics", {
    execute({ query }) {
      return {
        frames: [{
          schema: { refId: query.refId, fields: [{ name: "service", type: "string" }, { name: "value", type: "number" }] },
          data: { values: [["api", "worker"], [4, 5]] },
        }],
      };
    },
  });
  const sql = (expression: string) => alertRule({
    A: {
      datasourceUID: "metrics",
      relativeTimeRange: { from: 300, to: 0 },
      model: { expr: "request_rate" },
    },
    B: {
      datasourceUID: "__expr__",
      relativeTimeRange: { from: 300, to: 0 },
      source: true,
      model: { type: "sql", format: "alerting", expression },
    },
  });

  const provider = new DataSourceAlertRuleEvaluationProvider({ dataSources, queryRegistry });
  await assert.rejects(provider.evaluate(evaluationContext(sql("SELECT service FROM A"))), /exactly one numeric column/);
  await assert.rejects(provider.evaluate(evaluationContext(sql("DELETE FROM A"))), /SELECT query/);
  await assert.rejects(
    provider.evaluate(evaluationContext(sql("SELECT service, value FROM A UNION ALL SELECT service, value FROM A"))),
    /duplicate label sets/,
  );

  const limitedProvider = new DataSourceAlertRuleEvaluationProvider({ dataSources, queryRegistry, maxSqlInputCells: 1 });
  await assert.rejects(limitedProvider.evaluate(evaluationContext(sql("SELECT service, value FROM A"))), /maximum input cell count/);

  const outputLimitedProvider = new DataSourceAlertRuleEvaluationProvider({ dataSources, queryRegistry, maxSqlOutputCells: 2 });
  const limitedResult = await outputLimitedProvider.evaluate(evaluationContext(sql("SELECT service, value FROM A ORDER BY service")));
  assert.deepEqual(limitedResult.instances.map((instance) => ({ labels: instance.labels, values: instance.values })), [
    { labels: { service: "api" }, values: { A: 4, B: 4 } },
  ]);
  assert.deepEqual(limitedResult.warnings, ["Query exceeded max output cells (2). Only 2 cells returned."]);

  const unlimitedProvider = new DataSourceAlertRuleEvaluationProvider({
    dataSources,
    queryRegistry,
    maxSqlInputCells: 0,
    maxSqlOutputCells: 0,
    maxSqlQueryLength: 0,
    sqlTimeoutMs: 0,
  });
  const unlimitedResult = await unlimitedProvider.evaluate(evaluationContext(sql("SELECT service, value FROM A ORDER BY service")));
  assert.equal(unlimitedResult.instances.length, 2);
  assert.equal(unlimitedResult.warnings, undefined);
  const expandedQueryRegistry = new DataSourceQueryRegistry().register("mock-metrics", {
    execute({ query }) {
      return { frames: [timeSeriesFrame(query.refId, [{ host: "api-a", value: 80 }, { host: "api-b", value: 30 }])] };
    },
  });
  const expandedInputProvider = new DataSourceAlertRuleEvaluationProvider({ dataSources, queryRegistry: expandedQueryRegistry, maxSqlInputCells: 20 });
  await assert.rejects(
    expandedInputProvider.evaluate(evaluationContext(sql("SELECT host, __value__ AS value FROM A"))),
    /maximum input cell count/,
  );
  await assert.rejects(provider.evaluate(evaluationContext(alertRule({
    A: {
      datasourceUID: "metrics",
      relativeTimeRange: { from: 300, to: 0 },
      model: { expr: "request_rate" },
    },
    B: {
      datasourceUID: "__expr__",
      relativeTimeRange: { from: 300, to: 0 },
      model: { type: "sql", format: "alerting", expression: "SELECT service, value FROM A" },
    },
    C: { datasourceUID: "__expr__", source: true, model: { type: "math", expression: "$B" } },
  }))), /cannot reference SQL expression/);
});

test("supports common MySQL-style SQL functions in alert queries", async (context) => {
  const { dataSources } = await stores(context);
  const queryRegistry = new DataSourceQueryRegistry().register("mock-metrics", {
    execute({ query }) {
      return {
        frames: [{
          schema: { refId: query.refId, fields: [{ name: "service", type: "string" }, { name: "value", type: "number" }] },
          data: { values: [["api", "worker"], [4, 5]] },
        }],
      };
    },
  });
  const provider = new DataSourceAlertRuleEvaluationProvider({ dataSources, queryRegistry });
  const evaluateSql = (expression: string) => provider.evaluate(evaluationContext(alertRule({
    A: {
      datasourceUID: "metrics",
      relativeTimeRange: { from: 300, to: 0 },
      model: { expr: "request_rate" },
    },
    B: {
      datasourceUID: "__expr__",
      relativeTimeRange: { from: 300, to: 0 },
      source: true,
      model: { type: "sql", format: "alerting", expression },
    },
  })));
  const result = await provider.evaluate(evaluationContext(alertRule({
    A: {
      datasourceUID: "metrics",
      relativeTimeRange: { from: 300, to: 0 },
      model: { expr: "request_rate" },
    },
    B: {
      datasourceUID: "__expr__",
      relativeTimeRange: { from: 300, to: 0 },
      source: true,
      model: { type: "sql", format: "alerting", expression: "SELECT service, LEAST(value, 4) AS value FROM A ORDER BY service" },
    },
  })));

  assert.deepEqual(result.instances, [
    { labels: { service: "api" }, state: "Alerting", values: { A: 4, B: 4 } },
    { labels: { service: "worker" }, state: "Alerting", values: { A: 5, B: 4 } },
  ]);

  const grouped = await provider.evaluate(evaluationContext(alertRule({
    A: {
      datasourceUID: "metrics",
      relativeTimeRange: { from: 300, to: 0 },
      model: { expr: "request_rate" },
    },
    B: {
      datasourceUID: "__expr__",
      relativeTimeRange: { from: 300, to: 0 },
      source: true,
      model: {
        type: "sql",
        format: "alerting",
        expression: "SELECT IF(SUM(value) > 8, GROUP_CONCAT(DISTINCT service ORDER BY service DESC SEPARATOR '|'), 'low') AS service, SUM(value) AS value FROM A",
      },
    },
  })));
  assert.deepEqual(grouped.instances.map((instance) => ({ labels: instance.labels, values: instance.values })), [
    { labels: { service: "worker|api" }, values: { B: 9 } },
  ]);
  const concatenated = await provider.evaluate(evaluationContext(alertRule({
    A: {
      datasourceUID: "metrics",
      relativeTimeRange: { from: 300, to: 0 },
      model: { expr: "request_rate" },
    },
    B: {
      datasourceUID: "__expr__",
      relativeTimeRange: { from: 300, to: 0 },
      source: true,
      model: {
        type: "sql",
        format: "alerting",
        expression: "SELECT GROUP_CONCAT(service, '-', value ORDER BY value SEPARATOR '|') AS service, SUM(value) AS value FROM A",
      },
    },
  })));
  assert.deepEqual(concatenated.instances.map((instance) => instance.labels), [{ service: "api-4|worker-5" }]);
  const literal = await provider.evaluate(evaluationContext(alertRule({
    A: {
      datasourceUID: "metrics",
      relativeTimeRange: { from: 300, to: 0 },
      model: { expr: "request_rate" },
    },
    B: {
      datasourceUID: "__expr__",
      relativeTimeRange: { from: 300, to: 0 },
      source: true,
      model: {
        type: "sql",
        format: "alerting",
        expression: "SELECT /* GROUP_CONCAT(value SEPARATOR) */ 'GROUP_CONCAT(value SEPARATOR)' AS service, SUM(value) AS value FROM A",
      },
    },
  })));
  assert.deepEqual(literal.instances.map((instance) => instance.labels), [{ service: "GROUP_CONCAT(value SEPARATOR)" }]);
  const regex = await provider.evaluate(evaluationContext(alertRule({
    A: {
      datasourceUID: "metrics",
      relativeTimeRange: { from: 300, to: 0 },
      model: { expr: "request_rate" },
    },
    B: {
      datasourceUID: "__expr__",
      relativeTimeRange: { from: 300, to: 0 },
      source: true,
      model: { type: "sql", format: "alerting", expression: "SELECT SUM(service REGEXP '(?i)^API$') AS value FROM A" },
    },
  })));
  assert.equal(regex.instances[0]?.values?.B, 1);
  await assert.rejects(provider.evaluate(evaluationContext(alertRule({
    A: {
      datasourceUID: "metrics",
      relativeTimeRange: { from: 300, to: 0 },
      model: { expr: "request_rate" },
    },
    B: {
      datasourceUID: "__expr__",
      relativeTimeRange: { from: 300, to: 0 },
      source: true,
      model: { type: "sql", format: "alerting", expression: "SELECT SUM(service REGEXP '(?=api)') AS value FROM A" },
    },
  }))), /RE2 syntax.*lookaround/);
  await assert.rejects(provider.evaluate(evaluationContext(alertRule({
    A: {
      datasourceUID: "metrics",
      relativeTimeRange: { from: 300, to: 0 },
      model: { expr: "request_rate" },
    },
    B: {
      datasourceUID: "__expr__",
      relativeTimeRange: { from: 300, to: 0 },
      source: true,
      model: { type: "sql", format: "alerting", expression: "SELECT SUM(service REGEXP '(api)\\1') AS value FROM A" },
    },
  }))), /RE2 syntax.*backreferences/);
  await assert.rejects(provider.evaluate(evaluationContext(alertRule({
    A: {
      datasourceUID: "metrics",
      relativeTimeRange: { from: 300, to: 0 },
      model: { expr: "request_rate" },
    },
    B: {
      datasourceUID: "__expr__",
      relativeTimeRange: { from: 300, to: 0 },
      source: true,
      model: {
        type: "sql",
        format: "alerting",
        expression: "SELECT GROUP_CONCAT(service SEPARATOR) AS service, SUM(value) AS value FROM A",
      },
    },
  }))), /GROUP_CONCAT SEPARATOR requires an expression/);

  const stringFunctions = await evaluateSql(
    "SELECT CAST(CAST(CHAR_LENGTH('💙 api') AS INTEGER) AS TEXT) AS length, LCASE('API') AS lowercase, UCASE('api') AS uppercase, MID('grafana', 2, 3) AS middle, CAST(CAST(POSITION('raf' IN 'grafana') AS INTEGER) AS TEXT) AS position, CAST(CAST(POSITION('a' IN '💙a') AS INTEGER) AS TEXT) AS unicode_position, ELT(2, 'one', 'two') AS selected, ELT(2, 10, 20) AS numeric_selected, CAST(CAST(ASCII('é') AS INTEGER) AS TEXT) AS ascii_value, CAST(CAST(ORD('💙') AS INTEGER) AS TEXT) AS ordinal_value, FROM_BASE64('SGVsbG8=') AS decoded, REGEXP_SUBSTR('grafana', 'ra') AS matched, REGEXP_SUBSTR('api-42', '(?P<service>[a-z]+)') AS named_matched, REGEXP_REPLACE('a1a2', '[0-9]', 'x') AS replaced, CAST(CAST(REGEXP_INSTR('grafana', 'ana') AS INTEGER) AS TEXT) AS regex_index, CAST(CAST(REGEXP_LIKE('API', '^api$', 'i') AS INTEGER) AS TEXT) AS regex_found, SUM(value) AS value FROM A",
  );
  assert.deepEqual(stringFunctions.instances.map((instance) => ({ labels: instance.labels, values: instance.values })), [
    {
      labels: {
        length: "5",
        lowercase: "api",
        uppercase: "API",
        middle: "raf",
        position: "2",
        unicode_position: "2",
        selected: "two",
        numeric_selected: "20",
        ascii_value: "195",
        ordinal_value: "4036989593",
        decoded: "Hello",
        matched: "ra",
        named_matched: "api",
        replaced: "axax",
        regex_index: "5",
        regex_found: "1",
      },
      values: { B: 9 },
    },
  ]);

  const regexOptions = await evaluateSql(
    "SELECT REGEXP_SUBSTR('a1a2', '[0-9]', 1, 2) AS matched, REGEXP_REPLACE('a1a2', '[0-9]', 'x', 1, 2) AS replaced, CAST(CAST(REGEXP_INSTR('a1a2', '[0-9]', 1, 2, 1) AS INTEGER) AS TEXT) AS regex_index, SUM(value) AS value FROM A",
  );
  assert.deepEqual(regexOptions.instances.map((instance) => ({ labels: instance.labels, values: instance.values })), [
    { labels: { matched: "2", replaced: "a1ax", regex_index: "5" }, values: { B: 9 } },
  ]);
  await assert.rejects(evaluateSql("SELECT REGEXP_LIKE('api', '(?=api)') AS value FROM A"), /RE2 syntax.*lookaround/);

  const mathFunctions = await evaluateSql(
    "SELECT CONV('FF', 16, 10) AS converted, CONV(-17, 10, -18) AS signed_converted, FORMAT(1234.567, 2) AS formatted, FORMAT(1234.567, 2, 'de_DE') AS locale_formatted, CAST(RAND(7) AS TEXT) AS rand_first, CAST(RAND(7) AS TEXT) AS rand_second, CAST(TRUNCATE(-1.999, 1) AS TEXT) AS negative_truncate, TRUNCATE(COT(PI() / 4) + LOG(EXP(1)) + LOG(10, 100) + ATAN(1, 1) + 255.999, 0) AS value FROM A LIMIT 1",
  );
  assert.deepEqual(mathFunctions.instances.map((instance) => ({ labels: instance.labels, values: instance.values })), [
    {
      labels: {
        converted: "255",
        signed_converted: "-H",
        formatted: "1,234.57",
        locale_formatted: "1.234,57",
        rand_first: mathFunctions.instances[0]?.labels.rand_first,
        rand_second: mathFunctions.instances[0]?.labels.rand_first,
        negative_truncate: "-1.9",
      },
      values: { B: 260 },
    },
  ]);
  const random = await evaluateSql("SELECT RAND() AS value FROM A LIMIT 1");
  const randomValue = random.instances[0]?.values?.B;
  assert.equal(typeof randomValue, "number");
  assert.ok(randomValue !== undefined && randomValue >= 0 && randomValue < 1);
  const seededRandom = await evaluateSql("SELECT service, RAND(3) AS value FROM A ORDER BY service");
  assert.deepEqual(seededRandom.instances.map(({ labels, values }) => ({ labels, value: values.B?.toFixed(14) })), [
    { labels: { service: "api" }, value: "0.90576975597606" },
    { labels: { service: "worker" }, value: "0.37307905813035" },
  ]);
  const rowSeededRandom = await evaluateSql("SELECT service, RAND(value) AS value FROM A ORDER BY service");
  assert.deepEqual(rowSeededRandom.instances.map(({ labels, values }) => ({ labels, value: values.B?.toFixed(14) })), [
    { labels: { service: "api" }, value: "0.15595286540310" },
    { labels: { service: "worker" }, value: "0.40613597483014" },
  ]);
  const repeatedRowSeededRandom = await evaluateSql("SELECT service, RAND(value - value) AS value FROM A ORDER BY service");
  assert.deepEqual(repeatedRowSeededRandom.instances.map(({ values }) => values.B?.toFixed(14)), ["0.15522042769494", "0.15522042769494"]);
  const nullSeededRandom = await evaluateSql("SELECT RAND(NULL) AS value FROM A LIMIT 1");
  assert.equal(nullSeededRandom.instances[0]?.values?.B?.toFixed(14), "0.15522042769494");
  const constantExpressionSeededRandom = await evaluateSql("SELECT RAND(ABS(3)) AS value FROM A LIMIT 1");
  assert.equal(constantExpressionSeededRandom.instances[0]?.values?.B?.toFixed(14), "0.90576975597606");
  const repeatedSeededRandom = await evaluateSql("SELECT service, CAST(RAND(3) = RAND(3) AS INTEGER) AS value FROM A ORDER BY service");
  assert.deepEqual(repeatedSeededRandom.instances.map(({ values }) => values.B), [1, 1]);
  await assert.rejects(evaluateSql("SELECT RAND(3, 4) AS value FROM A LIMIT 1"), /RAND accepts at most one seed argument/);
  await assert.rejects(evaluateSql("SELECT COT(0) AS value FROM A LIMIT 1"), /COT result is out of range/);

  const nativeSqlFunctions = await evaluateSql(
    "SELECT CAST(CEILING(1.1) = 2 AS TEXT) AS ceiling, CAST(SQRT(9) = 3 AS TEXT) AS square_root, CAST(POWER(2, 3) = 8 AS TEXT) AS power, CAST(MOD(-5, 2) = -1 AS TEXT) AS modulo, CAST(LOG2(8) = 3 AS TEXT) AS log2, CAST(LOG10(100) = 2 AS TEXT) AS log10, CAST(LN(EXP(1)) > 0.999999999 AND LN(EXP(1)) < 1.000000001 AS TEXT) AS natural_log, CAST(ABS(SIN(PI() / 2) - 1) < 1e-12 AND ABS(COS(0) - 1) < 1e-12 AND ABS(TAN(0)) < 1e-12 AND ASIN(0) = 0 AND ACOS(1) = 0 AND ABS(ATAN2(1, 1) - PI() / 4) < 1e-12 AND ABS(DEGREES(PI()) - 180) < 1e-12 AND ABS(RADIANS(180) - PI()) < 1e-12 AS TEXT) AS trigonometry, CHAR(65, 66) AS characters, COALESCE(NULLIF('same', 'same'), 'coalesced') AS coalesced, IFNULL(NULL, 'fallback') AS fallback, CAST(VAR_POP(value) = 0.25 AS TEXT) AS variance_population, CAST(VAR_SAMP(value) = 0.5 AS TEXT) AS variance_sample, CAST(ABS(STDDEV(value) - 0.5) < 1e-12 AS TEXT) AS standard_deviation, CAST(ABS(STDDEV_SAMP(value) - SQRT(0.5)) < 1e-12 AS TEXT) AS sample_standard_deviation, SUM(value) AS value FROM A",
  );
  assert.deepEqual(nativeSqlFunctions.instances.map((instance) => ({ labels: instance.labels, values: instance.values })), [
    {
      labels: {
        ceiling: "1",
        square_root: "1",
        power: "1",
        modulo: "1",
        log2: "1",
        log10: "1",
        natural_log: "1",
        trigonometry: "1",
        characters: "AB",
        coalesced: "coalesced",
        fallback: "fallback",
        variance_population: "1",
        variance_sample: "1",
        standard_deviation: "1",
        sample_standard_deviation: "1",
      },
      values: { B: 9 },
    },
  ]);

  const windowFunctions = await evaluateSql(
    "SELECT CAST(ROW_NUMBER() OVER (ORDER BY service) AS TEXT) AS row_number, CAST(RANK() OVER (ORDER BY value) AS TEXT) AS rank_value, CAST(DENSE_RANK() OVER (ORDER BY value) AS TEXT) AS dense_rank, CAST(PERCENT_RANK() OVER (ORDER BY value) AS TEXT) AS percent_rank, FIRST_VALUE(service) OVER (ORDER BY service) AS first_service, LAST_VALUE(service) OVER (ORDER BY service ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS last_service, CAST(NTILE(2) OVER (ORDER BY service) AS TEXT) AS tile, LAG(service) OVER (ORDER BY service) AS previous_service, LEAD(service) OVER (ORDER BY service) AS next_service, SUM(value) OVER () AS value FROM A ORDER BY service",
  );
  assert.deepEqual(windowFunctions.instances.map((instance) => ({ labels: instance.labels, values: instance.values })), [
    { labels: { row_number: "1", rank_value: "1", dense_rank: "1", percent_rank: "0.0", first_service: "api", last_service: "worker", tile: "1", next_service: "worker" }, values: { B: 9 } },
    { labels: { row_number: "2", rank_value: "2", dense_rank: "2", percent_rank: "1.0", first_service: "api", last_service: "worker", tile: "2", previous_service: "api" }, values: { B: 9 } },
  ]);

  const jsonFunctions = await evaluateSql(
    "SELECT JSON_MERGE('{\"a\":1}', '{\"a\":2,\"b\":[1]}') AS merged, JSON_MERGE_PATCH('{\"a\":{\"x\":1},\"b\":2}', '{\"a\":{\"y\":3},\"b\":null}') AS patched, CAST(JSON_LENGTH('{\"a\":[1,2],\"b\":3}', '$.a') AS TEXT) AS length, CAST(JSON_DEPTH('{\"a\":[1,{\"b\":2}]}') AS TEXT) AS depth, JSON_KEYS('{\"b\":1,\"a\":2}') AS keys, JSON_TYPE('true') AS json_type, JSON_TYPE(JSON_EXTRACT('{\"a\":true}', '$.a')) AS extracted_type, CAST(JSON_CONTAINS('{\"a\":[1,2]}', '2', '$.a') AS TEXT) AS contains_value, CAST(JSON_CONTAINS_PATH('{\"a\":1}', 'all', '$.a', '$.missing') AS TEXT) AS contains_paths, CAST(JSON_OVERLAPS('[1,2]', '[2,3]') AS TEXT) AS overlaps, JSON_UNQUOTE('\"grafana\"') AS unquoted, JSON_VALUE('{\"a\":\"api\"}', '$.a') AS extracted, JSON_ARRAY_APPEND('{\"a\":1}', '$.a', 2) AS appended, JSON_SEARCH('[\"api\",{\"service\":\"api-2\"}]', 'all', 'api%') AS searched, JSON_SEARCH('[\"api\",{\"service\":\"api-2\"}]', 'one', 'api%', NULL, '$**.service') AS recursive_search, CAST(JSON_EXTRACT('{\"a.b\":4}', '$.\"a.b\"') AS TEXT) AS quoted_path, JSON_EXTRACT('[1,2,3]', '$[*]') AS wildcard_path, CAST(JSON_VALID('{\"valid\":true}') AS TEXT) AS valid_json, CAST(JSON_VALID('invalid') AS TEXT) AS invalid_json, JSON_ARRAYAGG(service) AS services, JSON_OBJECTAGG(service, value) AS service_values, SUM(value) + JSON_EXTRACT('{\"n\":4}', '$.n') AS value FROM A",
  );
  assert.deepEqual(jsonFunctions.instances.map((instance) => ({ labels: instance.labels, values: instance.values })), [
    {
      labels: {
        merged: '{"a":[1,2],"b":[1]}',
        patched: '{"a":{"x":1,"y":3}}',
        length: "2",
        depth: "4",
        keys: '["a","b"]',
        json_type: "BOOLEAN",
        extracted_type: "BOOLEAN",
        contains_value: "1",
        contains_paths: "0",
        overlaps: "1",
        unquoted: "grafana",
        extracted: "api",
        appended: '{"a":[1,2]}',
        searched: '["$[0]","$[1].service"]',
        recursive_search: '"$[1].service"',
        quoted_path: "4",
        wildcard_path: "[1,2,3]",
        valid_json: "1",
        invalid_json: "0",
        services: '["api","worker"]',
        service_values: '{"api":4,"worker":5}',
      },
      values: { B: 13 },
    },
  ]);
  await assert.rejects(evaluateSql("SELECT JSON_CONTAINS_PATH('{}', 'sometimes', '$') AS value FROM A"), /JSON_CONTAINS_PATH mode/);
  await assert.rejects(evaluateSql("SELECT JSON_ARRAY_APPEND('[]', '$[*]', 'api') AS value FROM A"), /JSON path cannot contain wildcards/);
  await assert.rejects(evaluateSql("SELECT JSON_KEYS('{\"a\":1}', '$.*') AS service FROM A"), /JSON path cannot contain wildcards/);
  await assert.rejects(evaluateSql("SELECT JSON_REMOVE('{\"a\":1}', '$') AS service FROM A"), /cannot remove the root path/);
  await assert.rejects(evaluateSql("SELECT JSON_EXTRACT('[1,2,3]', '$[2 to 1]') AS service FROM A"), /reversed array range/);
  await assert.rejects(evaluateSql("SELECT JSON_LENGTH('not-json') AS value FROM A"), /invalid JSON document/);
  const jsonEdgeFunctions = await evaluateSql(
    "SELECT JSON_MERGE_PRESERVE('{\"a\":1}', '{\"a\":2}') AS preserved, JSON_EXTRACT('{\"a\":\"api\"}', '$.a') AS extracted_json, JSON_UNQUOTE(JSON_EXTRACT('{\"a\":\"api\"}', '$.a')) AS extracted_unquoted, JSON_EXTRACT('{\"a\":null}', '$.a') AS extracted_null, JSON_ARRAY_APPEND('{\"a\":1}', '$.missing', 'ignored', '$.a', 'added') AS appended_multiple, CAST(JSON_EXTRACT('[10,20,30]', '$[last]') AS TEXT) AS last_value, JSON_EXTRACT('[10,20,30]', '$[1 to last]') AS range_values, JSON_SET('\"x\"', '$[0]', 'a') AS scalar_index, JSON_ARRAY_APPEND('\"x\"', '$[0]', 'y') AS appended_scalar, JSON_REMOVE('[1,2,3]', '$[last]') AS removed_last, CAST(JSON_OVERLAPS('[[1,2]]', '[2]') AS TEXT) AS nested_overlap, SUM(value) AS value FROM A",
  );
  assert.deepEqual(jsonEdgeFunctions.instances.map((instance) => ({ labels: instance.labels, values: instance.values })), [
    {
      labels: {
        preserved: '{"a":[1,2]}',
        extracted_json: '"api"',
        extracted_unquoted: "api",
        extracted_null: "null",
        appended_multiple: '{"a":[1,"added"]}',
        last_value: "30",
        range_values: "[20,30]",
        scalar_index: '"a"',
        appended_scalar: '["x","y"]',
        removed_last: "[1,2]",
        nested_overlap: "0",
      },
      values: { B: 9 },
    },
  ]);
  const jsonModificationFunctions = await evaluateSql(
    "SELECT JSON_SET('{\"a\":1}', '$.a', 2, '$.b', 'x') AS set_document, JSON_INSERT('{\"a\":1}', '$.a', 2, '$.b', 'x') AS inserted_document, JSON_REPLACE('{\"a\":1}', '$.a', 2, '$.b', 'x') AS replaced_document, JSON_REMOVE('{\"a\":1,\"items\":[1,2]}', '$.a', '$.items[0]') AS removed_document, JSON_ARRAY_INSERT('[1,2]', '$[1]', 9) AS inserted_array, JSON_ARRAY(1, 'x', NULL) AS json_array, JSON_OBJECT('a', 1, 'b', 'x') AS json_object, JSON_QUOTE(1) AS quoted_number, SUM(value) AS value FROM A",
  );
  assert.deepEqual(jsonModificationFunctions.instances.map((instance) => ({ labels: instance.labels, values: instance.values })), [
    {
      labels: {
        set_document: '{"a":2,"b":"x"}',
        inserted_document: '{"a":1,"b":"x"}',
        replaced_document: '{"a":2}',
        removed_document: '{"items":[2]}',
        inserted_array: '[1,9,2]',
        json_array: '[1,"x",null]',
        json_object: '{"a":1,"b":"x"}',
        quoted_number: '"1"',
      },
      values: { B: 9 },
    },
  ]);

  const jsonTable = await evaluateSql(
    "SELECT CAST(jt.ordinality AS TEXT) AS ordinal, jt.service AS service, CAST(jt.present AS TEXT) AS present, jt.missing AS missing, jt.id AS value FROM JSON_TABLE('[{\"id\":10,\"service\":\"api\"},{\"id\":20,\"service\":\"worker\"}]', '$[*]' COLUMNS(ordinality FOR ORDINALITY, id INT PATH '$.id', service VARCHAR(20) PATH '$.service', present TINYINT EXISTS PATH '$.id', missing VARCHAR(10) PATH '$.missing' DEFAULT '\"none\"' ON EMPTY)) AS jt ORDER BY jt.ordinality",
  );
  assert.deepEqual(jsonTable.instances, [
    { labels: { ordinal: "1", service: "api", present: "1", missing: "none" }, state: "Alerting", values: { B: 10 } },
    { labels: { ordinal: "2", service: "worker", present: "1", missing: "none" }, state: "Alerting", values: { B: 20 } },
  ]);

  const nestedJsonTable = await evaluateSql(
    "SELECT parent.service AS service, CAST(parent.ordinality AS TEXT) AS item, parent.item_value AS value FROM JSON_TABLE('[{\"service\":\"api\",\"items\":[{\"value\":3},{\"value\":4}]},{\"service\":\"empty\",\"items\":[]}]', '$[*]' COLUMNS(service VARCHAR(20) PATH '$.service', NESTED PATH '$.items[*]' COLUMNS(ordinality FOR ORDINALITY, item_value INT PATH '$.value'))) AS parent ORDER BY parent.service, parent.ordinality",
  );
  assert.deepEqual(nestedJsonTable.instances, [
    { labels: { service: "api", item: "1" }, state: "Alerting", values: { B: 3 } },
    { labels: { service: "api", item: "2" }, state: "Alerting", values: { B: 4 } },
    { labels: { service: "empty" }, state: "NoData" },
  ]);
  const siblingJsonTable = await evaluateSql(
    "SELECT CAST(jt.parent_value AS TEXT) AS parent_value, CAST(jt.left_ordinal AS TEXT) AS left_ordinal, CAST(jt.right_ordinal AS TEXT) AS right_ordinal, CAST(jt.left_has_value AS TEXT) AS left_has_value, CAST(jt.right_has_value AS TEXT) AS right_has_value, CAST(jt.left_value AS TEXT) AS left_value, CAST(jt.right_value AS TEXT) AS right_value, COALESCE(jt.left_value, jt.right_value) AS value FROM JSON_TABLE('[{\"a\":1,\"left\":[11,12],\"right\":[21,22]}]', '$[*]' COLUMNS(parent_value INT PATH '$.a', NESTED PATH '$.left[*]' COLUMNS(left_ordinal FOR ORDINALITY, left_has_value TINYINT EXISTS PATH '$', left_value INT PATH '$'), NESTED PATH '$.right[*]' COLUMNS(right_ordinal FOR ORDINALITY, right_has_value TINYINT EXISTS PATH '$', right_value INT PATH '$'))) AS jt ORDER BY jt.left_value IS NULL, jt.left_value, jt.right_value",
  );
  assert.deepEqual(siblingJsonTable.instances, [
    { labels: { parent_value: "1", left_ordinal: "1", left_has_value: "1", left_value: "11" }, state: "Alerting", values: { B: 11 } },
    { labels: { parent_value: "1", left_ordinal: "2", left_has_value: "1", left_value: "12" }, state: "Alerting", values: { B: 12 } },
    { labels: { parent_value: "1", right_ordinal: "1", right_has_value: "1", right_value: "21" }, state: "Alerting", values: { B: 21 } },
    { labels: { parent_value: "1", right_ordinal: "2", right_has_value: "1", right_value: "22" }, state: "Alerting", values: { B: 22 } },
  ]);
  const recursiveJsonTable = await evaluateSql(
    "SELECT jt.service AS service, CAST(jt.group_number AS TEXT) AS group_number, CAST(jt.item_number AS TEXT) AS item_number, CAST(jt.other_number AS TEXT) AS other_number, COALESCE(jt.item, jt.other) AS value FROM JSON_TABLE('[{\"service\":\"api\",\"groups\":[{\"items\":[1,2]},{\"items\":[3]}],\"other\":[9]}]', '$[*]' COLUMNS(service VARCHAR(20) PATH '$.service', NESTED PATH '$.groups[*]' COLUMNS(group_number FOR ORDINALITY, NESTED PATH '$.items[*]' COLUMNS(item_number FOR ORDINALITY, item INT PATH '$')), NESTED PATH '$.other[*]' COLUMNS(other_number FOR ORDINALITY, other INT PATH '$'))) jt ORDER BY jt.other_number IS NOT NULL, jt.group_number, jt.item_number",
  );
  assert.deepEqual(recursiveJsonTable.instances, [
    { labels: { service: "api", group_number: "1", item_number: "1" }, state: "Alerting", values: { B: 1 } },
    { labels: { service: "api", group_number: "1", item_number: "2" }, state: "Alerting", values: { B: 2 } },
    { labels: { service: "api", group_number: "2", item_number: "1" }, state: "Alerting", values: { B: 3 } },
    { labels: { service: "api", other_number: "1" }, state: "Alerting", values: { B: 9 } },
  ]);
  const jsonTableErrorDefault = await evaluateSql("SELECT jt.value AS value FROM JSON_TABLE('[{\"value\":{\"nested\":1}}]', '$[*]' COLUMNS(value INT PATH '$.value' DEFAULT '9' ON ERROR)) jt");
  assert.deepEqual(jsonTableErrorDefault.instances, [{ labels: {}, state: "Alerting", values: { B: 9 } }]);
  const jsonTableInvalidNumber = await evaluateSql("SELECT jt.value AS value FROM JSON_TABLE('[{\"value\":\"bad\"}]', '$[*]' COLUMNS(value INT PATH '$.value' DEFAULT '9' ON ERROR)) jt");
  assert.deepEqual(jsonTableInvalidNumber.instances, [{ labels: {}, state: "Alerting", values: { B: 9 } }]);
  const jsonTableScalarTypes = await evaluateSql("SELECT jt.date_value AS date_value, jt.datetime_value AS datetime_value, jt.time_value AS time_value, jt.payload AS payload, jt.year_value AS value FROM JSON_TABLE('[{\"date\":\"2024-02-29\",\"datetime\":\"2024-02-29 12:34:56.123\",\"time\":\"12:34:56.789\",\"payload\":{\"a\":2},\"year\":2024}]', '$[*]' COLUMNS(date_value DATE PATH '$.date', datetime_value DATETIME(3) PATH '$.datetime', time_value TIME(3) PATH '$.time', payload JSON PATH '$.payload', year_value YEAR PATH '$.year')) jt");
  assert.deepEqual(jsonTableScalarTypes.instances, [{ labels: { date_value: "2024-02-29", datetime_value: "2024-02-29 12:34:56.123", time_value: "12:34:56.789", payload: "{\"a\":2}" }, state: "Alerting", values: { B: 2024 } }]);
  const jsonTableBinaryTypes = await evaluateSql("SELECT HEX(jt.fixed_binary) AS fixed_binary, HEX(jt.variable_binary) AS variable_binary, jt.value AS value FROM JSON_TABLE('[{\"fixed\":\"a\",\"variable\":\"a\",\"value\":7}]', '$[*]' COLUMNS(fixed_binary BINARY(3) PATH '$.fixed', variable_binary VARBINARY(3) PATH '$.variable', value INT PATH '$.value')) jt");
  assert.deepEqual(jsonTableBinaryTypes.instances, [{ labels: { fixed_binary: "610000", variable_binary: "61" }, state: "Alerting", values: { B: 7 } }]);
  const jsonTableBitEnumSetTypes = await evaluateSql("SELECT HEX(jt.bits) AS bits, HEX(jt.wide_bits) AS wide_bits, jt.choice AS choice, jt.choice_by_index AS choice_by_index, jt.colors AS colors, jt.colors_by_mask AS colors_by_mask, jt.value AS value FROM JSON_TABLE('[{\"bits\":5,\"wide_bits\":257,\"choice\":\"large\",\"choice_index\":1,\"colors\":\"green,red\",\"colors_mask\":5,\"value\":7},{\"bits\":0,\"wide_bits\":1,\"choice\":\"small\",\"choice_index\":2,\"colors\":\"\",\"colors_mask\":0,\"value\":8}]', '$[*]' COLUMNS(bits BIT(3) PATH '$.bits', wide_bits BIT(9) PATH '$.wide_bits', choice ENUM('small', 'large') PATH '$.choice', choice_by_index ENUM('small', 'large') PATH '$.choice_index', colors SET('red', 'blue', 'green') PATH '$.colors', colors_by_mask SET('red', 'blue', 'green') PATH '$.colors_mask', value INT PATH '$.value')) jt ORDER BY jt.value");
  assert.deepEqual(jsonTableBitEnumSetTypes.instances, [
    { labels: { bits: "05", wide_bits: "0101", choice: "large", choice_by_index: "small", colors: "red,green", colors_by_mask: "red,green" }, state: "Alerting", values: { B: 7 } },
    { labels: { bits: "00", wide_bits: "0001", choice: "small", choice_by_index: "large", colors: "", colors_by_mask: "" }, state: "Alerting", values: { B: 8 } },
  ]);
  const jsonTableEscapedEnumMember = await evaluateSql("SELECT jt.choice AS choice, 8 AS value FROM JSON_TABLE(JSON_ARRAY(JSON_OBJECT('choice', 'it''s')), '$[*]' COLUMNS(choice ENUM('it''s', 'other') PATH '$.choice')) jt");
  assert.deepEqual(jsonTableEscapedEnumMember.instances, [{ labels: { choice: "it's" }, state: "Alerting", values: { B: 8 } }]);
  const jsonTableMaximumBitValue = await evaluateSql("SELECT HEX(jt.bits) AS bits, 9 AS value FROM JSON_TABLE('[{\"bits\":18446744073709551615}]', '$[*]' COLUMNS(bits BIT(64) PATH '$.bits')) jt");
  assert.deepEqual(jsonTableMaximumBitValue.instances, [{ labels: { bits: "FFFFFFFFFFFFFFFF" }, state: "Alerting", values: { B: 9 } }]);
  const jsonTableEnumErrorDefault = await evaluateSql("SELECT jt.choice AS choice, jt.value AS value FROM JSON_TABLE('[{\"choice\":\"unknown\",\"value\":9}]', '$[*]' COLUMNS(choice ENUM('small', 'large') PATH '$.choice' DEFAULT '\"small\"' ON ERROR, value INT PATH '$.value')) jt");
  assert.deepEqual(jsonTableEnumErrorDefault.instances, [{ labels: { choice: "small" }, state: "Alerting", values: { B: 9 } }]);
  await assert.rejects(
    evaluateSql("SELECT jt.value AS value FROM JSON_TABLE('[{\"value\":1}]', '$[*]' COLUMNS(value INT PATH '$.missing' ERROR ON EMPTY)) jt"),
    /JSON_TABLE column has no match for ON EMPTY/,
  );
  await assert.rejects(
    evaluateSql("SELECT jt.value AS value FROM JSON_TABLE('[{\"value\":1}]', '$[*]' COLUMNS(value BIT(65) PATH '$.value')) jt"),
    /JSON_TABLE BIT width must be between 1 and 64/,
  );
  await assert.rejects(
    evaluateSql("SELECT jt.service AS service, jt.required_value AS value FROM JSON_TABLE('[{\"service\":\"empty\",\"items\":[]}]', '$[*]' COLUMNS(service VARCHAR(20) PATH '$.service', NESTED PATH '$.items[*]' COLUMNS(required_value INT PATH '$' ERROR ON EMPTY))) jt"),
    /JSON_TABLE column has no match for ON EMPTY/,
  );
  const expandedJsonTable = await evaluateSql("SELECT jt.* FROM JSON_TABLE('[{\"value\":1,\"label\":\"row\"}]', '$[*]' COLUMNS(value INT PATH '$.value', label VARCHAR(5) PATH '$.label')) jt");
  assert.deepEqual(expandedJsonTable.instances, [{ labels: { label: "row" }, state: "Alerting", values: { B: 1 } }]);
  const unqualifiedJsonTable = await evaluateSql("SELECT service, id AS value FROM JSON_TABLE('[{\"id\":10,\"service\":\"api\"},{\"id\":20,\"service\":\"worker\"}]', '$[*]' COLUMNS(id INT PATH '$.id', service VARCHAR(20) PATH '$.service')) jt WHERE id > 10 ORDER BY id");
  assert.deepEqual(unqualifiedJsonTable.instances, [{ labels: { service: "worker" }, state: "Alerting", values: { A: 5, B: 20 } }]);
  const mixedSourceJsonTable = await evaluateSql("SELECT service, id AS value FROM A CROSS JOIN JSON_TABLE('[{\"id\":10}]', '$[*]' COLUMNS(id INT PATH '$.id')) jt ORDER BY service");
  assert.deepEqual(mixedSourceJsonTable.instances, [
    { labels: { service: "api" }, state: "Alerting", values: { A: 4, B: 10 } },
    { labels: { service: "worker" }, state: "Alerting", values: { A: 5, B: 10 } },
  ]);
  const commaSourceJsonTable = await evaluateSql("SELECT service, id AS value FROM A, JSON_TABLE('[{\"id\":10}]', '$[*]' COLUMNS(id INT PATH '$.id')) jt ORDER BY service");
  assert.deepEqual(commaSourceJsonTable.instances, mixedSourceJsonTable.instances);
  const cteSourceJsonTable = await evaluateSql("WITH source AS (SELECT service FROM A) SELECT source.service AS service, id AS value FROM source CROSS JOIN JSON_TABLE('[{\"id\":10}]', '$[*]' COLUMNS(id INT PATH '$.id')) jt ORDER BY service");
  assert.deepEqual(cteSourceJsonTable.instances, mixedSourceJsonTable.instances);
  const scopedCteJsonTable = await evaluateSql("WITH source AS (SELECT id AS nested_id FROM JSON_TABLE('[{\"id\":1}]', '$[*]' COLUMNS(id INT PATH '$.id')) jt) SELECT id AS value FROM JSON_TABLE('[{\"id\":2}]', '$[*]' COLUMNS(id INT PATH '$.id')) jt");
  assert.deepEqual(scopedCteJsonTable.instances, [{ labels: {}, state: "Alerting", values: { B: 2 } }]);
  const scopedSubqueryJsonTable = await evaluateSql("SELECT (SELECT jt.id FROM JSON_TABLE('[{\"id\":1}]', '$[*]' COLUMNS(id INT PATH '$.id')) jt) + (SELECT jt.id FROM JSON_TABLE('[{\"id\":2}]', '$[*]' COLUMNS(id INT PATH '$.id')) jt) AS value FROM A LIMIT 1");
  assert.deepEqual(scopedSubqueryJsonTable.instances, [{ labels: {}, state: "Alerting", values: { B: 3 } }]);
  const correlatedScopedJsonTable = await evaluateSql("SELECT (SELECT jt.id) AS value FROM JSON_TABLE('[{\"id\":2}]', '$[*]' COLUMNS(id INT PATH '$.id')) jt LIMIT 1");
  assert.deepEqual(correlatedScopedJsonTable.instances, [{ labels: {}, state: "Alerting", values: { B: 2 } }]);
  await assert.rejects(
    evaluateSql("SELECT jt.id AS value FROM JSON_TABLE('[{\"id\":1}]', '$[*]' COLUMNS(id INT PATH '$.id')) jt CROSS JOIN JSON_TABLE('[{\"id\":2}]', '$[*]' COLUMNS(id INT PATH '$.id')) jt"),
    /JSON_TABLE table alias jt is duplicated/,
  );
  await assert.rejects(
    evaluateSql("SELECT service, value FROM A CROSS JOIN JSON_TABLE('[{\"value\":10}]', '$[*]' COLUMNS(value INT PATH '$.value')) jt"),
    /SQL column value is ambiguous/,
  );
  await assert.rejects(
    evaluateSql("WITH source AS (SELECT value FROM A) SELECT value FROM source CROSS JOIN JSON_TABLE('[{\"value\":10}]', '$[*]' COLUMNS(value INT PATH '$.value')) jt"),
    /SQL column value is ambiguous/,
  );
  await assert.rejects(
    evaluateSql("SELECT id AS value FROM JSON_TABLE('[{\"id\":10}]', '$[*]' COLUMNS(id INT PATH '$.id')) left_table CROSS JOIN JSON_TABLE('[{\"id\":20}]', '$[*]' COLUMNS(id INT PATH '$.id')) right_table"),
    /SQL column id is ambiguous/,
  );
  const bareStarJsonTable = await evaluateSql("SELECT * FROM JSON_TABLE('[{\"value\":2,\"label\":\"star\"}]', '$[*]' COLUMNS(value INT PATH '$.value', label VARCHAR(5) PATH '$.label')) jt");
  assert.deepEqual(bareStarJsonTable.instances, [{ labels: { label: "star" }, state: "Alerting", values: { B: 2 } }]);
  const correlatedJsonTable = await evaluateSql("SELECT jt.service AS service, A.value AS value FROM A CROSS JOIN JSON_TABLE(JSON_ARRAY(A.service), '$[*]' COLUMNS(service VARCHAR(20) PATH '$')) AS jt ORDER BY A.service");
  assert.deepEqual(correlatedJsonTable.instances, [
    { labels: { service: "api" }, state: "Alerting", values: { A: 4, B: 4 } },
    { labels: { service: "worker" }, state: "Alerting", values: { A: 5, B: 5 } },
  ]);

  const conversionFunctions = await evaluateSql(
    "SELECT CAST(CONVERT('42tail', SIGNED INTEGER) AS TEXT) AS signed_integer, CAST(CONVERT('9223372036854775808', SIGNED) AS TEXT) AS signed_max, CAST(CONVERT('-1', UNSIGNED) AS TEXT) AS unsigned_max, CAST(CONVERT('-12.345', DECIMAL(6, 2)) AS TEXT) AS decimal_value, CAST(CONVERT('-1.005', DECIMAL(4, 2)) AS TEXT) AS decimal_tie, CAST(CAST('42tail' AS SIGNED) AS TEXT) AS cast_signed, CAST('2024-02-29' AS DATE) AS cast_date, CAST('2024-02-29' AS DATETIME) AS cast_datetime, CAST(CAST('-1' AS UNSIGNED) AS TEXT) AS cast_unsigned, CAST(CAST('1.005' AS DECIMAL(4, 2)) AS TEXT) AS cast_decimal, CONVERT('grafana', CHAR(3)) AS character_value, CONVERT(CONVERT(123, CHAR), CHAR(2)) AS nested_convert, CONVERT('api', CHAR CHARACTER SET utf8mb4) AS charset_type, CONVERT('Müller' USING latin1) AS latin1_value, CONVERT('€' USING latin1) AS latin1_euro, CONVERT('💙' USING utf8) AS utf8_mb3, CONVERT('💙' USING utf8mb4) AS utf8_mb4, HEX(CONVERT('💙' USING BINARY)) AS binary_hex, CONVERT('💙' USING ascii) AS ascii_value, CONVERT('2024-02-29 12:34:56.123456', DATE) AS date_value, CONVERT('2024-02-29', DATETIME) AS datetime_value, CONVERT('12:34:56.123456', TIME(3)) AS time_value, CAST(CONVERT('{\"a\":1}', JSON) AS TEXT) AS json_value, QUOTE('Don''t!') AS quoted_string, QUOTE(CHAR(26)) AS quoted_control, QUOTE(CONCAT('C:', CHAR(92), 'temp', CHAR(0))) AS quoted_path, QUOTE(NULL) AS quoted_null, QUOTE(42) AS quoted_number, SUM(value) AS value FROM A",
  );
  assert.deepEqual(conversionFunctions.instances.map((instance) => ({ labels: instance.labels, values: instance.values })), [
    {
      labels: {
        signed_integer: "42",
        signed_max: "9223372036854775807",
        unsigned_max: "18446744073709551615",
        decimal_value: "-12.35",
        decimal_tie: "-1.01",
        cast_signed: "42",
        cast_date: "2024-02-29",
        cast_datetime: "2024-02-29 00:00:00",
        cast_unsigned: "18446744073709551615",
        cast_decimal: "1.01",
        character_value: "gra",
        nested_convert: "12",
        charset_type: "api",
        latin1_value: "Müller",
        latin1_euro: "€",
        utf8_mb3: "?",
        utf8_mb4: "💙",
        binary_hex: "F09F9299",
        ascii_value: "?",
        date_value: "2024-02-29",
        datetime_value: "2024-02-29 00:00:00",
        time_value: "12:34:56.123",
        json_value: "{\"a\":1}",
        quoted_string: "'Don\\'t!'",
        quoted_control: "'\\Z'",
        quoted_path: String.raw`'C:\\temp\0'`,
        quoted_null: "NULL",
        quoted_number: "'42'",
      },
      values: { B: 9 },
    },
  ]);
  await assert.rejects(evaluateSql("SELECT CONVERT('a' USING unsupported_charset) AS label, SUM(value) AS value FROM A"), /CONVERT does not support character set unsupported_charset/);
  await assert.rejects(evaluateSql("SELECT CONVERT('not json', JSON) AS label, SUM(value) AS value FROM A"), /CONVERT received invalid JSON/);

  const dateFormatting = await evaluateSql(
    "SELECT DATE_FORMAT('2009-10-04 22:23:00', '%W %M %Y %r %T %j') AS formatted, DATE_FORMAT('1900-10-04 22:23:00', '%D %y %a %d %m %b %j') AS format_tokens, GET_FORMAT(DATE, 'EUR') AS euro_format, STR_TO_DATE('01,5,2013', '%d,%m,%Y') AS parsed, STR_TO_DATE('abc', 'abc') AS zero_date, STR_TO_DATE('2023-02-31', '%Y-%m-%d') AS individual_parts, STR_TO_DATE('200442 Monday', '%X%V %W') AS week_date, DATE_FORMAT('69-01-01', '%Y') AS short_year_69, DATE_FORMAT('70-01-01', '%Y') AS short_year_70, DATE_FORMAT(STR_TO_DATE('01,5,2013', '%d,%m,%Y'), '%Y-%m-%d') AS normalized, SUM(value) AS value FROM A",
  );
  assert.deepEqual(dateFormatting.instances.map((instance) => ({ labels: instance.labels, values: instance.values })), [
    {
      labels: {
        formatted: "Sunday October 2009 10:23:00 PM 22:23:00 277",
        format_tokens: "4th 00 Thu 04 10 Oct 277",
        euro_format: "%d.%m.%Y",
        parsed: "2013-05-01",
        zero_date: "0000-00-00",
        individual_parts: "2023-02-31",
        week_date: "2004-10-18",
        short_year_69: "2069",
        short_year_70: "1970",
        normalized: "2013-05-01",
      },
      values: { B: 9 },
    },
  ]);

  const dateArithmetic = await evaluateSql(
    "SELECT DATE_ADD('2024-03-31', INTERVAL 1 MONTH) AS month_end, DATE_ADD('2020-01-31', INTERVAL 1 MONTH) AS leap_month_end, DATE_ADD(DATE '2024-03-31', INTERVAL 1 MONTH) AS typed_date, DATE_ADD('2024-01-01', INTERVAL 1 DAY_SECOND) AS date_with_second, DATE_SUB('2025-01-01 00:00:00', INTERVAL '1 1:1:1' DAY_SECOND) AS subtracted, ADDDATE('2008-01-02', 31) AS added_days, SUBDATE('2008-01-02', 31) AS subtracted_days, ADDDATE('2008-01-02', INTERVAL 1 MONTH) AS added_month, SUBDATE('2008-01-02', INTERVAL 1 MONTH) AS subtracted_month, DATE_ADD('2020-01-01 00:00:00', INTERVAL '1.5' SECOND_MICROSECOND) AS fractional_seconds, DATE_ADD('2100-12-31 23:59:59', INTERVAL '1:1' MINUTE_SECOND) AS compound_minute, DATE_ADD('1900-01-01 00:00:00', INTERVAL '-1 10' DAY_HOUR) AS compound_day, DATE_ADD('1992-12-31 23:59:59.000002', INTERVAL '1.999999' SECOND_MICROSECOND) AS compound_fraction, TIMESTAMPADD(MONTH, 1, '2024-03-31') AS timestamp_added, TIMESTAMPADD(SQL_TSI_DAY, 1, DATE '2018-12-31') AS timestamp_typed, DATE_FORMAT('2018-12-31 23:59:59' + INTERVAL 1 SECOND, '%Y-%m-%d %H:%i:%s') AS interval_expression, DATE_FORMAT(INTERVAL 1 DAY + DATE '2018-12-31', '%Y-%m-%d') AS interval_left, CAST(TIMESTAMPDIFF(MONTH, '2003-02-01', '2003-05-01') AS TEXT) AS month_difference, CAST(TIMESTAMPDIFF(DAY, '2024-01-01', '2024-01-03') AS TEXT) AS day_difference, CAST(TIMESTAMPDIFF(MICROSECOND, '2024-01-01 00:00:00.000001', '2024-01-01 00:00:00.000003') AS TEXT) AS microsecond_difference, SUM(value) AS value FROM A",
  );
  assert.deepEqual(dateArithmetic.instances.map((instance) => ({ labels: instance.labels, values: instance.values })), [
    {
      labels: {
        month_end: "2024-04-30",
        leap_month_end: "2020-02-29",
        typed_date: "2024-04-30",
        date_with_second: "2024-01-01 00:00:01",
        subtracted: "2024-12-30 22:58:59",
        added_days: "2008-02-02",
        subtracted_days: "2007-12-02",
        added_month: "2008-02-02",
        subtracted_month: "2007-12-02",
        fractional_seconds: "2020-01-01 00:00:01.5",
        compound_minute: "2101-01-01 00:01:00",
        compound_day: "1899-12-30 14:00:00",
        compound_fraction: "1993-01-01 00:00:01.000001",
        timestamp_added: "2024-04-30",
        timestamp_typed: "2019-01-01",
        interval_expression: "2019-01-01 00:00:00",
        interval_left: "2019-01-01",
        month_difference: "3",
        day_difference: "2",
        microsecond_difference: "2",
      },
      values: { B: 9 },
    },
  ]);

  const dateParts = await evaluateSql(
    "SELECT CAST(YEAR('2008-02-03') AS TEXT) AS year, CAST(MONTH('2008-02-03') AS TEXT) AS month, CAST(DAY('2008-02-03') AS TEXT) AS day, DAYNAME('2008-02-03') AS day_name, MONTHNAME('2008-02-03') AS month_name, CAST(DAYOFWEEK('2007-02-03') AS TEXT) AS day_of_week, CAST(WEEKDAY('2008-02-03') AS TEXT) AS weekday, CAST(WEEK('2008-02-20', 1) AS TEXT) AS week, CAST(WEEK('2000-01-01', 2) AS TEXT) AS week_2000, CAST(WEEKOFYEAR('2008-02-20') AS TEXT) AS week_of_year, CAST(YEARWEEK('2000-01-01') AS TEXT) AS year_week, CAST(QUARTER('2008-04-01') AS TEXT) AS quarter, CAST(DAYOFYEAR('2007-02-03') AS TEXT) AS day_of_year, CAST(DATEDIFF('2007-12-31 23:59:59', '2007-12-30') AS TEXT) AS date_difference, LAST_DAY('2004-01-01 01:01:01') AS last_day, CAST(TO_DAYS('2000-07-03') AS TEXT) AS day_number, FROM_DAYS(730669) AS restored_date, DATE_FORMAT(FROM_UNIXTIME(UNIX_TIMESTAMP('2015-11-13 10:20:19')), '%Y-%m-%d %H:%i:%s') AS unix_round_trip, CAST(EXTRACT(YEAR_MONTH FROM '2019-07-02 01:02:03') AS TEXT) AS year_month, CAST(EXTRACT(DAY_MICROSECOND FROM '2004-02-03 01:02:03.004005') AS TEXT) AS day_microsecond, DATE_FORMAT('1999-01-01', '%X %V %x %v') AS week_format, CAST(UNIX_TIMESTAMP('2015-11-13 10:20:19.012') AS TEXT) AS unix_fraction, SUM(value) AS value FROM A",
  );
  assert.deepEqual(dateParts.instances.map((instance) => ({ labels: instance.labels, values: instance.values })), [
    {
      labels: {
        year: "2008",
        month: "2",
        day: "3",
        day_name: "Sunday",
        month_name: "February",
        day_of_week: "7",
        weekday: "6",
        week: "8",
        week_2000: "52",
        week_of_year: "8",
        year_week: "199952",
        quarter: "2",
        day_of_year: "34",
        date_difference: "1",
        last_day: "2004-01-31",
        day_number: "730669",
        restored_date: "2000-07-03",
        unix_round_trip: "2015-11-13 10:20:19",
        year_month: "201907",
        day_microsecond: "3010203004005",
        week_format: "1998 52 1998 53",
        unix_fraction: "1447410019.012",
      },
      values: { B: 9 },
    },
  ]);

  const timeFunctions = await evaluateSql(
    "SELECT TIME('2003-12-31 01:02:03.000123') AS extracted_time, TIME_FORMAT('100:00:00', '%H %k %h %I %l') AS formatted_time, CAST(HOUR('272:59:59') AS TEXT) AS hour, CAST(MINUTE('10:05:03') AS TEXT) AS minute, CAST(SECOND('10:05:03') AS TEXT) AS second, CAST(MICROSECOND('12:00:00.123456') AS TEXT) AS microsecond, CAST(TIME_TO_SEC('22:23:00') AS TEXT) AS seconds, SEC_TO_TIME(2378) AS converted_time, TIMEDIFF('2008-12-31 23:59:59.000001', '2008-12-30 01:01:01.000002') AS difference, SUM(value) AS value FROM A",
  );
  assert.deepEqual(timeFunctions.instances.map((instance) => ({ labels: instance.labels, values: instance.values })), [
    {
      labels: {
        extracted_time: "01:02:03.000123",
        formatted_time: "100 100 04 04 4",
        hour: "272",
        minute: "5",
        second: "3",
        microsecond: "123456",
        seconds: "80580",
        converted_time: "00:39:38",
        difference: "46:58:57.999999",
      },
      values: { B: 9 },
    },
  ]);
});

test("applies SQL query length and execution timeout limits", async (context) => {
  const { dataSources } = await stores(context);
  const queryRegistry = new DataSourceQueryRegistry().register("mock-metrics", {
    execute() {
      return { frames: [] };
    },
  });
  const rule = (expression: string) => alertRule({
    A: {
      datasourceUID: "__expr__",
      relativeTimeRange: { from: 0, to: 0 },
      source: true,
      model: { type: "sql", format: "alerting", expression },
    },
  });
  const lengthLimited = new DataSourceAlertRuleEvaluationProvider({ dataSources, queryRegistry, maxSqlQueryLength: 8 });
  await assert.rejects(lengthLimited.evaluate(evaluationContext(rule("SELECT 100 AS value"))), /maximum query length/);

  const timeoutLimited = new DataSourceAlertRuleEvaluationProvider({ dataSources, queryRegistry, sqlTimeoutMs: 1 });
  await assert.rejects(timeoutLimited.evaluate(evaluationContext(rule("SELECT 1 AS value"))), /execution timeout/);
});

test("math expressions evaluate constants, parentheses, boolean operators, and Grafana functions", async (context) => {
  const { dataSources } = await stores(context);
  const queryRegistry = new DataSourceQueryRegistry().register("mock-metrics", {
    execute({ query }) {
      return { frames: [timeSeriesFrame(query.refId, [{ host: "api-a", value: 6 }])] };
    },
  });
  const provider = new DataSourceAlertRuleEvaluationProvider({ dataSources, queryRegistry });
  const result = await provider.evaluate(evaluationContext(alertRule({
    A: {
      datasourceUID: "metrics",
      relativeTimeRange: { from: "5m", to: "0" },
      model: { expr: "request_rate", refId: "A" },
    },
    B: {
      datasourceUID: "__expr__",
      source: true,
      model: {
        type: "math",
        expression: "($A >= 6) && (abs(-1) == 1) && (round(2.5) == 3) && (round(-1.5) == -2) && (floor(3.5) == 3) && (ceil(3.5) == 4) && (is_inf($A / 0) == 1) && (2 ** 3 ** 2 == 64) && (-2 ** 2 == 4)",
      },
    },
  })));
  assert.deepEqual(result.instances, [{ labels: { host: "api-a" }, state: "Alerting", values: { A: 6, B: 1 } }]);
});

test("math joins subset labels through chained operations and preserves shared timestamps", async (context) => {
  const { dataSources } = await stores(context);
  const queryRegistry = new DataSourceQueryRegistry().register("mock-metrics", {
    execute({ query }) {
      if (query.refId === "A") {
        return { frames: [labelledTimeSeriesFrame(query.refId, [{ labels: { host: "api-a" }, value: 10 }], [1_000, 2_000, 3_000])] };
      }
      return { frames: [labelledTimeSeriesFrame(query.refId, [{ labels: { host: "api-a", region: "west" }, value: 20 }], [2_000, 3_000, 4_000])] };
    },
  });
  const provider = new DataSourceAlertRuleEvaluationProvider({ dataSources, queryRegistry });
  const query = (refId: string) => ({
    datasourceUID: "metrics",
    relativeTimeRange: { from: "5m", to: "0" },
    model: { expr: `metric_${refId}`, refId },
  });
  const result = await provider.evaluate(evaluationContext(alertRule({
    A: query("A"),
    B: query("B"),
    C: {
      datasourceUID: "__expr__",
      source: true,
      model: { type: "math", expression: "$A + $B + 072 + 0x2A" },
    },
  })));
  assert.deepEqual(result.instances, [
    { labels: { host: "api-a", region: "west" }, state: "Alerting", values: { B: 22, C: 133 } },
  ]);
});

test("math keeps subset matches in input order and uses original labels for expression values", async (context) => {
  const { dataSources } = await stores(context);
  const queryRegistry = new DataSourceQueryRegistry().register("mock-metrics", {
    execute({ query }) {
      const values = query.refId === "A"
        ? [
          { labels: { host: "a" }, value: 10 },
          { labels: { host: "b", region: "east" }, value: 20 },
        ]
        : [
          { labels: { host: "b", region: "west" }, value: 100 },
          { labels: { host: "a", region: "south" }, value: 1 },
          { labels: { host: "b", region: "east" }, value: 30 },
          { labels: { host: "a", region: "north" }, value: 3 },
        ];
      return { frames: [labelledTimeSeriesFrame(query.refId, values, [1_000])] };
    },
  });
  const provider = new DataSourceAlertRuleEvaluationProvider({ dataSources, queryRegistry });
  const query = { datasourceUID: "metrics", relativeTimeRange: { from: "5m", to: "0" }, model: {} };
  const expressions = {
    A: query,
    B: query,
    C: { model: { type: "math", expression: "2" } },
    D: { source: true, model: { type: "math", expression: "$A - $B + $C" } },
  };

  const result = await provider.evaluate(evaluationContext(alertRule(expressions, { host: "fixed" })));
  assert.deepEqual(result.instances, [
    { labels: { host: "fixed", region: "south" }, state: "Alerting", values: { B: 1, C: 2, D: 11 } },
    { labels: { host: "fixed", region: "north" }, state: "Alerting", values: { B: 3, C: 2, D: 9 } },
    { labels: { host: "fixed", region: "east" }, state: "Normal", values: { A: 20, B: 30, C: 2, D: -8 } },
  ]);
  await assert.rejects(provider.evaluate(evaluationContext(alertRule(expressions, { region: "fixed" }))), /duplicate label sets/);
});

test("alert values keep the first matching series even when its last sample is not finite", async (context) => {
  const { dataSources } = await stores(context);
  const queryRegistry = new DataSourceQueryRegistry().register("mock-metrics", {
    execute({ query }) {
      const values = query.refId === "A"
        ? [
          { host: "a", value: Number.NaN }, { host: "a", value: 1 },
          { host: "b", value: 2 }, { host: "b", value: 3 },
        ]
        : [{ host: "b", value: 10 }, { host: "a", value: 20 }, { host: "c", value: 30 }];
      return { frames: [timeSeriesFrame(query.refId, values)] };
    },
  });
  const provider = new DataSourceAlertRuleEvaluationProvider({ dataSources, queryRegistry });
  const query = { datasourceUID: "metrics", relativeTimeRange: { from: "5m", to: "0" }, model: {} };
  const result = await provider.evaluate(evaluationContext(alertRule({ A: query, B: { ...query, source: true } })));
  assert.deepEqual(result.instances, [
    { labels: { host: "b" }, state: "Alerting", values: { A: 2, B: 10 } },
    { labels: { host: "a" }, state: "Alerting", values: { B: 20 } },
    { labels: { host: "c" }, state: "Alerting", values: { B: 30 } },
  ]);
});

test("math combines incompatible singleton labels and strips the output labels", async (context) => {
  const { dataSources } = await stores(context);
  const queryRegistry = new DataSourceQueryRegistry().register("mock-metrics", {
    execute({ query }) {
      const host = query.refId === "A" ? "api-a" : "api-b";
      return { frames: [labelledTimeSeriesFrame(query.refId, [{ labels: { host }, value: query.refId === "A" ? 10 : 20 }])] };
    },
  });
  const provider = new DataSourceAlertRuleEvaluationProvider({ dataSources, queryRegistry });
  const query = (refId: string) => ({
    datasourceUID: "metrics",
    relativeTimeRange: { from: "5m", to: "0" },
    model: { expr: `metric_${refId}`, refId },
  });
  const result = await provider.evaluate(evaluationContext(alertRule({
    A: query("A"),
    B: query("B"),
    C: { datasourceUID: "__expr__", source: true, model: { type: "math", expression: "$A + $B" } },
  })));
  assert.deepEqual(result.instances, [{ labels: {}, state: "Alerting", values: { C: 34 } }]);
});

test("math constants cover null, NaN, infinity, and number classification", async (context) => {
  const { dataSources } = await stores(context);
  const provider = new DataSourceAlertRuleEvaluationProvider({
    dataSources,
    queryRegistry: new DataSourceQueryRegistry(),
  });
  const result = await provider.evaluate(evaluationContext(alertRule({
    A: {
      datasourceUID: "__expr__",
      source: true,
      model: { type: "math", expression: "is_null(null()) + is_nan(nan()) + is_inf(inf()) + is_number(infn())" },
    },
  })));
  assert.deepEqual(result.instances, [{ labels: {}, state: "Alerting", values: { A: 3 } }]);
});

test("resample downsamples values into windows before math aligns timestamps", async (context) => {
  const { dataSources } = await stores(context);
  const queryRegistry = new DataSourceQueryRegistry().register("mock-metrics", {
    execute({ query }) {
      if (query.refId === "A") {
        return { frames: [labelledTimeSeriesFrame(query.refId, [{ labels: { host: "api-a" }, value: 1 }], [0, 10, 20, 30, 40])] };
      }
      return { frames: [labelledTimeSeriesFrame(query.refId, [{ labels: { host: "api-a" }, value: 2.5 }], [20])] };
    },
  });
  const provider = new DataSourceAlertRuleEvaluationProvider({ dataSources, queryRegistry });
  const query = (refId: string) => ({
    datasourceUID: "metrics",
    relativeTimeRange: { from: "40ms", to: "0" },
    model: { expr: `metric_${refId}`, refId },
  });
  const range = { from: "40ms", to: "0" };
  const result = await provider.evaluate(evaluationContext(alertRule({
    A: query("A"),
    B: {
      datasourceUID: "__expr__",
      relativeTimeRange: range,
      model: { type: "resample", expression: "$A", window: "20ms", downsampler: "mean", upsampler: "fillna" },
    },
    C: query("C"),
    D: { datasourceUID: "__expr__", source: true, model: { type: "math", expression: "$B == $C" } },
  }), 40));
  assert.deepEqual(result.instances, [
    { labels: { host: "api-a" }, state: "Alerting", values: { A: 5, B: 4.5, C: 2.5, D: 1 } },
  ]);
});

test("resample last preserves a null final value in a multi-point window", async (context) => {
  const { dataSources } = await stores(context);
  const queryRegistry = new DataSourceQueryRegistry().register("mock-metrics", {
    execute({ query }) {
      return {
        frames: [{
          schema: {
            refId: query.refId,
            fields: [
              { name: "time", type: "time" },
              { name: "value", type: "number", labels: { host: "api-a" } },
            ],
          },
          data: { values: [[0, 10, 20], [7, 5, null]] },
        }],
      };
    },
  });
  const provider = new DataSourceAlertRuleEvaluationProvider({ dataSources, queryRegistry });
  const result = await provider.evaluate(evaluationContext(alertRule({
    A: {
      datasourceUID: "metrics",
      relativeTimeRange: { from: "20ms", to: "0" },
      model: { expr: "request_rate", refId: "A" },
    },
    B: {
      datasourceUID: "__expr__",
      relativeTimeRange: { from: "20ms", to: "0" },
      model: { type: "resample", expression: "A", window: "20ms", downsampler: "last", upsampler: "fillna" },
    },
    C: { datasourceUID: "__expr__", source: true, model: { type: "math", expression: "is_null($B)" } },
  }), 20));
  assert.deepEqual(result.instances, [{ labels: { host: "api-a" }, state: "Alerting", values: { C: 1 } }]);
});

test("resample pad, backfilling, and fillna use their configured upsampling rules", async (context) => {
  const { dataSources } = await stores(context);
  const cases = [
    { upsampler: "pad", targetTime: 20, expression: "$B == $C", inputTimes: [10, 30, 40], comparisonValue: 2 },
    { upsampler: "backfilling", targetTime: 0, expression: "$B == $C", inputTimes: [10, 30, 40], comparisonValue: 2 },
    { upsampler: "fillna", targetTime: 20, expression: "is_null($B) == $C", inputTimes: [10, 30], comparisonValue: 1 },
  ];
  for (const item of cases) {
    const queryRegistry = new DataSourceQueryRegistry().register("mock-metrics", {
      execute({ query }) {
        if (query.refId === "A") {
          return { frames: [labelledTimeSeriesFrame(query.refId, [{ labels: { host: "api-a" }, value: 2 }], item.inputTimes)] };
        }
        return { frames: [labelledTimeSeriesFrame(query.refId, [{ labels: { host: "api-a" }, value: item.comparisonValue }], [item.targetTime])] };
      },
    });
    const provider = new DataSourceAlertRuleEvaluationProvider({ dataSources, queryRegistry });
    const query = (refId: string) => ({
      datasourceUID: "metrics",
      relativeTimeRange: { from: "40ms", to: "0" },
      model: { expr: `metric_${refId}`, refId },
    });
    const result = await provider.evaluate(evaluationContext(alertRule({
      A: query("A"),
      B: {
        datasourceUID: "__expr__",
        relativeTimeRange: { from: "40ms", to: "0" },
        model: { type: "resample", expression: "$A", window: "10ms", downsampler: "last", upsampler: item.upsampler },
      },
      C: query("C"),
      D: { datasourceUID: "__expr__", source: true, model: { type: "math", expression: item.expression } },
    }), 40));
    const values = { A: item.inputTimes.length === 2 ? 3 : 4, C: item.comparisonValue, D: 1 };
    if (item.upsampler !== "fillna") {
      Object.assign(values, { B: 4 });
    }
    assert.deepEqual(result.instances, [
      { labels: { host: "api-a" }, state: "Alerting", values },
    ]);
  }
});

test("classic conditions reduce queries and combine condition results in order", async (context) => {
  const { dataSources } = await stores(context);
  let emptyResults = false;
  const queryRegistry = new DataSourceQueryRegistry().register("mock-metrics", {
    execute({ query }) {
      return { frames: emptyResults ? [] : [timeSeriesFrame(query.refId, [
        { host: "api-a", value: 80 },
        { host: "api-b", value: 20 },
      ])] };
    },
  });
  const provider = new DataSourceAlertRuleEvaluationProvider({ dataSources, queryRegistry });
  const query = {
    datasourceUID: "metrics",
    relativeTimeRange: { from: "5m", to: "0" },
    model: { expr: "request_rate", refId: "A" },
  };
  const classicCondition = (operator: string) => ({
    datasourceUID: "__expr__",
    source: true,
    model: {
      type: "classic_conditions",
      conditions: [
        {
          query: { params: ["A"] },
          reducer: { type: "avg" },
          evaluator: { type: "gt", params: [50] },
          operator: { type: "and" },
        },
        {
          query: { params: ["A"] },
          reducer: { type: "avg" },
          evaluator: { type: "lt", params: [10] },
          operator: { type: operator },
        },
      ],
    },
  });

  for (const [operator, state, value] of [["or", "Alerting", 1], ["and", "Normal", 0], ["logic-or", "Alerting", 1]] as const) {
    const result = await provider.evaluate(evaluationContext(alertRule({ A: query, B: classicCondition(operator) })));
    assert.deepEqual(result.instances, [{ labels: {}, state, values: { B: value } }]);
  }

  emptyResults = true;
  const noValueResult = await provider.evaluate(evaluationContext(alertRule({
    A: query,
    B: {
      datasourceUID: "__expr__",
      source: true,
      model: {
        type: "classic_conditions",
        conditions: [{
          query: { params: ["A"] },
          reducer: { type: "last" },
          evaluator: { type: "no_value", params: [] },
          operator: { type: "and" },
        }],
      },
    },
  })));
  assert.deepEqual(noValueResult.instances, [{ labels: {}, state: "Alerting", values: { B: 1 } }]);
});

test("reduce follows strict, drop-non-number, and replace-non-number behavior", async (context) => {
  const { dataSources } = await stores(context);
  const queryRegistry = new DataSourceQueryRegistry().register("mock-metrics", {
    execute({ query }) {
      return {
        frames: [{
          schema: {
            refId: query.refId,
            fields: [
              { name: "time", type: "time" },
              { name: "value", type: "number", labels: { host: "api-a" } },
            ],
          },
          data: { values: [[1_000, 2_000, 3_000, 4_000], [1, null, Number.NaN, Number.POSITIVE_INFINITY]] },
        }],
      };
    },
  });
  const provider = new DataSourceAlertRuleEvaluationProvider({ dataSources, queryRegistry });
  const query = {
    datasourceUID: "metrics",
    relativeTimeRange: { from: "5m", to: "0" },
    model: { expr: "request_rate", refId: "A" },
  };
  const reduce = (reducer: string, settings?: Record<string, unknown>) => ({
    datasourceUID: "__expr__",
    model: { type: "reduce", expression: "$A", reducer, ...(settings === undefined ? {} : { settings }) },
  });
  const result = await provider.evaluate(evaluationContext(alertRule({
    A: query,
    B: reduce("sum"),
    C: reduce("count"),
    D: reduce("count", { mode: "dropNN" }),
    E: reduce("sum", { mode: "replaceNN", replaceWithValue: 5 }),
    F: {
      datasourceUID: "__expr__",
      source: true,
      model: { type: "math", expression: "is_nan($B) && ($C == 4) && ($D == 1) && ($E == 16)" },
    },
  })));
  assert.deepEqual(result.instances, [{ labels: { host: "api-a" }, state: "Alerting", values: { C: 4, D: 1, E: 16, F: 1 } }]);
});

test("starts built-in alert evaluation when explicitly enabled on the app", async (context) => {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  await users.ensureInitialAdmin({
    disableInitialAdminCreation: false,
    adminUser: "admin",
    adminPassword: "admin",
    adminEmail: "admin@localhost",
  });
  const resources = new ResourceStore(database);
  const dataSources = new DataSourceStore(database, secretKey);
  dataSources.create(1, { uid: "metrics", name: "Metrics", type: "mock-metrics" });
  const queryRegistry = new DataSourceQueryRegistry().register("mock-metrics", {
    execute({ query }) {
      return { frames: [timeSeriesFrame(query.refId, [{ host: "api-a", value: 90 }])] };
    },
  });
  resources.create(folderDefinition, "default", {
    apiVersion: "folder.grafana.app/v1",
    kind: "Folder",
    metadata: { name: "alerts" },
    spec: { title: "Alerts" },
  });
  const rule = resources.create(alertRuleDefinition, "default", {
    apiVersion: "rules.alerting.grafana.app/v1beta1",
    kind: "AlertRule",
    metadata: { name: "high-rate", annotations: { "grafana.app/folder": "alerts" } },
    spec: {
      title: "High rate",
      trigger: { interval: "10s" },
      noDataState: "NoData",
      execErrState: "Error",
      expressions: {
        A: {
          datasourceUID: "metrics",
          relativeTimeRange: { from: "5m", to: "0" },
          model: { refId: "A", expr: "request_rate" },
        },
        B: {
          datasourceUID: "__expr__",
          source: true,
          model: {
            refId: "B",
            type: "threshold",
            expression: "A",
            conditions: [{ evaluator: { type: "gt", params: [50] } }],
          },
        },
      },
    },
  });
  const app = createGrafanaApp({
    config: loadConfig({}),
    database,
    userStore: users,
    resourceStore: resources,
    dataSourceStore: dataSources,
    dataSourceQueryRegistry: queryRegistry,
    enableBuiltInAlertRuleEvaluation: true,
  });
  context.after(() => app.close());
  await app.ready();
  let evaluated = resources.get(alertRuleDefinition, "default", rule.metadata.name);
  for (let attempt = 0; attempt < 100 && evaluated?.status?.state !== "Firing"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    evaluated = resources.get(alertRuleDefinition, "default", rule.metadata.name);
  }
  assert.equal(evaluated?.status?.state, "Firing");
  assert.equal(evaluated?.status?.health, "OK");
});

test("annotation frames such as linked trace exemplars do not create alert instances", async (context) => {
  const { dataSources } = await stores(context);
  const annotations = timeSeriesFrame("A", [{ host: "trace", value: 100 }]);
  annotations.schema.meta = { dataTopic: "annotations", custom: { resultType: "exemplar" } };
  const queryRegistry = new DataSourceQueryRegistry().register("mock-metrics", {
    execute: () => ({ frames: [annotations] }),
  });
  const provider = new DataSourceAlertRuleEvaluationProvider({ dataSources, queryRegistry });
  const rule = alertRule({
    A: { datasourceUID: "metrics", relativeTimeRange: { from: "5m", to: "0" }, source: true, model: { expr: "up", refId: "A" } },
  });
  assert.deepEqual(await provider.evaluate(evaluationContext(rule)), { instances: [{ labels: {}, state: "NoData" }] });
});
