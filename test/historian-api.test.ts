import assert from "node:assert/strict";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { ServiceAccountStore } from "../src/identity/service-account-store.js";
import { UserStore } from "../src/identity/user-store.js";
import { ResourceStore } from "../src/resources/resource-store.js";
import type {
  HistorianQueryContext,
  HistorianQueryProvider,
  NotificationAlertsRequest,
  NotificationQueryRequest,
} from "../src/resources/historian.js";

const group = "historian.alerting.grafana.app";
const version = `${group}/v0alpha1`;
const root = `/apis/${version}`;
const dummys = `${root}/namespaces/default/dummys`;

function createConfig(): GrafanaConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "historian-test" },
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

function createProvider(calls: {
  history?: { context: HistorianQueryContext; query: URLSearchParams };
  notifications?: { context: HistorianQueryContext; query: NotificationQueryRequest };
  alerts?: { context: HistorianQueryContext; query: NotificationAlertsRequest };
} = {}): HistorianQueryProvider {
  return {
    async queryAlertStateHistory(context, query) {
      calls.history = { context, query };
      return { name: "Alert state history", fields: [] };
    },
    async queryNotifications(context, query) {
      calls.notifications = { context, query };
      return { entries: [], counts: [] };
    },
    async queryNotificationAlerts(context, query) {
      calls.alerts = { context, query };
      return { alerts: [] };
    },
  };
}

async function createApp(
  context: { after(callback: () => void | Promise<void>): void },
  provider?: HistorianQueryProvider,
) {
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
    ...(provider ? { historianQueryProvider: provider } : {}),
  });
  context.after(() => app.close());
  return app;
}

test("advertises Historian only with a query provider and serves its resource discovery", async (context) => {
  const withoutProvider = await createApp(context);
  const disabledGroups = (await withoutProvider.inject({ method: "GET", url: "/apis" })).json().groups as Array<{ name: string }>;
  assert.equal(disabledGroups.some((item) => item.name === group), false);
  const disabledRoute = await withoutProvider.inject({ method: "GET", url: `${root}/alertstate/history` });
  assert.equal(disabledRoute.statusCode, 404);

  const app = await createApp(context, createProvider());
  const enabledGroups = (await app.inject({ method: "GET", url: "/apis" })).json().groups as Array<{ name: string }>;
  assert.equal(enabledGroups.some((item) => item.name === group), true);
  const discovery = await app.inject({ method: "GET", url: `${root}/` });
  assert.equal(discovery.statusCode, 200, discovery.body);
  assert.deepEqual(discovery.json().resources, [
    {
      name: "dummys",
      singularName: "dummy",
      namespaced: true,
      kind: "Dummy",
      verbs: ["create", "delete", "deletecollection", "get", "list", "patch", "update"],
      shortNames: [],
    },
    {
      name: "dummys/status",
      singularName: "",
      namespaced: true,
      kind: "Dummy",
      verbs: ["get", "patch", "update"],
      shortNames: [],
    },
  ]);
});

