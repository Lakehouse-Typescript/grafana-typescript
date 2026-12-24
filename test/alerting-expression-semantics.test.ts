import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { DataSourceQueryRegistry, type DataFrame } from "../src/datasources/query.js";
import { DataSourceStore } from "../src/datasources/store.js";
import { UserStore } from "../src/identity/user-store.js";
import type { AlertInstanceSnapshot } from "../src/resources/alerting-evaluator.js";
import { DataSourceAlertRuleEvaluationProvider } from "../src/resources/alerting-expression-provider.js";

const evaluatedAt = 2_000_000;

function series(values: Array<number | null>, ...labels: Array<Record<string, string> | undefined>): DataFrame {
  return {
    schema: {
      fields: [
        { name: "time", type: "time" },
        ...labels.map((fieldLabels, index) => ({ name: `value${index}`, type: "number", ...(fieldLabels ? { labels: fieldLabels } : {}) })),
      ],
    },
    data: { values: [values.map((_value, index) => evaluatedAt - (values.length - 1 - index)), ...labels.map(() => values)] },
  };
}

function snapshot(labels: Record<string, string>, state: AlertInstanceSnapshot["state"], extra: Partial<AlertInstanceSnapshot> = {}): AlertInstanceSnapshot {
  const time = new Date(evaluatedAt - 10_000).toISOString();
  return { labels, state, stateSince: time, lastEvaluationTime: time, values: {}, stateReason: "Evaluated", ...extra };
}

/** Evaluates a rule whose queries return the given frames; the last expression decides the state. */
async function evaluator(context: TestContext) {
  const database = new SqliteDatabase(":memory:");
  context.after(() => database.close());
  await new UserStore(database).ensureInitialAdmin({
    disableInitialAdminCreation: false,
    adminUser: "admin",
    adminPassword: "admin",
    adminEmail: "admin@localhost",
  });
  const dataSources = new DataSourceStore(database, "alerting-semantics-test-secret-key-32b");
  dataSources.create(1, { uid: "metrics", name: "Metrics", type: "mock-metrics" });
  return async (
    queries: Record<string, DataFrame[]>,
    expressions: Record<string, Record<string, unknown>>,
    options: { labels?: Record<string, string>; previousInstances?: AlertInstanceSnapshot[] } = {},
  ) => {
    const relativeTimeRange = { from: "10m", to: "0" };
    const queryRegistry = new DataSourceQueryRegistry().register("mock-metrics", {
      execute: ({ query }) => ({ frames: queries[query.refId]! }),
    });
    const sourceRefId = Object.keys(expressions).at(-1);
    const { instances } = await new DataSourceAlertRuleEvaluationProvider({ dataSources, queryRegistry }).evaluate({
      namespace: "default",
      scheduledAt: new Date(evaluatedAt).toISOString(),
      previousInstances: options.previousInstances ?? [],
      signal: new AbortController().signal,
      rule: {
        apiVersion: "rules.alerting.grafana.app/v1beta1",
        kind: "AlertRule",
        metadata: {
          name: "rule", namespace: "default", uid: "rule-uid", resourceVersion: "1", generation: 1,
          creationTimestamp: new Date(0).toISOString(), labels: {}, annotations: {},
        },
        spec: {
          title: "Rule",
          labels: options.labels ?? {},
          expressions: Object.fromEntries([
            ...Object.keys(queries).map((refId) => [refId, { datasourceUID: "metrics", relativeTimeRange, model: { refId } }]),
            ...Object.entries(expressions).map(([refId, model]) => [refId, { datasourceUID: "__expr__", relativeTimeRange, source: refId === sourceRefId, model }]),
          ]),
        },
      },
    });
    return instances;
  };
}

const threshold = (expression: string, type: string, params: number[], unloadEvaluator?: { type: string; params: number[] }) =>
  ({ type: "threshold", expression, conditions: [{ evaluator: { type, params }, ...(unloadEvaluator ? { unloadEvaluator } : {}) }] });

test("a single unlabelled series joins with labelled series in math expressions", async (context) => {
  const evaluate = await evaluator(context);
  const instances = await evaluate(
    { A: [series([40, 50], { host: "a" }, { host: "b" })], B: [series([100, 100], undefined)] },
    {
      C: { type: "reduce", expression: "A", reducer: "last" },
      D: { type: "reduce", expression: "B", reducer: "last" },
      E: { type: "math", expression: "$C / $D * 100 > 45" },
    },
  );
  assert.deepEqual(instances.map(({ labels, state }) => ({ labels, state })), [
    { labels: { host: "a" }, state: "Alerting" },
    { labels: { host: "b" }, state: "Alerting" },
  ]);
  assert.deepEqual((await evaluate({ A: [series([5], undefined)] }, { B: threshold("A", "gt", [1]) })).map(({ labels }) => labels), [{}]);
  // Several unlabelled series still need something to tell them apart.
  assert.deepEqual(
    (await evaluate({ A: [series([5], undefined, undefined)] }, { B: threshold("A", "gt", [1]) })).map(({ labels }) => labels),
    [{ __name__: "value0" }, { __name__: "value1" }],
  );
});

