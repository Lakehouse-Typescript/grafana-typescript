import assert from "node:assert/strict";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { UserStore } from "../src/identity/user-store.js";
import { DataSourceStore } from "../src/datasources/store.js";
import { ResourceStore, type ResourceDefinition } from "../src/resources/resource-store.js";

const widgetDefinition: ResourceDefinition = {
  group: "test.grafana.app",
  version: "v1",
  resource: "widgets",
  kind: "Widget",
};

function basic(): string {
  return "Basic " + Buffer.from("admin:admin").toString("base64");
}

async function createQuotaApp(
  context: { after(callback: () => void | Promise<void>): void },
  quotaOverrides?: string,
) {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const resources = new ResourceStore(database);
  const config = loadConfig({
    GRAFANA_TYPESCRIPT_DATABASE_PATH: ":memory:",
    ...(quotaOverrides ? { GRAFANA_TYPESCRIPT_QUOTA_OVERRIDES: quotaOverrides } : {}),
  });
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({ config, database, userStore: users, resourceStore: resources });
  context.after(() => app.close());
  return { app, resources };
}

async function createLegacyQuotaApp(
  context: { after(callback: () => void | Promise<void>): void },
  enabled: boolean,
) {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const resources = new ResourceStore(database);
  const dataSources = new DataSourceStore(database);
  const config = loadConfig({
    GRAFANA_TYPESCRIPT_DATABASE_PATH: ":memory:",
    GRAFANA_TYPESCRIPT_QUOTAS_ENABLED: enabled ? "true" : "false",
  });
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({ config, database, userStore: users, resourceStore: resources, dataSourceStore: dataSources });
  context.after(() => app.close());
  return { app, database, users, resources, dataSources };
}

function createWidget(resources: ResourceStore, namespace: string, name: string): void {
  resources.create(widgetDefinition, namespace, {
    apiVersion: "test.grafana.app/v1",
    kind: "Widget",
    metadata: { name },
    spec: { title: name },
  });
}

test("reports resource usage and Grafana's default resource limit", async (context) => {
  const { app, resources } = await createQuotaApp(context);
  createWidget(resources, "default", "first");
  createWidget(resources, "default", "second");

  const response = await app.inject({
    method: "GET",
    url: "/apis/quotas.grafana.app/v0alpha1/namespaces/default/usage?group=test.grafana.app&resource=widgets",
    headers: { authorization: basic() },
  });

  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json(), {
    apiVersion: "quotas.grafana.com/v0alpha1",
    kind: "Quotas",
    namespace: "default",
    group: "test.grafana.app",
    resource: "widgets",
    usage: 2,
    limit: 1_000,
  });
});

test("applies namespace and resource quota overrides", async (context) => {
  const overrides = JSON.stringify({
    overrides: {
      default: { quotas: { "test.grafana.app/widgets": { limit: 1 } } },
    },
  });
  const { app, resources } = await createQuotaApp(context, overrides);
  createWidget(resources, "default", "first");
  createWidget(resources, "default", "second");

  const response = await app.inject({
    method: "GET",
    url: "/apis/quotas.grafana.app/v0alpha1/namespaces/default/usage?group=test.grafana.app&resource=widgets",
    headers: { authorization: basic() },
  });

  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().usage, 2);
  assert.equal(response.json().limit, 1);
});

test("requires authentication and quota query parameters", async (context) => {
  const { app } = await createQuotaApp(context);
  const base = "/apis/quotas.grafana.app/v0alpha1/namespaces/default/usage";

  const anonymous = await app.inject({ method: "GET", url: base + "?group=test.grafana.app&resource=widgets" });
  assert.equal(anonymous.statusCode, 401);

  const missingGroup = await app.inject({
    method: "GET",
    url: base + "?resource=widgets",
    headers: { authorization: basic() },
  });
  assert.equal(missingGroup.statusCode, 400);
  assert.equal(missingGroup.json().details.parameter, "group");

  const missingResource = await app.inject({
    method: "GET",
    url: base + "?group=test.grafana.app",
    headers: { authorization: basic() },
  });
  assert.equal(missingResource.statusCode, 400);
  assert.equal(missingResource.json().details.parameter, "resource");
});

