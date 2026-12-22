import assert from "node:assert/strict";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { UserStore } from "../src/identity/user-store.js";
import { alertRuleDefinition } from "../src/resources/alerting.js";
import {
  AlertRuleEvaluator,
  AlertRuleEvaluationStateStore,
  type AlertRuleEvaluationProvider,
} from "../src/resources/alerting-evaluator-worker.js";
import {
  transitionAlertInstance,
  type AlertInstanceSnapshot,
} from "../src/resources/alerting-evaluator.js";
import { folderDefinition } from "../src/resources/routes.js";
import { ResourceStore } from "../src/resources/resource-store.js";

const alertLabels = { instance: "node-a", job: "node" };

test("alert instance transitions apply pending, keep-firing, and error policies", () => {
  const pending = transitionAlertInstance({ for: "20s" }, undefined, { labels: alertLabels, state: "Alerting" }, 1_000);
  assert.equal(pending.state, "Pending");
  assert.equal(pending.pendingSince, new Date(1_000).toISOString());

  const firing = transitionAlertInstance(
    { for: "20s" },
    pending,
    { labels: alertLabels, state: "Alerting", values: { A: 91 } },
    21_000,
  );
  assert.equal(firing.state, "Firing");
  assert.deepEqual(firing.values, { A: 91 });

  const recovering = transitionAlertInstance(
    { keepFiringFor: "30s" },
    firing,
    { labels: alertLabels, state: "Normal" },
    31_000,
  );
  assert.equal(recovering.state, "Recovering");
  assert.equal(recovering.recoveringSince, new Date(31_000).toISOString());

  const firingAgain = transitionAlertInstance(
    { keepFiringFor: "30s" },
    recovering,
    { labels: alertLabels, state: "Alerting" },
    41_000,
  );
  assert.equal(firingAgain.state, "Firing");
  assert.equal(firingAgain.firingSince, firing.firingSince);
  assert.equal("recoveringSince" in firingAgain, false);

  const keepLast = transitionAlertInstance(
    { execErrState: "KeepLast" },
    firingAgain,
    { labels: alertLabels, state: "Error", error: "query unavailable" },
    51_000,
  );
  assert.equal(keepLast.state, "Firing");
  assert.equal(keepLast.stateReason, "KeepLast");
  assert.equal(keepLast.lastError, "query unavailable");
});

test("no-data state policies map to no-data, normal, alerting, and keep-last states", () => {
  const noData = transitionAlertInstance({ noDataState: "NoData" }, undefined, { labels: {}, state: "NoData" }, 10_000);
  const ok = transitionAlertInstance({ noDataState: "Ok" }, undefined, { labels: {}, state: "NoData" }, 10_000);
  const alerting = transitionAlertInstance({ noDataState: "Alerting" }, undefined, { labels: {}, state: "NoData" }, 10_000);
  const errorAsHealthy = transitionAlertInstance({ execErrState: "Ok" }, undefined, { labels: {}, state: "Error", error: "query failed" }, 10_000);
  const previous: AlertInstanceSnapshot = {
    labels: alertLabels,
    state: "Pending",
    pendingSince: new Date(1_000).toISOString(),
    stateSince: new Date(1_000).toISOString(),
    lastEvaluationTime: new Date(1_000).toISOString(),
    values: {},
    stateReason: "Evaluated",
  };
  const keepLast = transitionAlertInstance({ for: "20s", noDataState: "KeepLast" }, previous, {
    labels: alertLabels,
    state: "NoData",
  }, 10_000);

  assert.equal(noData.state, "NoData");
  assert.equal(ok.state, "Healthy");
  assert.equal(ok.evaluationCause, "NoData");
  assert.equal(errorAsHealthy.state, "Healthy");
  assert.equal(errorAsHealthy.evaluationCause, "Error");
  assert.equal(errorAsHealthy.lastError, "query failed");
  assert.equal(alerting.state, "Firing");
  assert.equal(keepLast.state, "Pending");
  assert.equal(keepLast.stateReason, "KeepLast");
});