test("a strict last reducer keeps a null final value as missing data", async (context) => {
  const evaluate = await evaluator(context);
  const last = { type: "reduce", expression: "A", reducer: "last" };
  const queries = { A: [series([9, null], { host: "a" })] };
  assert.equal((await evaluate(queries, { B: last, C: threshold("B", "gt", [5]) }))[0]?.state, "NoData");
  assert.equal((await evaluate(queries, { B: last, C: { type: "math", expression: "is_null($B)" } }))[0]?.values?.C, 1);
});

test("reducers handle series that are longer than the call stack", async (context) => {
  const evaluate = await evaluator(context);
  const long = Array.from({ length: 200_000 }, (_unused, index) => index);
  const queries = { A: [series(long, { host: "a" })] };
  const instances = await evaluate(queries, {
    B: { type: "reduce", expression: "A", reducer: "max" },
    C: { type: "reduce", expression: "A", reducer: "min" },
    D: { type: "resample", expression: "A", window: "5m", downsampler: "max", upsampler: "fillna" },
    E: { type: "math", expression: "$B - $C" },
  });
  assert.deepEqual(instances[0]?.values, { A: 199_999, B: 199_999, C: 0, D: 199_999, E: 199_999 });
  const classic = (type: string, value: number) => ({
    query: { params: ["A"] }, reducer: { type }, evaluator: { type: "eq", params: [value] }, operator: { type: "and" },
  });
  const conditions = await evaluate(queries, { B: { type: "classic_conditions", conditions: [classic("max", 199_999), classic("min", 0)] } });
  assert.equal(conditions[0]?.state, "Alerting");
});

test("thresholds apply to every point of a series and accept inclusive ranges", async (context) => {
  const evaluate = await evaluator(context);
  const queries = { A: [series([10, 20, null, 30, 1], { host: "a" })] };
  const exceeded = await evaluate(queries, {
    B: threshold("A", "gt", [5]),
    C: { type: "reduce", expression: "B", reducer: "sum", settings: { mode: "dropNN" } },
  });
  assert.equal(exceeded[0]?.values?.C, 3);
  for (const [type, params, state] of [
    ["within_range_included", [1, 5], "Alerting"],
    ["within_range_inclusive", [1, 5], "Alerting"],
    ["within_range", [1, 5], "Normal"],
    ["outside_range_included", [1, 5], "Alerting"],
    ["outside_range", [1, 5], "Normal"],
  ] as const) {
    assert.equal((await evaluate(queries, { B: threshold("A", type, [...params]) }))[0]?.state, state, type);
  }
});

test("a recovery threshold keeps an alerting series alerting until it is met", async (context) => {
  const evaluate = await evaluator(context);
  const expressions = { B: { type: "reduce", expression: "A", reducer: "last" }, C: threshold("B", "gt", [50], { type: "lt", params: [15] }) };
  const labels = { team: "platform" };
  const state = async (value: number, previous?: AlertInstanceSnapshot) => (await evaluate(
    { A: [series([value], { host: "a" })] },
    expressions,
    { labels, previousInstances: previous ? [previous] : [] },
  ))[0]?.state;
  const instance = { host: "a", ...labels };

  assert.equal(await state(20), "Normal");
  assert.equal(await state(60), "Alerting");
  assert.equal(await state(20, snapshot(instance, "Firing")), "Alerting");
  assert.equal(await state(20, snapshot(instance, "Pending")), "Alerting");
  assert.equal(await state(10, snapshot(instance, "Firing")), "Normal");
  assert.equal(await state(20, snapshot({ ...instance, host: "b" }, "Firing")), "Normal");
  assert.equal(await state(20, snapshot(instance, "Recovering")), "Normal");
  // Firing because of the no-data policy is not the same as having crossed the threshold.
  assert.equal(await state(20, snapshot(instance, "Firing", { evaluationCause: "NoData" })), "Normal");
  assert.equal(await state(20, snapshot(instance, "Firing", { evaluationCause: "NoData", stateReason: "KeepLast" })), "Alerting");
});

test("SQL expressions over empty query results report no data", async (context) => {
  const evaluate = await evaluator(context);
  const sql = (expression: string) => ({ B: { type: "sql", format: "alerting", expression } });
  const noData = [{ labels: {}, state: "NoData" }];
  assert.deepEqual(await evaluate({ A: [] }, sql("SELECT AVG(__value__) AS value FROM A")), noData);
  assert.deepEqual(await evaluate({ A: [series([], { host: "a" })] }, sql("SELECT AVG(__value__) AS value FROM A")), noData);
});
