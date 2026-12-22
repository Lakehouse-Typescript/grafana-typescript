import assert from "node:assert/strict";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { ServiceAccountStore } from "../src/identity/service-account-store.js";
import { UserStore } from "../src/identity/user-store.js";
import { ResourceStore } from "../src/resources/resource-store.js";
import type { GlobalHybridSearchProvider } from "../src/resources/search.js";

function createConfig(): GrafanaConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "alerting-test" },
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
  };
}

function basic(): string {
  return `Basic ${Buffer.from("admin:admin").toString("base64")}`;
}

function alertRule(name: string, folder = "alerts") {
  return {
    apiVersion: "rules.alerting.grafana.app/v1beta1",
    kind: "AlertRule",
    metadata: { name, annotations: { "grafana.app/folder": folder } },
    spec: {
      title: "High CPU",
      trigger: { interval: "1m" },
      noDataState: "NoData",
      execErrState: "Error",
      missingSeriesEvalsToResolve: 3,
      expressions: {
        A: {
          datasourceUID: "prometheus",
          relativeTimeRange: { from: "5m", to: "0" },
          model: { expr: "cpu_usage > 80" },
        },
        B: { source: true, model: { type: "threshold", expression: "A" } },
      },
      notificationSettings: { type: "SimplifiedRouting", receiver: "on-call" },
      labels: { severity: "warning" },
      panelRef: { dashboardUID: "dashboard-a", panelID: 7 },
    },
  };
}

function recordingRule(name: string, folder = "alerts") {
  return {
    apiVersion: "rules.alerting.grafana.app/v1beta1",
    kind: "RecordingRule",
    metadata: { name, annotations: { "grafana.app/folder": folder } },
    spec: {
      title: "CPU rate",
      metric: "node_cpu:rate1m",
      targetDatasourceUID: "prometheus",
      trigger: { interval: "1m" },
      expressions: {
        A: {
          source: true,
          datasourceUID: "prometheus",
          relativeTimeRange: { from: "5m", to: "0" },
          model: { expr: "rate(cpu_total[1m])" },
        },
      },
    },
  };
}

async function createAlertingApp(
  context: { after(callback: () => void | Promise<void>): void },
  options: { search?: GrafanaConfig["search"]; globalHybridSearchProvider?: GlobalHybridSearchProvider } = {},
) {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const serviceAccounts = new ServiceAccountStore(database);
  const resources = new ResourceStore(database);
  const config = createConfig();
  config.search = options.search;
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({
    config,
    database,
    userStore: users,
    serviceAccountStore: serviceAccounts,
    resourceStore: resources,
    ...(options.globalHybridSearchProvider ? { globalHybridSearchProvider: options.globalHybridSearchProvider } : {}),
  });
  context.after(() => app.close());
  return app;
}