test("delegates alert-state and notification queries with the authenticated identity", async (context) => {
  const calls: Parameters<typeof createProvider>[0] = {};
  const app = await createApp(context, createProvider(calls));
  const headers = { authorization: basic() };

  const history = await app.inject({
    method: "GET",
    url: `${root}/alertstate/history?from=10&to=20&limit=5&ruleUID=rule-a&labels_env=prod`,
    headers,
  });
  assert.equal(history.statusCode, 200, history.body);
  assert.equal(history.json().name, "Alert state history");
  assert.equal(calls.history?.context.identity.user.organizationId, 1);
  assert.equal(calls.history?.query.get("ruleUID"), "rule-a");
  assert.equal(calls.history?.query.get("labels_env"), "prod");

  const query = {
    from: "2026-12-20T09:00:00Z",
    to: "2026-12-20T10:00:00Z",
    type: "range_counts",
    outcome: "success",
    groupBy: {
      receiver: true,
      integration: false,
      integrationIndex: false,
      status: false,
      outcome: true,
      error: false,
      ruleUID: false,
    },
    groupLabels: [{ type: "=", label: "team", value: "platform" }],
  };
  const notifications = await app.inject({
    method: "POST",
    url: `${root}/notification/query`,
    headers,
    payload: query,
  });
  assert.equal(notifications.statusCode, 200, notifications.body);
  assert.deepEqual(notifications.json(), { entries: [], counts: [] });
  assert.equal(calls.notifications?.context.identity.user.organizationId, 1);
  assert.deepEqual(calls.notifications?.query.groupBy, query.groupBy);
  assert.equal(calls.notifications?.query.groupLabels?.[0]?.label, "team");

  const alertLookup = await app.inject({
    method: "POST",
    url: `${root}/notifications/queryalerts`,
    headers,
    payload: { from: "2026-12-20T09:00:00Z", limit: 10, uuid: "notification-1" },
  });
  assert.equal(alertLookup.statusCode, 200, alertLookup.body);
  assert.deepEqual(alertLookup.json(), { alerts: [] });
  assert.equal(calls.alerts?.query.uuid, "notification-1");

  const unauthorized = await app.inject({ method: "POST", url: `${root}/notification/query`, payload: {} });
  assert.equal(unauthorized.statusCode, 401);
});

test("validates notification request schemas and keeps Dummy CRUD and status available", async (context) => {
  const app = await createApp(context, createProvider());
  const headers = { authorization: basic() };
  const invalidQuery = await app.inject({
    method: "POST",
    url: `${root}/notification/query`,
    headers,
    payload: { type: "unknown" },
  });
  assert.equal(invalidQuery.statusCode, 422);
  assert.equal(invalidQuery.json().details.field, "body.type");

  const invalidMatcher = await app.inject({
    method: "POST",
    url: `${root}/notification/query`,
    headers,
    payload: { labels: [{ type: "contains", label: "team", value: "platform" }] },
  });
  assert.equal(invalidMatcher.statusCode, 422);
  assert.equal(invalidMatcher.json().details.field, "body.labels[0].type");

  const invalidAlertsDate = await app.inject({
    method: "POST",
    url: `${root}/notifications/queryalerts`,
    headers,
    payload: { from: "yesterday" },
  });
  assert.equal(invalidAlertsDate.statusCode, 422);
  assert.equal(invalidAlertsDate.json().details.field, "body.from");

  const created = await app.inject({
    method: "POST",
    url: dummys,
    headers,
    payload: {
      apiVersion: version,
      kind: "Dummy",
      metadata: { name: "dummy-one" },
      spec: { dummyField: 7 },
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.json().spec.dummyField, 7);

  const searched = await app.inject({
    method: "POST",
    url: `${dummys}/search`,
    headers,
    payload: { where: { text: { value: "dummy-one" } }, fields: ["name"] },
  });
  assert.equal(searched.statusCode, 200, searched.body);
  assert.equal(searched.json().items[0].resource.name, "dummy-one");

  const status = await app.inject({
    method: "PUT",
    url: `${dummys}/dummy-one/status`,
    headers,
    payload: {
      metadata: { resourceVersion: created.json().metadata.resourceVersion },
      status: {
        operatorStates: {
          sample: { lastEvaluation: "2026-12-20T10:00:00Z", state: "success", details: { count: 1 } },
        },
      },
    },
  });
  assert.equal(status.statusCode, 200, status.body);
  assert.equal(status.json().status.operatorStates.sample.state, "success");

  const invalidDummy = await app.inject({
    method: "POST",
    url: dummys,
    headers,
    payload: {
      apiVersion: version,
      kind: "Dummy",
      metadata: { name: "dummy-two" },
      spec: { dummyField: 1, unsupported: true },
    },
  });
  assert.equal(invalidDummy.statusCode, 422);
  assert.equal(invalidDummy.json().details.field, "spec.unsupported");
});
