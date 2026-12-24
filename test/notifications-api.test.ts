import assert from "node:assert/strict";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { ServiceAccountStore } from "../src/identity/service-account-store.js";
import { UserStore } from "../src/identity/user-store.js";
import { ResourceStore } from "../src/resources/resource-store.js";

function createConfig(): GrafanaConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "notifications-test" },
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

async function createNotificationsApp(context: { after(callback: () => void | Promise<void>): void }) {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const serviceAccounts = new ServiceAccountStore(database);
  const resources = new ResourceStore(database);
  const config = createConfig();
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({
    config,
    database,
    userStore: users,
    serviceAccountStore: serviceAccounts,
    resourceStore: resources,
  });
  context.after(() => app.close());
  return app;
}

test("manages notification resources with Grafana v1beta1 contracts", async (context) => {
  const app = await createNotificationsApp(context);
  const authorization = basic();
  const groupRoot = "/apis/notifications.alerting.grafana.app/v1beta1";
  const namespacePath = `${groupRoot}/namespaces/default`;
  const timeIntervalsPath = `${namespacePath}/timeintervals`;
  const templateGroupsPath = `${namespacePath}/templategroups`;
  const routingTreesPath = `${namespacePath}/routingtrees`;
  const inhibitionRulesPath = `${namespacePath}/inhibitionrules`;
  const configsPath = `${namespacePath}/configs`;

  const discovery = await app.inject({ method: "GET", url: `${groupRoot}/`, headers: { authorization } });
  assert.equal(discovery.statusCode, 200);
  assert.deepEqual(discovery.json().resources.map((resource: { name: string }) => resource.name), [
    "configs",
    "configs/status",
    "inhibitionrules",
    "routingtrees",
    "templategroups",
    "timeintervals",
    "receivers",
    "integrationtypeschemas",
  ]);

  const intervalBody = {
    apiVersion: "notifications.alerting.grafana.app/v1beta1",
    kind: "TimeInterval",
    metadata: { name: "after-hours" },
    spec: {
      name: "After hours",
      time_intervals: [{ location: "Europe/Berlin", weekdays: ["monday:friday"], times: [{ start_time: "18:00", end_time: "23:59" }] }],
    },
  };
  const interval = await app.inject({ method: "POST", url: timeIntervalsPath, headers: { authorization }, payload: intervalBody });
  assert.equal(interval.statusCode, 201);
  assert.equal(interval.json().spec.name, "After hours");
  const invalidInterval = await app.inject({
    method: "POST",
    url: timeIntervalsPath,
    headers: { authorization },
    payload: { ...intervalBody, metadata: { name: "invalid" }, spec: { ...intervalBody.spec, unknown: true } },
  });
  assert.equal(invalidInterval.statusCode, 422);
  assert.match(invalidInterval.json().message, /spec.unknown/);
  const missingIntervalName = await app.inject({
    method: "POST",
    url: timeIntervalsPath,
    headers: { authorization },
    payload: { ...intervalBody, metadata: { name: "unnamed" }, spec: { name: "", time_intervals: [] } },
  });
  assert.equal(missingIntervalName.statusCode, 422);

  const secondInterval = await app.inject({
    method: "POST",
    url: timeIntervalsPath,
    headers: { authorization },
    payload: { ...intervalBody, metadata: { name: "weekends" }, spec: { name: "Weekends", time_intervals: [] } },
  });
  assert.equal(secondInterval.statusCode, 201);
  const selectedIntervals = await app.inject({
    method: "GET",
    url: `${timeIntervalsPath}?fieldSelector=spec.name%3DAfter%20hours`,
    headers: { authorization },
  });
  assert.equal(selectedIntervals.statusCode, 200);
  assert.deepEqual(selectedIntervals.json().items.map((resource: { metadata: { name: string } }) => resource.metadata.name), ["after-hours"]);
  const intervalSearch = await app.inject({
    method: "POST",
    url: `${timeIntervalsPath}/search`,
    headers: { authorization },
    payload: {
      where: { filter: { field: "intervalName", operator: "In", values: ["After hours"] } },
      fields: ["name", "intervalName"],
      facets: ["intervalName"],
    },
  });
  assert.equal(intervalSearch.statusCode, 200);
  assert.equal(intervalSearch.json().metadata.totalHits, 1);
  assert.deepEqual(intervalSearch.json().items[0].fields, { name: "after-hours", intervalName: "After hours" });

  const templateBody = {
    apiVersion: "notifications.alerting.grafana.app/v1beta1",
    kind: "TemplateGroup",
    metadata: { name: "incident-messages" },
    spec: { title: "Incident messages", content: `{{ define "subject" }}{{ .Status }}{{ end }}`, kind: "grafana" },
  };
  const template = await app.inject({ method: "POST", url: templateGroupsPath, headers: { authorization }, payload: templateBody });
  assert.equal(template.statusCode, 201);
  const templateSearch = await app.inject({
    method: "POST",
    url: `${templateGroupsPath}/search`,
    headers: { authorization },
    payload: { where: { text: { value: "incident" } } },
  });
  assert.equal(templateSearch.statusCode, 200);
  assert.equal(templateSearch.json().metadata.totalHits, 1);
  assert.deepEqual(templateSearch.json().items[0].fields, { title: "Incident messages" });
  const patchedTemplate = await app.inject({
    method: "PATCH",
    url: `${templateGroupsPath}/incident-messages`,
    headers: { authorization },
    payload: { spec: { title: "Incident notifications" } },
  });
  assert.equal(patchedTemplate.statusCode, 200);
  assert.equal(patchedTemplate.json().spec.title, "Incident notifications");

  const routingTree = await app.inject({
    method: "POST",
    url: routingTreesPath,
    headers: { authorization },
    payload: {
      apiVersion: "notifications.alerting.grafana.app/v1beta1",
      kind: "RoutingTree",
      metadata: { name: "primary-policy" },
      spec: {
        defaults: { receiver: "primary", group_by: ["alertname"], group_wait: "30s" },
        routes: [{ continue: false, matchers: [{ type: "=", label: "severity", value: "critical" }], receiver: "primary" }],
      },
    },
  });
  assert.equal(routingTree.statusCode, 201);
  const invalidRoutingTree = await app.inject({
    method: "POST",
    url: routingTreesPath,
    headers: { authorization },
    payload: {
      apiVersion: "notifications.alerting.grafana.app/v1beta1",
      kind: "RoutingTree",
      metadata: { name: "invalid-policy" },
      spec: { defaults: {}, routes: [{ continue: "false" }] },
    },
  });
  assert.equal(invalidRoutingTree.statusCode, 422);
  const invalidRouteDuration = await app.inject({
    method: "POST",
    url: routingTreesPath,
    headers: { authorization },
    payload: {
      apiVersion: "notifications.alerting.grafana.app/v1beta1",
      kind: "RoutingTree",
      metadata: { name: "invalid-duration" },
      spec: { defaults: { receiver: "primary", group_wait: "soon" }, routes: [] },
    },
  });
  assert.equal(invalidRouteDuration.statusCode, 422);

  const inhibitionRule = await app.inject({
    method: "POST",
    url: inhibitionRulesPath,
    headers: { authorization },
    payload: {
      apiVersion: "notifications.alerting.grafana.app/v1beta1",
      kind: "InhibitionRule",
      metadata: { name: "suppress-warning" },
      spec: {
        equal: ["cluster", "service"],
        source_matchers: [{ type: "=", label: "severity", value: "critical" }],
        target_matchers: [{ type: "=", label: "severity", value: "warning" }],
      },
    },
  });
  assert.equal(inhibitionRule.statusCode, 201);
  const missingSourceMatchers = await app.inject({
    method: "POST",
    url: inhibitionRulesPath,
    headers: { authorization },
    payload: {
      apiVersion: "notifications.alerting.grafana.app/v1beta1",
      kind: "InhibitionRule",
      metadata: { name: "invalid-inhibition" },
      spec: { target_matchers: [{ type: "=", label: "severity", value: "warning" }] },
    },
  });
  assert.equal(missingSourceMatchers.statusCode, 422);

  const config = await app.inject({
    method: "POST",
    url: configsPath,
    headers: { authorization },
    payload: {
      apiVersion: "notifications.alerting.grafana.app/v1beta1",
      kind: "Config",
      metadata: { name: "default" },
      spec: { externalAlertmanagerSync: { datasourceUid: "mimir" } },
    },
  });
  assert.equal(config.statusCode, 201);
  assert.deepEqual(config.json().status, {});
  const statusPath = `${configsPath}/default/status`;
  const status = await app.inject({
    method: "PUT",
    url: statusPath,
    headers: { authorization },
    payload: {
      metadata: { resourceVersion: config.json().metadata.resourceVersion },
      status: {
        observedGeneration: 1,
        conditions: [{ type: "ExternalAlertmanagerSynced", status: "True", lastTransitionTime: "2026-12-20T12:00:00Z", reason: "Synced" }],
        externalAlertmanagerSync: { datasourceUid: "mimir", identifier: "imported-policy", origin: "api" },
      },
    },
  });
  assert.equal(status.statusCode, 200);
  assert.equal(status.json().status.conditions[0].type, "ExternalAlertmanagerSynced");
  assert.equal((await app.inject({ method: "GET", url: statusPath, headers: { authorization } })).json().status.observedGeneration, 1);
  const invalidStatus = await app.inject({
    method: "PUT",
    url: statusPath,
    headers: { authorization },
    payload: { metadata: { resourceVersion: status.json().metadata.resourceVersion }, status: { conditions: [{ status: "Ready" }] } },
  });
  assert.equal(invalidStatus.statusCode, 422);
  const invalidTransitionTime = await app.inject({
    method: "PUT",
    url: statusPath,
    headers: { authorization },
    payload: {
      metadata: { resourceVersion: status.json().metadata.resourceVersion },
      status: {
        conditions: [{ type: "ExternalAlertmanagerSynced", status: "True", lastTransitionTime: "2026-02-30T12:00:00Z", reason: "Synced" }],
      },
    },
  });
  assert.equal(invalidTransitionTime.statusCode, 422);
  const staleStatus = await app.inject({
    method: "PUT",
    url: statusPath,
    headers: { authorization },
    payload: { metadata: { resourceVersion: config.json().metadata.resourceVersion }, status: {} },
  });
  assert.equal(staleStatus.statusCode, 409);

  const firstDelete = await app.inject({ method: "DELETE", url: `${timeIntervalsPath}?limit=1`, headers: { authorization } });
  assert.equal(firstDelete.statusCode, 200);
  assert.equal(firstDelete.json().details.deleted, 1);
  assert.equal(typeof firstDelete.json().details.continue, "string");
  const secondDelete = await app.inject({
    method: "DELETE",
    url: `${timeIntervalsPath}?limit=1&continue=${encodeURIComponent(firstDelete.json().details.continue)}`,
    headers: { authorization },
  });
  assert.equal(secondDelete.statusCode, 200);
  assert.equal(secondDelete.json().details.deleted, 1);
  assert.equal(secondDelete.json().details.continue, undefined);
});