test("manages versioned alerting rules and sequences with folder and status contracts", async (context) => {
  const app = await createAlertingApp(context);
  const authorization = basic();
  const folderPath = "/apis/folder.grafana.app/v1/namespaces/default/folders";
  const alertRulesPath = "/apis/rules.alerting.grafana.app/v1beta1/namespaces/default/alertrules";
  const recordingRulesPath = "/apis/rules.alerting.grafana.app/v1beta1/namespaces/default/recordingrules";
  const sequencesPath = "/apis/rules.alerting.grafana.app/v1beta1/namespaces/default/rulesequences";
  const folder = await app.inject({
    method: "POST",
    url: folderPath,
    headers: { authorization },
    payload: { apiVersion: "folder.grafana.app/v1", kind: "Folder", metadata: { name: "alerts" }, spec: { title: "Alerts" } },
  });
  assert.equal(folder.statusCode, 201);

  const discovery = await app.inject({
    method: "GET",
    url: "/apis/rules.alerting.grafana.app/v1beta1/",
    headers: { authorization },
  });
  assert.equal(discovery.statusCode, 200);
  assert.deepEqual(discovery.json().resources.map((resource: { name: string }) => resource.name), [
    "alertrules",
    "alertrules/status",
    "recordingrules",
    "recordingrules/status",
    "rulesequences",
    "rulesequences/status",
  ]);

  const missingSource = alertRule("missing-source");
  missingSource.spec.expressions.B.source = false;
  const invalid = await app.inject({
    method: "POST",
    url: alertRulesPath,
    headers: { authorization },
    payload: missingSource,
  });
  assert.equal(invalid.statusCode, 422);
  assert.match(invalid.json().message, /exactly one expression/);

  const shortInterval = alertRule("short-interval");
  shortInterval.spec.trigger.interval = "5s";
  const rejectedInterval = await app.inject({ method: "POST", url: alertRulesPath, headers: { authorization }, payload: shortInterval });
  assert.equal(rejectedInterval.statusCode, 400);
  const missingRange = alertRule("missing-range");
  delete missingRange.spec.expressions.A.relativeTimeRange;
  const rejectedRange = await app.inject({ method: "POST", url: alertRulesPath, headers: { authorization }, payload: missingRange });
  assert.equal(rejectedRange.statusCode, 400);
  const reservedLabel = alertRule("reserved-label");
  reservedLabel.spec.labels.__grafana_autogenerated__ = "true";
  const rejectedLabel = await app.inject({ method: "POST", url: alertRulesPath, headers: { authorization }, payload: reservedLabel });
  assert.equal(rejectedLabel.statusCode, 400);
  const groupedRule = alertRule("grouped-rule");
  groupedRule.metadata.labels = { "grafana.com/group": "cpu", "grafana.com/group-index": "0" };
  const rejectedGroup = await app.inject({ method: "POST", url: alertRulesPath, headers: { authorization }, payload: groupedRule });
  assert.equal(rejectedGroup.statusCode, 400);

  const createdAlert = await app.inject({
    method: "POST",
    url: alertRulesPath,
    headers: { authorization },
    payload: alertRule("cpu-high"),
  });
  assert.equal(createdAlert.statusCode, 201);
  assert.equal(createdAlert.json().kind, "AlertRule");
  assert.equal(createdAlert.json().metadata.labels["grafana.app/folder"], "alerts");
  assert.deepEqual(createdAlert.json().status, {});

  const invalidRecording = recordingRule("invalid-recording");
  invalidRecording.spec.metric = "bad metric";
  const rejectedRecording = await app.inject({
    method: "POST",
    url: recordingRulesPath,
    headers: { authorization },
    payload: invalidRecording,
  });
  assert.equal(rejectedRecording.statusCode, 422);

  const createdRecording = await app.inject({
    method: "POST",
    url: recordingRulesPath,
    headers: { authorization },
    payload: recordingRule("cpu-rate"),
  });
  assert.equal(createdRecording.statusCode, 201);
  assert.equal(createdRecording.json().kind, "RecordingRule");

  for (const name of ["orphan-one", "orphan-two"]) {
    const created = await app.inject({ method: "POST", url: alertRulesPath, headers: { authorization }, payload: alertRule(name) });
    assert.equal(created.statusCode, 201);
  }

  const searchQuery = {
    where: { text: { value: "CPU" } },
    labelSelector: { matchLabels: { "grafana.app/folder": "alerts" } },
    fields: ["title", "name"],
    sort: [{ field: "title", direction: "asc" }],
    facets: ["title"],
    facetLimit: 1,
    limit: 1,
  };
  const firstSearch = await app.inject({
    method: "POST",
    url: `${alertRulesPath}/search`,
    headers: { authorization },
    payload: searchQuery,
  });
  assert.equal(firstSearch.statusCode, 200);
  assert.equal(firstSearch.json().metadata.totalHits, 3);
  assert.equal(firstSearch.json().items[0].resource.name, "cpu-high");
  assert.equal(typeof firstSearch.json().metadata.continue, "string");
  assert.deepEqual(firstSearch.json().facets.title, [{ value: "High CPU", count: 3 }]);
  const nextSearch = await app.inject({
    method: "POST",
    url: `${alertRulesPath}/search`,
    headers: { authorization },
    payload: { ...searchQuery, continue: firstSearch.json().metadata.continue },
  });
  assert.equal(nextSearch.statusCode, 200);
  assert.equal(nextSearch.json().items[0].resource.name, "orphan-one");
  const filteredSearch = await app.inject({
    method: "POST",
    url: `${alertRulesPath}/search`,
    headers: { authorization },
    payload: {
      where: {
        and: [
          { text: { value: "CPU" } },
          { filter: { field: "title", operator: "In", values: ["High CPU"] } },
          { range: { field: "panelRef.panelID", gte: 7, lte: 7 } },
        ],
      },
      fields: ["title", "paused", "panelRef.panelID"],
    },
  });
  assert.equal(filteredSearch.statusCode, 200);
  assert.equal(filteredSearch.json().metadata.totalHits, 3);
  assert.equal(filteredSearch.json().items[0].resource.name, "cpu-high");
  const invalidSearch = await app.inject({
    method: "POST",
    url: `${alertRulesPath}/search`,
    headers: { authorization },
    payload: { where: { exists: { field: "title" } } },
  });
  assert.equal(invalidSearch.statusCode, 422);
  const unsafeRegex = await app.inject({
    method: "POST",
    url: `${alertRulesPath}/search`,
    headers: { authorization },
    payload: { where: { regex: { field: "title", pattern: "(a+)+$" } } },
  });
  assert.equal(unsafeRegex.statusCode, 422);

  const selected = await app.inject({
    method: "GET",
    url: `${alertRulesPath}?labelSelector=grafana.app%2Ffolder%3Dalerts&fieldSelector=spec.title%3DHigh%20CPU`,
    headers: { authorization },
  });
  assert.equal(selected.statusCode, 200);
  assert.equal(selected.json().items.length, 3);
  assert.equal(selected.json().items[0].metadata.name, "cpu-high");

  const patchedAlert = await app.inject({
    method: "PATCH",
    url: `${alertRulesPath}/cpu-high`,
    headers: { authorization },
    payload: { spec: { paused: true } },
  });
  assert.equal(patchedAlert.statusCode, 200);
  assert.equal(patchedAlert.json().spec.paused, true);
  assert.notEqual(patchedAlert.json().metadata.resourceVersion, createdAlert.json().metadata.resourceVersion);
  const pausedSearch = await app.inject({
    method: "POST",
    url: `${alertRulesPath}/search`,
    headers: { authorization },
    payload: { where: { filter: { field: "paused", operator: "In", values: ["true"] } } },
  });
  assert.equal(pausedSearch.statusCode, 200);
  assert.equal(pausedSearch.json().metadata.totalHits, 1);
  assert.equal(pausedSearch.json().items[0].resource.name, "cpu-high");

  const statusPath = `${alertRulesPath}/cpu-high/status`;
  const statusWrite = await app.inject({
    method: "PUT",
    url: statusPath,
    headers: { authorization },
    payload: {
      metadata: { resourceVersion: patchedAlert.json().metadata.resourceVersion },
      status: { health: "Paused", state: "Inactive", totals: { healthy: 0, firing: 0 } },
    },
  });
  assert.equal(statusWrite.statusCode, 200);
  assert.equal(statusWrite.json().status.health, "Paused");
  const statusRead = await app.inject({ method: "GET", url: statusPath, headers: { authorization } });
  assert.deepEqual(statusRead.json().status.totals, { healthy: 0, firing: 0 });
  const invalidStatus = await app.inject({
    method: "PUT",
    url: statusPath,
    headers: { authorization },
    payload: {
      metadata: { resourceVersion: statusWrite.json().metadata.resourceVersion },
      status: { health: "Paused", totals: { firing: -1 } },
    },
  });
  assert.equal(invalidStatus.statusCode, 422);
  const staleStatusWrite = await app.inject({
    method: "PUT",
    url: statusPath,
    headers: { authorization },
    payload: { metadata: { resourceVersion: patchedAlert.json().metadata.resourceVersion }, status: { health: "OK" } },
  });
  assert.equal(staleStatusWrite.statusCode, 409);
  const patchedStatus = await app.inject({
    method: "PATCH",
    url: statusPath,
    headers: { authorization },
    payload: { status: { health: "Error" } },
  });
  assert.equal(patchedStatus.statusCode, 200);
  assert.equal(patchedStatus.json().status.state, "Inactive");
  assert.equal(patchedStatus.json().status.health, "Error");

  const sequenceBody = {
    apiVersion: "rules.alerting.grafana.app/v1beta1",
    kind: "RuleSequence",
    metadata: { name: "cpu-evaluation", annotations: { "grafana.app/folder": "alerts" } },
    spec: { trigger: { interval: "1m" }, recordingRules: [{ name: "cpu-rate" }], alertRules: [{ name: "cpu-high" }] },
  };
  const createdSequence = await app.inject({
    method: "POST",
    url: sequencesPath,
    headers: { authorization },
    payload: sequenceBody,
  });
  assert.equal(createdSequence.statusCode, 201);
  assert.equal(createdSequence.json().kind, "RuleSequence");

  const blockedCollectionDelete = await app.inject({
    method: "DELETE",
    url: recordingRulesPath,
    headers: { authorization },
  });
  assert.equal(blockedCollectionDelete.statusCode, 403);

  const secondSequence = await app.inject({
    method: "POST",
    url: sequencesPath,
    headers: { authorization },
    payload: { ...sequenceBody, metadata: { ...sequenceBody.metadata, name: "another" } },
  });
  assert.equal(secondSequence.statusCode, 403);

  const deleteMember = await app.inject({
    method: "DELETE",
    url: `${recordingRulesPath}/cpu-rate`,
    headers: { authorization },
  });
  assert.equal(deleteMember.statusCode, 403);

  const anotherFolder = await app.inject({
    method: "POST",
    url: folderPath,
    headers: { authorization },
    payload: { apiVersion: "folder.grafana.app/v1", kind: "Folder", metadata: { name: "other" }, spec: { title: "Other" } },
  });
  assert.equal(anotherFolder.statusCode, 201);
  const movedRule = await app.inject({
    method: "PUT",
    url: `${recordingRulesPath}/cpu-rate`,
    headers: { authorization },
    payload: {
      ...recordingRule("cpu-rate", "other"),
      metadata: { ...recordingRule("cpu-rate", "other").metadata, resourceVersion: createdRecording.json().metadata.resourceVersion },
    },
  });
  assert.equal(movedRule.statusCode, 403);

  const folderDeleteWhilePopulated = await app.inject({ method: "DELETE", url: `${folderPath}/alerts`, headers: { authorization } });
  assert.equal(folderDeleteWhilePopulated.statusCode, 400);

  const deletedSequence = await app.inject({ method: "DELETE", url: `${sequencesPath}/cpu-evaluation`, headers: { authorization } });
  assert.equal(deletedSequence.statusCode, 200);
  assert.equal((await app.inject({ method: "DELETE", url: `${recordingRulesPath}/cpu-rate`, headers: { authorization } })).statusCode, 200);
  assert.equal((await app.inject({ method: "DELETE", url: `${alertRulesPath}/cpu-high`, headers: { authorization } })).statusCode, 200);
  const collectionDeletePath = `${alertRulesPath}?labelSelector=grafana.app%2Ffolder%3Dalerts&limit=1`;
  const firstCollectionDelete = await app.inject({ method: "DELETE", url: collectionDeletePath, headers: { authorization } });
  assert.equal(firstCollectionDelete.statusCode, 200);
  assert.equal(firstCollectionDelete.json().details.deleted, 1);
  assert.equal(typeof firstCollectionDelete.json().details.continue, "string");
  const secondCollectionDelete = await app.inject({
    method: "DELETE",
    url: `${collectionDeletePath}&continue=${encodeURIComponent(firstCollectionDelete.json().details.continue)}`,
    headers: { authorization },
  });
  assert.equal(secondCollectionDelete.statusCode, 200);
  assert.equal(secondCollectionDelete.json().details.deleted, 1);
  assert.equal(secondCollectionDelete.json().details.continue, undefined);
  assert.equal((await app.inject({ method: "DELETE", url: `${folderPath}/alerts`, headers: { authorization } })).statusCode, 200);
});

