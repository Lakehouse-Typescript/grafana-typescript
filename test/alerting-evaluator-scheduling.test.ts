import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { UserStore } from "../src/identity/user-store.js";
import { alertRuleDefinition } from "../src/resources/alerting.js";
import type { AlertInstanceEvaluation } from "../src/resources/alerting-evaluator.js";
import {
  AlertRuleEvaluator,
  AlertRuleEvaluationStateStore,
  type AlertRuleEvaluationProvider,
  type AlertRuleEvaluatorOptions,
} from "../src/resources/alerting-evaluator-worker.js";
import { folderDefinition } from "../src/resources/routes.js";
import { ResourceStore } from "../src/resources/resource-store.js";

const firing: AlertInstanceEvaluation = { labels: { host: "a" }, state: "Alerting" };

async function setup(context: TestContext, evaluate: AlertRuleEvaluationProvider["evaluate"], options: Partial<AlertRuleEvaluatorOptions> = {}) {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  await users.ensureInitialAdmin({
    disableInitialAdminCreation: false,
    adminUser: "admin",
    adminPassword: "admin",
    adminEmail: "admin@localhost",
  });
  const store = new ResourceStore(database);
  store.create(folderDefinition, "default", {
    apiVersion: "folder.grafana.app/v1",
    kind: "Folder",
    metadata: { name: "alerts" },
    spec: { title: "Alerts" },
  });
  const stateStore = new AlertRuleEvaluationStateStore(database);
  const errors: unknown[] = [];
  const newEvaluator = () => new AlertRuleEvaluator({
    store, users, stateStore, provider: { evaluate }, now: () => 0, onError: (error) => errors.push(error), ...options,
  });
  const evaluator = newEvaluator();
  context.after(async () => {
    await evaluator.stop();
    database.close();
    assert.deepEqual(errors, []);
  });
  const rule = (name: string) => store.get(alertRuleDefinition, "default", name)!;
  return {
    evaluator,
    newEvaluator,
    createRule: (name: string, spec: Record<string, unknown> = {}) => store.create(alertRuleDefinition, "default", {
      apiVersion: "rules.alerting.grafana.app/v1beta1",
      kind: "AlertRule",
      metadata: { name, annotations: { "grafana.app/folder": "alerts" } },
      spec: {
        title: name,
        trigger: { interval: "10s" },
        noDataState: "NoData",
        execErrState: "Error",
        expressions: { A: { source: true, model: { expr: "up" } } },
        ...spec,
      },
    }),
    updateRule: (name: string, spec: Record<string, unknown>) => {
      const { status: _status, ...current } = rule(name);
      store.replace(alertRuleDefinition, "default", name, { ...current, spec: { ...current.spec, ...spec } });
    },
    status: (name: string) => rule(name).status as { state: string; health: string; lastError?: string; totals: Record<string, number> } | undefined,
    instances: (name: string) => stateStore.list("default", rule(name).metadata.uid),
  };
}

/** A provider call that settles only when the test says so. */
function pendingCall() {
  let resolve!: (result: { instances: AlertInstanceEvaluation[] }) => void;
  const promise = new Promise<{ instances: AlertInstanceEvaluation[] }>((settle) => { resolve = settle; });
  return { promise, resolve };
}

const turn = () => new Promise((resolve) => setImmediate(resolve));

test("a slow rule is not started twice and does not hold back other rules", async (context) => {
  const slow = pendingCall();
  const calls: string[] = [];
  const { evaluator, createRule, status } = await setup(context, ({ rule }) => {
    calls.push(rule.metadata.name);
    return rule.metadata.name === "slow" && calls.filter((name) => name === "slow").length === 1 ? slow.promise : { instances: [firing] };
  });
  createRule("slow");
  createRule("fast");

  const first = evaluator.runOnce(0);
  await turn();
  await evaluator.runOnce(10_000);
  await evaluator.runOnce(20_000);
  assert.deepEqual(calls.toSorted(), ["fast", "fast", "fast", "slow"]);
  assert.equal(status("fast")?.state, "Firing");

  slow.resolve({ instances: [firing] });
  await first;
  assert.equal(status("slow")?.state, "Firing");
  await evaluator.runOnce(21_000);
  assert.deepEqual(calls.toSorted(), ["fast", "fast", "fast", "slow", "slow"]);
});

test("at most eight rules are evaluated at once, across scheduling rounds", async (context) => {
  const calls = new Map<string, ReturnType<typeof pendingCall>>();
  const { evaluator, createRule } = await setup(context, ({ rule }) => {
    const call = pendingCall();
    calls.set(rule.metadata.name, call);
    return call.promise;
  });
  for (let index = 0; index < 6; index += 1) createRule(`first-${index}`);
  const first = evaluator.runOnce(0);
  for (let index = 0; index < 6; index += 1) createRule(`second-${index}`);
  const second = evaluator.runOnce(1_000);
  await turn();
  assert.equal(calls.size, 8);

  calls.get("first-0")!.resolve({ instances: [] });
  await turn();
  assert.equal(calls.size, 9);
  while (calls.size > 0) {
    for (const [name, call] of calls) {
      call.resolve({ instances: [] });
      calls.delete(name);
    }
    await turn();
  }
  await Promise.all([first, second]);
});