test("serves Grafana user and organization quota scopes with persistent overrides", async (context) => {
  const { app, database } = await createLegacyQuotaApp(context, true);
  const authorization = basic();

  const currentOrganization = await app.inject({
    method: "GET",
    url: "/api/org/quotas",
    headers: { authorization },
  });
  assert.equal(currentOrganization.statusCode, 200, currentOrganization.body);
  const organizationQuotas = currentOrganization.json() as Array<{ org_id: number; target: string; limit: number; used: number }>;
  assert.deepEqual(organizationQuotas.map(({ target }) => target), ["user", "dashboard", "data_source", "api_key", "alert_rule"]);
  assert.deepEqual(organizationQuotas[0], { org_id: 1, target: "user", limit: 10, used: 1 });
  assert.deepEqual(organizationQuotas[1], { org_id: 1, target: "dashboard", limit: 100, used: 0 });
  assert.deepEqual(organizationQuotas[2], { org_id: 1, target: "data_source", limit: 10, used: 0 });
  assert.deepEqual(organizationQuotas[3], { org_id: 1, target: "api_key", limit: 10, used: 0 });
  assert.deepEqual(organizationQuotas[4], { org_id: 1, target: "alert_rule", limit: 100, used: 0 });

  const userQuotas = await app.inject({ method: "GET", url: "/api/user/quotas", headers: { authorization } });
  assert.equal(userQuotas.statusCode, 200, userQuotas.body);
  assert.deepEqual(userQuotas.json(), [{ user_id: 1, target: "org", limit: 10, used: 1 }]);

  const adminUserQuotas = await app.inject({
    method: "GET",
    url: "/api/admin/users/1/quotas",
    headers: { authorization },
  });
  assert.equal(adminUserQuotas.statusCode, 200, adminUserQuotas.body);
  assert.deepEqual(adminUserQuotas.json(), userQuotas.json());

  const otherOrganizationQuotas = await app.inject({
    method: "GET",
    url: "/api/orgs/1/quotas",
    headers: { authorization },
  });
  assert.equal(otherOrganizationQuotas.statusCode, 200, otherOrganizationQuotas.body);
  assert.deepEqual(otherOrganizationQuotas.json(), organizationQuotas);

  const updateOrganization = await app.inject({
    method: "PUT",
    url: "/api/orgs/1/quotas/user",
    headers: { authorization },
    payload: { limit: 1 },
  });
  assert.deepEqual(updateOrganization.json(), { message: "Organization quota updated" });

  const updateUser = await app.inject({
    method: "PUT",
    url: "/api/admin/users/1/quotas/org",
    headers: { authorization },
    payload: { limit: 1 },
  });
  assert.deepEqual(updateUser.json(), { message: "Organization quota updated" });

  assert.deepEqual(
    database.all<{ scope: string; scope_id: number; target: string; quota_limit: number }>(
      "SELECT scope, scope_id, target, quota_limit FROM grafana_legacy_quota ORDER BY scope, target",
    ),
    [
      { scope: "org", scope_id: 1, target: "user", quota_limit: 1 },
      { scope: "user", scope_id: 1, target: "org", quota_limit: 1 },
    ],
  );
});

test("keeps legacy quotas disabled by default and enforces enabled limits on create routes", async (context) => {
  const disabled = await createLegacyQuotaApp(context, false);
  const authorization = basic();
  const disabledUserQuotas = await disabled.app.inject({
    method: "GET",
    url: "/api/user/quotas",
    headers: { authorization },
  });
  assert.equal(disabledUserQuotas.statusCode, 403);
  assert.deepEqual(disabledUserQuotas.json(), { message: "Quotas not enabled" });

  const enabled = await createLegacyQuotaApp(context, true);
  const orgQuotaUpdate = await enabled.app.inject({
    method: "PUT",
    url: "/api/orgs/1/quotas/user",
    headers: { authorization },
    payload: { limit: 1 },
  });
  assert.equal(orgQuotaUpdate.statusCode, 200);
  const createUser = await enabled.app.inject({
    method: "POST",
    url: "/api/admin/users",
    headers: { authorization },
    payload: { login: "new-user", email: "new-user@localhost", password: "password" },
  });
  assert.equal(createUser.statusCode, 403);
  assert.deepEqual(createUser.json(), {
    message: "Quota reached for user",
    details: { target: "user", limit: 1, used: 1 },
  });

  const userQuotaUpdate = await enabled.app.inject({
    method: "PUT",
    url: "/api/admin/users/1/quotas/org",
    headers: { authorization },
    payload: { limit: 1 },
  });
  assert.equal(userQuotaUpdate.statusCode, 200);
  const createOrganization = await enabled.app.inject({
    method: "POST",
    url: "/api/orgs",
    headers: { authorization },
    payload: { name: "Second Org" },
  });
  assert.equal(createOrganization.statusCode, 403);
  assert.equal(createOrganization.json().message, "Quota reached for org");
});