test("no-data and execution-error policies observe the pending period", () => {
  const noDataPending = transitionAlertInstance(
    { for: "20s", noDataState: "NoData" },
    undefined,
    { labels: alertLabels, state: "NoData" },
    1_000,
  );
  const noData = transitionAlertInstance(
    { for: "20s", noDataState: "NoData" },
    noDataPending,
    { labels: alertLabels, state: "NoData" },
    21_000,
  );
  const errorPending = transitionAlertInstance(
    { for: "20s", execErrState: "Error" },
    undefined,
    { labels: alertLabels, state: "Error", error: "query failed" },
    1_000,
  );
  const error = transitionAlertInstance(
    { for: "20s", execErrState: "Error" },
    errorPending,
    { labels: alertLabels, state: "Error", error: "query failed" },
    21_000,
  );
  const keptPending = transitionAlertInstance(
    { for: "20s", execErrState: "KeepLast" },
    errorPending,
    { labels: alertLabels, state: "Error", error: "query failed" },
    11_000,
  );
  const keptFiring = transitionAlertInstance(
    { for: "20s", execErrState: "KeepLast" },
    keptPending,
    { labels: alertLabels, state: "Error", error: "query failed" },
    21_000,
  );

  assert.equal(noDataPending.state, "Pending");
  assert.equal(noData.state, "NoData");
  assert.equal(errorPending.state, "Pending");
  assert.equal(error.state, "Error");
  assert.equal(keptPending.state, "Pending");
  assert.equal(keptFiring.state, "Firing");
  assert.equal(keptFiring.stateReason, "KeepLast");
});

test("scheduled evaluator persists instance snapshots and resolves missing series on the configured interval", async (context) => {
  const database = new SqliteDatabase(":memory:");
  context.after(() => database.close());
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
  const rule = store.create(alertRuleDefinition, "default", {
    apiVersion: "rules.alerting.grafana.app/v1beta1",
    kind: "AlertRule",
    metadata: { name: "high-cpu", annotations: { "grafana.app/folder": "alerts" } },
    spec: {
      title: "High CPU",
      trigger: { interval: "10s" },
      for: "20s",
      noDataState: "Ok",
      execErrState: "Error",
      expressions: { A: { source: true, model: { expr: "cpu_usage > 80" } } },
    },
  });

  let now = 1_000;
  let nextInstances = [{ labels: alertLabels, state: "Alerting" as const, values: { A: 91 } }];
  const calls: Array<{ at: string; previous: AlertInstanceSnapshot[] }> = [];
  const provider: AlertRuleEvaluationProvider = {
    evaluate({ rule: currentRule, scheduledAt, previousInstances }) {
      assert.equal(currentRule.metadata.name, "high-cpu");
      calls.push({ at: scheduledAt, previous: previousInstances });
      return { instances: nextInstances };
    },
  };
  const stateStore = new AlertRuleEvaluationStateStore(database);
  const evaluator = new AlertRuleEvaluator({ store, users, provider, stateStore, now: () => now });

  await evaluator.runOnce(now);
  assert.equal(store.get(alertRuleDefinition, "default", "high-cpu")?.status?.state, "Pending");
  now = 11_000;
  await evaluator.runOnce(now);
  assert.equal(store.get(alertRuleDefinition, "default", "high-cpu")?.status?.state, "Pending");
  now = 21_000;
  await evaluator.runOnce(now);
  assert.equal(store.get(alertRuleDefinition, "default", "high-cpu")?.status?.state, "Firing");
  assert.deepEqual(stateStore.list("default", rule.metadata.uid).map(({ state }) => state), ["Firing"]);

  const restoredStateStore = new AlertRuleEvaluationStateStore(database);
  assert.deepEqual(restoredStateStore.list("default", rule.metadata.uid).map(({ state }) => state), ["Firing"]);
  assert.equal(calls[2]?.previous[0]?.state, "Pending");

  nextInstances = [];
  now = 31_000;
  await evaluator.runOnce(now);
  assert.equal(store.get(alertRuleDefinition, "default", "high-cpu")?.status?.state, "Firing");
  assert.equal(stateStore.list("default", rule.metadata.uid)[0]?.missingEvaluations, 1);
  now = 41_000;
  await evaluator.runOnce(now);
  const resolved = store.get(alertRuleDefinition, "default", "high-cpu");
  assert.equal(resolved?.status?.state, "Inactive");
  assert.equal((resolved?.status?.totals as { firing: number }).firing, 0);
  assert.equal(stateStore.list("default", rule.metadata.uid).length, 0);

  nextInstances = [{ labels: alertLabels, state: "NoData" }];
  now = 51_000;
  await evaluator.runOnce(now);
  const noDataStatus = store.get(alertRuleDefinition, "default", "high-cpu")?.status;
  assert.equal(noDataStatus?.health, "OK");
  assert.equal(noDataStatus?.state, "Healthy");

  nextInstances = [{ labels: alertLabels, state: "Error", error: "data source unavailable" }];
  now = 61_000;
  await evaluator.runOnce(now);
  const errorStatus = store.get(alertRuleDefinition, "default", "high-cpu")?.status;
  assert.equal(errorStatus?.health, "Error");
  assert.equal(errorStatus?.lastError, "data source unavailable");
});