test("a provider that ignores its signal times out and cannot overwrite newer state", async (context) => {
  const stuck = pendingCall();
  let calls = 0;
  let signal: AbortSignal | undefined;
  const { evaluator, createRule, status, instances } = await setup(context, (evaluation) => {
    calls += 1;
    if (calls > 1) return { instances: [{ labels: { host: "a" }, state: "Normal" }] };
    signal = evaluation.signal;
    return stuck.promise;
  }, { evaluationTimeoutMs: 20 });
  createRule("stuck");

  await evaluator.runOnce(0);
  assert.equal(signal?.aborted, true);
  assert.equal(status("stuck")?.health, "Error");
  assert.equal(status("stuck")?.lastError, "Alert rule evaluation timed out after 20ms");

  await evaluator.runOnce(10_000);
  assert.equal(status("stuck")?.state, "Healthy");
  stuck.resolve({ instances: [firing] });
  await turn();
  assert.equal(status("stuck")?.state, "Healthy");
  assert.deepEqual(instances("stuck").map(({ state }) => state), ["Healthy"]);
});

test("a result for a rule that changed during its evaluation is dropped", async (context) => {
  const outdated = pendingCall();
  let calls = 0;
  const { evaluator, createRule, updateRule, status, instances } = await setup(context, () => {
    calls += 1;
    return calls === 1 ? outdated.promise : { instances: [{ labels: { host: "a" }, state: "Normal" }] };
  });
  createRule("edited");
  const first = evaluator.runOnce(0);
  await turn();
  updateRule("edited", { title: "Edited" });
  await evaluator.runOnce(1_000);
  assert.equal(calls, 1);
  outdated.resolve({ instances: [firing] });
  await first;
  assert.equal(status("edited")?.state, undefined);
  assert.deepEqual(instances("edited"), []);
  await evaluator.runOnce(2_000);
  assert.equal(status("edited")?.state, "Healthy");
});

test("stop waits for running evaluations, up to its timeout, and discards their results", async (context) => {
  const running = pendingCall();
  let aborted = false;
  const { evaluator, createRule, status, instances } = await setup(context, ({ signal }) => {
    signal.addEventListener("abort", () => { aborted = true; });
    return running.promise;
  });
  createRule("running");
  const evaluation = evaluator.runOnce(0);
  await turn();
  let stopped = false;
  const stop = evaluator.stop().then(() => { stopped = true; });
  assert.equal(aborted, true);
  await turn();
  assert.equal(stopped, false);
  running.resolve({ instances: [firing] });
  await Promise.all([stop, evaluation]);
  assert.equal(status("running")?.state, undefined);
  assert.deepEqual(instances("running"), []);

  const stuck = await setup(context, () => new Promise(() => undefined), { shutdownTimeoutMs: 20 });
  stuck.createRule("stuck");
  const stuckEvaluation = stuck.evaluator.runOnce(0);
  await turn();
  await Promise.all([stuck.evaluator.stop(), stuckEvaluation]);
  assert.equal(stuck.status("stuck")?.state, undefined);
});

test("a no-data policy other than NoData applies to the instances a rule already has", async (context) => {
  const hosts = [firing, { labels: { host: "b" }, state: "Normal" }] satisfies AlertInstanceEvaluation[];
  for (const [noDataState, states] of [
    ["KeepLast", { a: "Firing", b: "Healthy" }],
    ["Alerting", { a: "Firing", b: "Firing" }],
    ["Ok", { a: "Healthy", b: "Healthy" }],
  ] as const) {
    let evaluations: AlertInstanceEvaluation[] = hosts;
    const { evaluator, createRule, instances } = await setup(context, () => ({ instances: evaluations }));
    createRule("rule", { noDataState });
    await evaluator.runOnce(0);
    evaluations = [{ labels: {}, state: "NoData" }];
    for (const time of [10_000, 20_000, 30_000]) {
      await evaluator.runOnce(time);
      assert.deepEqual(Object.fromEntries(instances("rule").map(({ labels, state }) => [labels.host, state])), states, `${noDataState} at ${time}`);
    }
  }
});

test("pausing a rule clears its instances, totals, and pending period, also across a restart", async (context) => {
  const { evaluator, newEvaluator, createRule, updateRule, status, instances } = await setup(context, () => ({ instances: [firing] }));
  createRule("rule", { for: "1h" });
  await evaluator.runOnce(0);
  assert.equal(status("rule")?.totals.pending, 1);

  updateRule("rule", { paused: true });
  await evaluator.runOnce(10_000);
  assert.equal(status("rule")?.health, "Paused");
  assert.deepEqual(Object.values(status("rule")!.totals), [0, 0, 0, 0, 0, 0]);
  assert.deepEqual(instances("rule"), []);

  updateRule("rule", { paused: false });
  const restarted = newEvaluator();
  await restarted.runOnce(2 * 60 * 60 * 1_000);
  assert.equal(status("rule")?.state, "Pending");
  await restarted.stop();
});
