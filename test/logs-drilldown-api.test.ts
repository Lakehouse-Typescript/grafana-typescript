import assert from "node:assert/strict";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { ServiceAccountStore } from "../src/identity/service-account-store.js";
import { UserStore } from "../src/identity/user-store.js";
import { ResourceStore } from "../src/resources/resource-store.js";

const group = "logsdrilldown.grafana.app";
const alphaRoot = `/apis/${group}/v1alpha1`;
const betaRoot = `/apis/${group}/v1beta1`;
const alphaSettings = `${alphaRoot}/namespaces/default/logsdrilldowns`;
const alphaDefaults = `${alphaRoot}/namespaces/default/logsdrilldowndefaults`;
const betaColumns = `${betaRoot}/namespaces/default/logsdrilldowndefaultcolumns`;
const betaLabels = `${betaRoot}/namespaces/default/logsdrilldowndefaultlabels`;

function createConfig(): GrafanaConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "logs-drilldown-test" },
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

async function createApp(context: { after(callback: () => void | Promise<void>): void }) {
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

function body(apiVersion: string, kind: string, name: string, spec: Record<string, unknown>) {
  return { apiVersion, kind, metadata: { name }, spec };
}

test("serves Logs Drilldown resources and status across both API versions", async (context) => {
  const app = await createApp(context);
  const headers = { authorization: `Basic ${Buffer.from("admin:admin").toString("base64")}` };
  const alphaDiscovery = await app.inject({ method: "GET", url: `${alphaRoot}/` });
  const betaDiscovery = await app.inject({ method: "GET", url: betaRoot });
  assert.equal(alphaDiscovery.statusCode, 200, alphaDiscovery.body);
  assert.equal(betaDiscovery.statusCode, 200, betaDiscovery.body);
  assert.deepEqual(
    alphaDiscovery.json().resources.map((item: { name: string }) => item.name),
    ["logsdrilldowns", "logsdrilldowns/status", "logsdrilldowndefaults", "logsdrilldowndefaults/status"],
  );
  assert.deepEqual(
    betaDiscovery.json().resources.map((item: { name: string }) => item.name),
    ["logsdrilldowndefaultcolumns", "logsdrilldowndefaultcolumns/status", "logsdrilldowndefaultlabels", "logsdrilldowndefaultlabels/status"],
  );

  const settings = await app.inject({
    method: "POST",
    url: alphaSettings,
    headers,
    payload: body("logsdrilldown.grafana.app/v1alpha1", "LogsDrilldown", "logs-main", {
      prettifyJSON: true,
      wrapLogMessage: false,
      interceptDismissed: true,
    }),
  });
  assert.equal(settings.statusCode, 201, settings.body);
  assert.deepEqual(settings.json().spec, {
    defaultFields: [],
    prettifyJSON: true,
    wrapLogMessage: false,
    interceptDismissed: true,
  });
  assert.deepEqual(settings.json().status, {});

  const defaultSettings = await app.inject({
    method: "POST",
    url: alphaDefaults,
    headers,
    payload: body("logsdrilldown.grafana.app/v1alpha1", "LogsDrilldownDefaults", "defaults-main", {
      defaultFields: ["service", "level"],
      prettifyJSON: false,
      wrapLogMessage: true,
      interceptDismissed: false,
    }),
  });
  assert.equal(defaultSettings.statusCode, 201, defaultSettings.body);
  assert.deepEqual(defaultSettings.json().spec.defaultFields, ["service", "level"]);

  const columns = await app.inject({
    method: "POST",
    url: betaColumns,
    headers,
    payload: body("logsdrilldown.grafana.app/v1beta1", "LogsDrilldownDefaultColumns", "columns-main", {
      records: [{ columns: ["service", "level"], labels: [{ key: "environment", value: "production" }] }],
    }),
  });
  assert.equal(columns.statusCode, 201, columns.body);
  assert.deepEqual(columns.json().spec.records[0], {
    columns: ["service", "level"],
    labels: [{ key: "environment", value: "production" }],
  });

  const labels = await app.inject({
    method: "POST",
    url: betaLabels,
    headers,
    payload: body("logsdrilldown.grafana.app/v1beta1", "LogsDrilldownDefaultLabels", "labels-main", {
      records: [{ label: "service", values: ["api", "worker"] }],
    }),
  });
  assert.equal(labels.statusCode, 201, labels.body);

  const statusUpdated = await app.inject({
    method: "PUT",
    url: `${alphaSettings}/logs-main/status`,
    headers,
    payload: {
      metadata: { resourceVersion: settings.json().metadata.resourceVersion },
      status: {
        operatorStates: {
          dashboard: { lastEvaluation: "8", state: "success", details: { messages: { count: 2 } } },
        },
        additionalFields: { health: { result: "ready" } },
      },
    },
  });
  assert.equal(statusUpdated.statusCode, 200, statusUpdated.body);
  assert.equal(statusUpdated.json().status.operatorStates.dashboard.state, "success");
  assert.equal(statusUpdated.json().status.additionalFields.health.result, "ready");
  const statusRead = await app.inject({ method: "GET", url: `${alphaSettings}/logs-main/status`, headers });
  assert.equal(statusRead.statusCode, 200, statusRead.body);
  assert.equal(statusRead.json().status.operatorStates.dashboard.state, "success");
  const staleStatus = await app.inject({
    method: "PUT",
    url: `${alphaSettings}/logs-main/status`,
    headers,
    payload: {
      metadata: { resourceVersion: settings.json().metadata.resourceVersion },
      status: { operatorStates: { dashboard: { lastEvaluation: "10", state: "success" } } },
    },
  });
  assert.equal(staleStatus.statusCode, 409);

  const invalidStatus = await app.inject({
    method: "PATCH",
    url: `${alphaSettings}/logs-main/status`,
    headers,
    payload: { status: { operatorStates: { dashboard: { lastEvaluation: "9", state: "unknown" } } } },
  });
  assert.equal(invalidStatus.statusCode, 422);
  const unexpectedResource = await app.inject({
    method: "POST",
    url: betaLabels,
    headers,
    payload: body("logsdrilldown.grafana.app/v1beta1", "LogsDrilldownDefaultLabels", "labels-invalid", {
      records: [{ label: "service", values: [1] }],
    }),
  });
  assert.equal(unexpectedResource.statusCode, 422);

  const noSearch = await app.inject({ method: "POST", url: `${betaLabels}/search`, headers, payload: {} });
  assert.equal(noSearch.statusCode, 404);
  const deleted = await app.inject({
    method: "DELETE",
    url: `${betaLabels}?fieldSelector=${encodeURIComponent("metadata.name=labels-main")}`,
    headers,
  });
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.equal(deleted.json().details.deleted, 1);
});