test("converts v0alpha1 alerting rule resources to the preferred version", async (context) => {
  const app = await createAlertingApp(context);
  const authorization = basic();
  const alphaRoot = "/apis/rules.alerting.grafana.app/v0alpha1";
  const namespaceRoot = `${alphaRoot}/namespaces/default`;
  const folder = await app.inject({
    method: "POST",
    url: "/apis/folder.grafana.app/v1/namespaces/default/folders",
    headers: { authorization },
    payload: { apiVersion: "folder.grafana.app/v1", kind: "Folder", metadata: { name: "alerts" }, spec: { title: "Alerts" } },
  });
  assert.equal(folder.statusCode, 201);

  const discovery = await app.inject({ method: "GET", url: `${alphaRoot}/`, headers: { authorization } });
  assert.equal(discovery.statusCode, 200);
  assert.equal(discovery.json().groupVersion, "rules.alerting.grafana.app/v0alpha1");
  assert.deepEqual(discovery.json().resources.map((resource: { name: string }) => resource.name).filter((name: string) => !name.includes("/")), [
    "alertrules",
    "configs",
    "recordingrules",
    "rulesequences",
  ]);
  assert.ok(discovery.json().resources.some((resource: { name: string }) => resource.name === "configs/status"));

  const legacyAlert = alertRule("alpha-high");
  legacyAlert.apiVersion = "rules.alerting.grafana.app/v0alpha1";
  delete legacyAlert.spec.notificationSettings.type;
  const createdAlert = await app.inject({
    method: "POST",
    url: `${namespaceRoot}/alertrules`,
    headers: { authorization },
    payload: legacyAlert,
  });
  assert.equal(createdAlert.statusCode, 201);
  assert.equal(createdAlert.json().apiVersion, "rules.alerting.grafana.app/v0alpha1");
  assert.equal(createdAlert.json().spec.notificationSettings.type, "SimplifiedRouting");

  const recording = recordingRule("alpha-recording");
  recording.apiVersion = "rules.alerting.grafana.app/v0alpha1";
  const createdRecording = await app.inject({
    method: "POST",
    url: `${namespaceRoot}/recordingrules`,
    headers: { authorization },
    payload: recording,
  });
  assert.equal(createdRecording.statusCode, 201);

  const secondAlert = alertRule("alpha-second");
  secondAlert.apiVersion = "rules.alerting.grafana.app/v0alpha1";
  assert.equal((await app.inject({
    method: "POST",
    url: `${namespaceRoot}/alertrules`,
    headers: { authorization },
    payload: secondAlert,
  })).statusCode, 201);

  const searchedAlerts = await app.inject({
    method: "POST",
    url: `${alphaRoot}/namespaces/default/searchAlertRules`,
    headers: { authorization },
    payload: {
      apiVersion: "search.grafana.app/v0alpha1",
      kind: "SearchQuery",
      where: { regex: { field: "labels", pattern: "severity=warn.*" } },
      fields: ["name", "labels"],
      facets: ["labels"],
    },
  });
  assert.equal(searchedAlerts.statusCode, 200);
  assert.equal(searchedAlerts.json().kind, "SearchResults");
  assert.equal(searchedAlerts.json().metadata.totalHits, 2);
  assert.deepEqual(searchedAlerts.json().items.map((item: { fields: { name: string } }) => item.fields.name), [
    "alpha-high",
    "alpha-second",
  ]);
  const unsupportedSearch = await app.inject({
    method: "POST",
    url: `${alphaRoot}/namespaces/default/searchAlertRules`,
    headers: { authorization },
    payload: { where: { range: { field: "panelRef.panelID", gte: 1 } } },
  });
  assert.equal(unsupportedSearch.statusCode, 422);

  const configPath = `${namespaceRoot}/configs`;
  const invalidConfig = await app.inject({
    method: "POST",
    url: configPath,
    headers: { authorization },
    payload: {
      apiVersion: "rules.alerting.grafana.app/v0alpha1",
      kind: "Config",
      metadata: { name: "default" },
      spec: { externalRulerSync: { pollInterval: "30s" } },
    },
  });
  assert.equal(invalidConfig.statusCode, 422);
  const createdConfig = await app.inject({
    method: "POST",
    url: configPath,
    headers: { authorization },
    payload: {
      apiVersion: "rules.alerting.grafana.app/v0alpha1",
      kind: "Config",
      metadata: { name: "default" },
      spec: { externalRulerSync: { datasourceUid: "mimir", pollInterval: "10m" } },
    },
  });
  assert.equal(createdConfig.statusCode, 201);
  assert.equal(createdConfig.json().kind, "Config");
  assert.equal(createdConfig.json().apiVersion, "rules.alerting.grafana.app/v0alpha1");
  const searchedConfigs = await app.inject({
    method: "POST",
    url: `${configPath}/search`,
    headers: { authorization },
    payload: {
      where: { filter: { field: "externalRulerSync.datasourceUid", operator: "In", values: ["mimir"] } },
      fields: ["name", "externalRulerSync.pollInterval"],
    },
  });
  assert.equal(searchedConfigs.statusCode, 200);
  assert.equal(searchedConfigs.json().metadata.totalHits, 1);
  const updatedConfig = await app.inject({
    method: "PATCH",
    url: `${configPath}/default`,
    headers: { authorization },
    payload: { spec: { externalRulerSync: { pollInterval: "24h" } } },
  });
  assert.equal(updatedConfig.statusCode, 200);
  assert.equal(updatedConfig.json().spec.externalRulerSync.pollInterval, "24h");
  const invalidConfigStatus = await app.inject({
    method: "PUT",
    url: `${configPath}/default/status`,
    headers: { authorization },
    payload: { metadata: { resourceVersion: updatedConfig.json().metadata.resourceVersion }, status: { conditions: [{ type: "ExternalRulerSynced" }] } },
  });
  assert.equal(invalidConfigStatus.statusCode, 422);
  const configStatus = await app.inject({
    method: "PUT",
    url: `${configPath}/default/status`,
    headers: { authorization },
    payload: {
      metadata: { resourceVersion: updatedConfig.json().metadata.resourceVersion },
      status: {
        observedGeneration: updatedConfig.json().metadata.generation,
        conditions: [{
          type: "ExternalRulerSynced",
          status: "True",
          lastTransitionTime: "2026-12-21T12:00:00Z",
          reason: "SyncComplete",
        }],
        externalRulerSync: { datasourceUid: "mimir", origin: "api" },
      },
    },
  });
  assert.equal(configStatus.statusCode, 200);
  assert.equal(configStatus.json().status.conditions[0].type, "ExternalRulerSynced");
  const emptyInterval = await app.inject({
    method: "PATCH",
    url: `${configPath}/default`,
    headers: { authorization },
    payload: { spec: { externalRulerSync: { pollInterval: "" } } },
  });
  assert.equal(emptyInterval.statusCode, 200);
  const invalidSingleton = await app.inject({
    method: "POST",
    url: configPath,
    headers: { authorization },
    payload: {
      apiVersion: "rules.alerting.grafana.app/v0alpha1",
      kind: "Config",
      metadata: { name: "custom" },
      spec: {},
    },
  });
  assert.equal(invalidSingleton.statusCode, 422);

  const sequence = {
    apiVersion: "rules.alerting.grafana.app/v0alpha1",
    kind: "RuleSequence",
    metadata: { name: "alpha-sequence", annotations: { "grafana.app/folder": "alerts" } },
    spec: {
      trigger: { interval: "1m" },
      recordingRules: [{ name: "alpha-recording" }],
      alertingRules: [{ name: "alpha-high" }],
    },
  };
  const createdSequence = await app.inject({
    method: "POST",
    url: `${namespaceRoot}/rulesequences`,
    headers: { authorization },
    payload: sequence,
  });
  assert.equal(createdSequence.statusCode, 201);
  assert.deepEqual(createdSequence.json().spec.alertingRules, [{ name: "alpha-high" }]);
  assert.equal("alertRules" in createdSequence.json().spec, false);

  const patchedSequence = await app.inject({
    method: "PATCH",
    url: `${namespaceRoot}/rulesequences/alpha-sequence`,
    headers: { authorization },
    payload: { spec: { alertingRules: [{ name: "alpha-second" }] } },
  });
  assert.equal(patchedSequence.statusCode, 200);
  assert.deepEqual(patchedSequence.json().spec.alertingRules, [{ name: "alpha-second" }]);
  assert.deepEqual(patchedSequence.json().spec.recordingRules, [{ name: "alpha-recording" }]);

  const preferredRead = await app.inject({
    method: "GET",
    url: "/apis/rules.alerting.grafana.app/v1beta1/namespaces/default/rulesequences/alpha-sequence",
    headers: { authorization },
  });
  assert.deepEqual(preferredRead.json().spec.alertRules, [{ name: "alpha-second" }]);

  const status = await app.inject({
    method: "GET",
    url: `${namespaceRoot}/alertrules/alpha-high/status`,
    headers: { authorization },
  });
  assert.equal(status.statusCode, 200);
  assert.equal(status.json().apiVersion, "rules.alerting.grafana.app/v0alpha1");
});