test("serves v0alpha1 notification resources over the shared store", async (context) => {
  const app = await createNotificationsApp(context);
  const authorization = basic();
  const alphaRoot = "/apis/notifications.alerting.grafana.app/v0alpha1";
  const alphaCollection = `${alphaRoot}/namespaces/default/timeintervals`;
  const discovery = await app.inject({ method: "GET", url: `${alphaRoot}/` });
  assert.equal(discovery.statusCode, 200, discovery.body);
  assert.ok(discovery.json().resources.some((resource: { name: string }) => resource.name === "receivers"));
  assert.ok(discovery.json().resources.some((resource: { name: string }) => resource.name === "integrationtypeschemas"));

  const created = await app.inject({
    method: "POST",
    url: alphaCollection,
    headers: { authorization },
    payload: {
      apiVersion: "notifications.alerting.grafana.app/v0alpha1",
      kind: "TimeInterval",
      metadata: { name: "legacy-window" },
      spec: { name: "Legacy window", time_intervals: [] },
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.json().apiVersion, "notifications.alerting.grafana.app/v0alpha1");

  const readThroughPreferred = await app.inject({
    method: "GET",
    url: "/apis/notifications.alerting.grafana.app/v1beta1/namespaces/default/timeintervals/legacy-window",
    headers: { authorization },
  });
  assert.equal(readThroughPreferred.statusCode, 200, readThroughPreferred.body);
  assert.equal(readThroughPreferred.json().apiVersion, "notifications.alerting.grafana.app/v1beta1");

  const schemas = await app.inject({
    method: "GET",
    url: alphaRoot + "/namespaces/default/integrationtypeschemas",
    headers: { authorization },
  });
  assert.equal(schemas.statusCode, 200, schemas.body);
  assert.equal(schemas.json().apiVersion, "notifications.alerting.grafana.app/v0alpha1");
});

test("validates v0alpha1 notification resources like the preferred version", async (context) => {
  const app = await createNotificationsApp(context);
  const authorization = basic();
  const group = "notifications.alerting.grafana.app";
  const invalidSpecs = [
    ["timeintervals", "TimeInterval", { time_intervals: "always" }],
    ["routingtrees", "RoutingTree", { defaults: { receiver: "email" }, routes: "nope" }],
    ["templategroups", "TemplateGroup", { title: "Template", content: 5, kind: "grafana" }],
    ["inhibitionrules", "InhibitionRule", { source_matchers: "nope" }],
  ] as const;
  for (const version of ["v0alpha1", "v1beta1"]) {
    for (const [resource, kind, spec] of invalidSpecs) {
      const response = await app.inject({
        method: "POST",
        url: `/apis/${group}/${version}/namespaces/default/${resource}`,
        headers: { authorization },
        payload: { apiVersion: `${group}/${version}`, kind, metadata: { name: "invalid" }, spec },
      });
      assert.equal(response.statusCode, 422, `${version} ${resource}: ${response.body}`);
    }
  }

  const configs = (version: string) => `/apis/${group}/${version}/namespaces/default/configs`;
  const created = await app.inject({
    method: "POST",
    url: configs("v1beta1"),
    headers: { authorization },
    payload: { apiVersion: `${group}/v1beta1`, kind: "Config", metadata: { name: "default" }, spec: {} },
  });
  assert.equal(created.statusCode, 201, created.body);
  const updateStatus = async (status: Record<string, unknown>) => {
    const current = await app.inject({ method: "GET", url: `${configs("v0alpha1")}/default`, headers: { authorization } });
    return await app.inject({
      method: "PUT",
      url: `${configs("v0alpha1")}/default/status`,
      headers: { authorization },
      payload: { ...current.json(), status },
    });
  };
  const updated = await updateStatus({ observedGeneration: 1 });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.equal((await updateStatus({ observedGeneration: -1 })).statusCode, 422);
});