test("reports every organization quota target when optional stores are unavailable", async (context) => {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const config = loadConfig({
    GRAFANA_TYPESCRIPT_DATABASE_PATH: ":memory:",
    GRAFANA_TYPESCRIPT_QUOTAS_ENABLED: "true",
  });
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({ config, database, userStore: users });
  context.after(() => app.close());

  const response = await app.inject({
    method: "GET",
    url: "/api/org/quotas",
    headers: { authorization: basic() },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json(), [
    { org_id: 1, target: "user", limit: 10, used: 1 },
    { org_id: 1, target: "dashboard", limit: 100, used: 0 },
    { org_id: 1, target: "data_source", limit: 10, used: 0 },
    { org_id: 1, target: "api_key", limit: 10, used: 0 },
    { org_id: 1, target: "alert_rule", limit: 100, used: 0 },
  ]);
});

test("enforces the target organization quota for dashboard POST and PUT upserts", async (context) => {
  const { app, users } = await createLegacyQuotaApp(context, true);
  const organization = users.createOrganization("Quota target", 1);
  const authorization = { authorization: basic() };
  const update = await app.inject({
    method: "PUT",
    url: `/api/orgs/${organization.id}/quotas/dashboard`,
    headers: authorization,
    payload: { limit: 0 },
  });
  assert.equal(update.statusCode, 200, update.body);

  const dashboard = {
    apiVersion: "dashboard.grafana.app/v2",
    kind: "Dashboard",
    metadata: { name: "quota-target-dashboard", annotations: {}, labels: {} },
    spec: {
      title: "Quota target dashboard",
      annotations: [],
      cursorSync: "Off",
      elements: {},
      layout: { kind: "GridLayout", spec: { items: [] } },
      links: [],
      preload: false,
      tags: [],
      timeSettings: { from: "now-6h", to: "now" },
      variables: [],
    },
  };
  const url = `/apis/dashboard.grafana.app/v2/namespaces/org-${organization.id}/dashboards`;
  const create = await app.inject({ method: "POST", url, headers: authorization, payload: dashboard });
  assert.equal(create.statusCode, 403);
  assert.equal(create.json().message, "Quota reached for dashboard");

  const upsert = await app.inject({
    method: "PUT",
    url: `${url}/${dashboard.metadata.name}`,
    headers: authorization,
    payload: dashboard,
  });
  assert.equal(upsert.statusCode, 403);
  assert.equal(upsert.json().message, "Quota reached for dashboard");

  const alertQuotaUpdate = await app.inject({
    method: "PUT",
    url: `/api/orgs/${organization.id}/quotas/alert_rule`,
    headers: authorization,
    payload: { limit: 0 },
  });
  assert.equal(alertQuotaUpdate.statusCode, 200, alertQuotaUpdate.body);
  const alertFolder = await app.inject({
    method: "POST",
    url: `/apis/folder.grafana.app/v1/namespaces/org-${organization.id}/folders`,
    headers: authorization,
    payload: {
      apiVersion: "folder.grafana.app/v1",
      kind: "Folder",
      metadata: { name: "quota-target-alerts" },
      spec: { title: "Quota target alerts" },
    },
  });
  assert.equal(alertFolder.statusCode, 201, alertFolder.body);

  const alertRule = {
    apiVersion: "rules.alerting.grafana.app/v1beta1",
    kind: "AlertRule",
    metadata: { name: "quota-target-alert", annotations: { "grafana.app/folder": "quota-target-alerts" } },
    spec: {
      title: "Quota target alert",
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
  const rulesUrl = `/apis/rules.alerting.grafana.app/v1beta1/namespaces/org-${organization.id}/alertrules`;
  const createAlert = await app.inject({ method: "POST", url: rulesUrl, headers: authorization, payload: alertRule });
  assert.equal(createAlert.statusCode, 403);
  assert.equal(createAlert.json().message, "Quota reached for alert_rule");

  const upsertAlert = await app.inject({
    method: "PUT",
    url: `${rulesUrl}/${alertRule.metadata.name}`,
    headers: authorization,
    payload: alertRule,
  });
  assert.equal(upsertAlert.statusCode, 403);
  assert.equal(upsertAlert.json().message, "Quota reached for alert_rule");
});