test("paused rules publish paused status without calling the evaluation provider", async (context) => {
  const database = new SqliteDatabase(":memory:");
  context.after(() => database.close());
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
  store.create(alertRuleDefinition, "default", {
    apiVersion: "rules.alerting.grafana.app/v1beta1",
    kind: "AlertRule",
    metadata: { name: "paused-rule", annotations: { "grafana.app/folder": "alerts" } },
    spec: {
      title: "Paused rule",
      trigger: { interval: "10s" },
      paused: true,
      noDataState: "NoData",
      execErrState: "Error",
      expressions: { A: { source: true, model: { expr: "up" } } },
    },
  });

  let evaluations = 0;
  const evaluator = new AlertRuleEvaluator({
    store,
    users,
    provider: { evaluate: () => { evaluations += 1; return { instances: [] }; } },
    now: () => 1_000,
  });
  await evaluator.runOnce(1_000);

  const paused = store.get(alertRuleDefinition, "default", "paused-rule");
  assert.equal(evaluations, 0);
  assert.equal(paused?.status?.health, "Paused");
  assert.equal(paused?.status?.state, "Inactive");
});

test("application lifecycle starts and stops the configured alert evaluator", async (context) => {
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
  store.create(alertRuleDefinition, "default", {
    apiVersion: "rules.alerting.grafana.app/v1beta1",
    kind: "AlertRule",
    metadata: { name: "lifecycle-rule", annotations: { "grafana.app/folder": "alerts" } },
    spec: {
      title: "Lifecycle rule",
      trigger: { interval: "10s" },
      noDataState: "NoData",
      execErrState: "Error",
      expressions: { A: { source: true, model: { expr: "up" } } },
    },
  });

  let signal: AbortSignal | undefined;
  let finishEvaluation: (() => void) | undefined;
  const evaluated = new Promise<void>((resolve) => { finishEvaluation = resolve; });
  const app = createGrafanaApp({
    config: {
      server: { host: "127.0.0.1", port: 0 },
      database: { path: ":memory:" },
      build: { version: "test", commit: "test" },
      anonymous: { hideVersion: false },
      security: {
        disableInitialAdminCreation: false,
        allowOrganizationCreation: true,
        adminUser: "admin",
        adminPassword: "admin",
        adminEmail: "admin@localhost",
      },
      auth: {
        basicAuthEnabled: true,
        loginCookieName: "grafana_session",
        secureCookie: false,
        sessionMaximumLifetimeMs: 30 * 24 * 60 * 60 * 1_000,
        sessionMaximumInactiveMs: 7 * 24 * 60 * 60 * 1_000,
      },
      healthCacheMs: 5_000,
    },
    database,
    userStore: users,
    resourceStore: store,
    alertRuleEvaluationProvider: {
      evaluate(contextValue) {
        signal = contextValue.signal;
        finishEvaluation?.();
        return { instances: [{ labels: alertLabels, state: "Alerting" }] };
      },
    },
  });
  context.after(() => app.close());

  await app.ready();
  await evaluated;
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(store.get(alertRuleDefinition, "default", "lifecycle-rule")?.status?.state, "Firing");
  assert.equal(signal?.aborted, false);

  await app.close();
  assert.equal(signal?.aborted, true);
});