test("serves gated alert-rule hybrid search through a configured provider", async (context) => {
  let observedNamespace = "";
  let observedQuery: Record<string, unknown> | undefined;
  const provider: GlobalHybridSearchProvider = {
    search: ({ namespace }, query) => {
      observedNamespace = namespace;
      observedQuery = query as unknown as Record<string, unknown>;
      return [{
        resource: {
          group: "assistant.alertrules.ext.grafana.app",
          resource: "alertrules",
          kind: "AlertRule",
          name: "cpu-high",
        },
        score: 0.9,
        title: "High CPU",
        folder: "alerts",
        chunks: [{ subresource: "", content: "CPU utilization threshold" }],
        folderTitle: "Alerts",
        managedBy: { kind: "Dashboard", id: "cpu-dashboard" },
        tags: ["alerting"],
      }];
    },
  };
  const app = await createAlertingApp(context, {
    search: { alertingHybridSearchEnabled: true },
    globalHybridSearchProvider: provider,
  });
  const path = "/apis/rules.alerting.grafana.app/v0alpha1/namespaces/default/search/hybrid";
  const response = await app.inject({
    method: "GET",
    url: `${path}?query=cpu&semanticQuery=CPU%20threshold&folder=alerts&limit=12&skipRerank=true`,
    headers: { authorization: basic() },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json(), {
    results: [{
      key: {
        namespace: "default",
        group: "assistant.alertrules.ext.grafana.app",
        resource: "alertrules",
        name: "cpu-high",
      },
      title: "High CPU",
      folder: "alerts",
      score: 0.9,
      chunks: [{ subresource: "", content: "CPU utilization threshold" }],
      folderTitle: "Alerts",
      managedByKind: "Dashboard",
      managedById: "cpu-dashboard",
      tags: ["alerting"],
    }],
    kinds: { "assistant.alertrules.ext.grafana.app/alertrules": "AlertRule" },
  });
  assert.equal(observedNamespace, "default");
  assert.equal(observedQuery?.query, "cpu");
  assert.equal(observedQuery?.limit, 12);
  assert.equal(observedQuery?.skipRerank, true);
  assert.deepEqual(observedQuery?.filters, [{ field: "folder", values: ["alerts"] }]);

  const missingQuery = await app.inject({
    method: "GET",
    url: path,
    headers: { authorization: basic() },
  });
  assert.equal(missingQuery.statusCode, 422);
});
