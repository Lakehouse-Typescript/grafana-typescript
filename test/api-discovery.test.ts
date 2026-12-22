import assert from "node:assert/strict";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { DataSourceStore } from "../src/datasources/store.js";
import { ServiceAccountStore } from "../src/identity/service-account-store.js";
import { TeamStore } from "../src/identity/team-store.js";
import { UserStore } from "../src/identity/user-store.js";
import { ResourceStore } from "../src/resources/resource-store.js";

const aggregatedAccept = "application/json;g=apidiscovery.k8s.io;v=v2;as=APIGroupDiscoveryList";

function createConfig(globalSearchEnabled = false): GrafanaConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "discovery-test" },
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
    search: { globalSearchEnabled },
    healthCacheMs: 5_000,
  };
}

async function createApp(context: { after(callback: () => void | Promise<void>): void }, globalSearchEnabled = false) {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const serviceAccounts = new ServiceAccountStore(database);
  const teams = new TeamStore(database);
  const resources = new ResourceStore(database);
  const dataSources = new DataSourceStore(database);
  const config = createConfig(globalSearchEnabled);
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({
    config,
    database,
    userStore: users,
    serviceAccountStore: serviceAccounts,
    teamStore: teams,
    resourceStore: resources,
    dataSourceStore: dataSources,
  });
  context.after(() => app.close());
  return app;
}

test("lists the available API groups and their preferred versions", async (context) => {
  const app = await createApp(context);
  const response = await app.inject({ method: "GET", url: "/apis" });

  assert.equal(response.statusCode, 200);
  assert.equal(response.headers.vary, "Accept");
  assert.equal(response.json().kind, "APIGroupList");
  const groups = response.json().groups as Array<{
    name: string;
    versions: Array<{ version: string }>;
    preferredVersion: { version: string };
  }>;
  assert.deepEqual(groups.map(({ name }) => name), [
    "advisor.grafana.app",
    "annotation.grafana.app",
    "collections.grafana.app",
    "correlations.grafana.app",
    "dashboard.grafana.app",
    "datasource.grafana.app",
    "folder.grafana.app",
    "grafana-testdata-datasource.datasource.grafana.app",
    "iam.grafana.app",
    "investigations.grafana.app",
    "live.grafana.app",
    "logsdrilldown.grafana.app",
    "notifications.alerting.grafana.app",
    "playlist.grafana.app",
    "plugins.grafana.app",
    "preferences.grafana.app",
    "provisioning.grafana.app",
    "quotas.grafana.app",
    "rules.alerting.grafana.app",
    "shorturl.grafana.app",
    "userstorage.grafana.app",
  ]);
  const dashboardGroup = groups.find(({ name }) => name === "dashboard.grafana.app");
  assert.deepEqual(dashboardGroup?.versions.map(({ version }) => version), ["v2", "v2beta1", "v2alpha1", "v1beta1", "v0alpha1"]);
  assert.equal(dashboardGroup?.preferredVersion.version, "v2");
  const folderGroup = groups.find(({ name }) => name === "folder.grafana.app");
  assert.deepEqual(folderGroup?.versions.map(({ version }) => version), ["v1", "v1beta1"]);
  assert.equal(folderGroup?.preferredVersion.version, "v1");
  const preferencesGroup = groups.find(({ name }) => name === "preferences.grafana.app");
  assert.deepEqual(preferencesGroup?.versions.map(({ version }) => version), ["v1", "v1alpha1"]);
  assert.equal(preferencesGroup?.preferredVersion.version, "v1");
  const notificationGroup = groups.find(({ name }) => name === "notifications.alerting.grafana.app");
  assert.deepEqual(notificationGroup?.versions.map(({ version }) => version), ["v1beta1", "v0alpha1"]);
  assert.equal(notificationGroup?.preferredVersion.version, "v1beta1");
  const liveGroup = groups.find(({ name }) => name === "live.grafana.app");
  assert.deepEqual(liveGroup?.versions, [{ groupVersion: "live.grafana.app/v1alpha1", version: "v1alpha1" }]);

  const liveResources = await app.inject({ method: "GET", url: "/apis/live.grafana.app/v1alpha1/" });
  assert.deepEqual(liveResources.json(), {
    apiVersion: "v1",
    kind: "APIResourceList",
    groupVersion: "live.grafana.app/v1alpha1",
    resources: [],
  });
});

test("serves individual group discovery documents and reports unknown groups", async (context) => {
  const app = await createApp(context);
  const group = await app.inject({ method: "GET", url: "/apis/folder.grafana.app" });
  assert.equal(group.statusCode, 200);
  assert.deepEqual(group.json(), {
    apiVersion: "v1",
    kind: "APIGroup",
    name: "folder.grafana.app",
    versions: [
      { groupVersion: "folder.grafana.app/v1", version: "v1" },
      { groupVersion: "folder.grafana.app/v1beta1", version: "v1beta1" },
    ],
    preferredVersion: { groupVersion: "folder.grafana.app/v1", version: "v1" },
  });

  const missing = await app.inject({ method: "GET", url: "/apis/missing.grafana.app" });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().reason, "NotFound");
});

test("serves API resource lists for folders, dashboards, and datasource connections", async (context) => {
  const app = await createApp(context);
  const folders = await app.inject({ method: "GET", url: "/apis/folder.grafana.app/v1/" });
  assert.equal(folders.statusCode, 200);
  assert.equal(folders.json().groupVersion, "folder.grafana.app/v1");
  assert.equal(folders.json().resources[0].name, "folders");
  assert.equal(folders.json().resources[0].kind, "Folder");

  const foldersBeta = await app.inject({ method: "GET", url: "/apis/folder.grafana.app/v1beta1/" });
  assert.equal(foldersBeta.statusCode, 200, foldersBeta.body);
  assert.equal(foldersBeta.json().groupVersion, "folder.grafana.app/v1beta1");
  assert.deepEqual(foldersBeta.json().resources, folders.json().resources);

  const dashboards = await app.inject({ method: "GET", url: "/apis/dashboard.grafana.app/v2/" });
  assert.equal(dashboards.statusCode, 200);
  assert.equal(dashboards.json().groupVersion, "dashboard.grafana.app/v2");
  assert.equal(dashboards.json().resources[0].name, "dashboards");
  assert.equal(dashboards.json().resources[0].kind, "Dashboard");
  assert.equal(dashboards.json().resources[1].name, "variables");

  const dashboardsAlpha = await app.inject({ method: "GET", url: "/apis/dashboard.grafana.app/v2alpha1/" });
  assert.equal(dashboardsAlpha.statusCode, 200, dashboardsAlpha.body);
  assert.equal(dashboardsAlpha.json().groupVersion, "dashboard.grafana.app/v2alpha1");
  assert.deepEqual(dashboardsAlpha.json().resources.map((resource: { name: string }) => resource.name), ["dashboards"]);

  const dashboardBeta = await app.inject({ method: "GET", url: "/apis/dashboard.grafana.app/v2beta1/" });
  assert.equal(dashboardBeta.statusCode, 200, dashboardBeta.body);
  assert.deepEqual(dashboardBeta.json().resources.map((resource: { name: string }) => resource.name), [
    "dashboards",
    "variables", "notebooks", "dashboardpreferences",
  ]);
  const dashboardsV0Alpha = await app.inject({ method: "GET", url: "/apis/dashboard.grafana.app/v0alpha1/" });
  assert.equal(dashboardsV0Alpha.statusCode, 200, dashboardsV0Alpha.body);
  assert.ok(dashboardsV0Alpha.json().resources.some((resource: { name: string }) => resource.name === "snapshots"));
  assert.ok(dashboardsV0Alpha.json().resources.some((resource: { name: string }) => resource.name === "snapshots/dashboard"));
  assert.ok(dashboardsV0Alpha.json().resources.some((resource: { name: string }) => resource.name === "snapshots/deletekey"));

  const connections = await app.inject({ method: "GET", url: "/apis/datasource.grafana.app/v0alpha1" });
  assert.equal(connections.statusCode, 200);
  assert.equal(connections.json().resources[0].name, "connections");
  assert.equal(connections.json().resources[0].verbs.includes("list"), true);

  const quotas = await app.inject({ method: "GET", url: "/apis/quotas.grafana.app/v0alpha1/" });
  assert.equal(quotas.statusCode, 200, quotas.body);
  assert.deepEqual(quotas.json(), {
    apiVersion: "v1",
    kind: "APIResourceList",
    groupVersion: "quotas.grafana.app/v0alpha1",
    resources: [],
  });
});

test("negotiates aggregated discovery and derives resources from version documents", async (context) => {
  const app = await createApp(context);
  const response = await app.inject({
    method: "GET",
    url: "/apis",
    headers: { accept: `${aggregatedAccept};q=0.8` },
  });

  assert.equal(response.statusCode, 200, response.body);
  assert.match(String(response.headers["content-type"]), /application\/json/);
  assert.match(String(response.headers["content-type"]), /apidiscovery\.k8s\.io/);
  assert.equal(response.json().apiVersion, "apidiscovery.k8s.io/v2");
  assert.equal(response.json().kind, "APIGroupDiscoveryList");
  const groups = response.json().items as Array<{
    metadata: { name: string };
    versions: Array<{ version: string; freshness: string; resources: Array<Record<string, unknown>> }>;
  }>;
  assert.equal(groups.length, 21);
  assert.deepEqual(groups.map(({ metadata }) => metadata.name), [...groups.map(({ metadata }) => metadata.name)].sort());

  const dashboards = groups.find(({ metadata }) => metadata.name === "dashboard.grafana.app");
  const dashboardV2 = dashboards?.versions.find(({ version }) => version === "v2");
  assert.equal(dashboardV2?.freshness, "Current");
  assert.deepEqual(dashboardV2?.resources[0], {
    resource: "dashboards",
    responseKind: { kind: "Dashboard" },
    scope: "Namespaced",
    singularResource: "dashboard",
    verbs: ["create", "delete", "get", "list", "patch", "update"],
    shortNames: [],
    categories: [],
  });
  const dashboardV2beta1 = dashboards?.versions.find(({ version }) => version === "v2beta1");
  assert.deepEqual(dashboardV2beta1?.resources.map(({ resource }) => resource), [
    "dashboardpreferences", "dashboards", "notebooks", "variables",
  ]);
  const dashboardV0alpha1 = dashboards?.versions.find(({ version }) => version === "v0alpha1");
  assert.ok(dashboardV0alpha1?.resources.some(({ resource }) => resource === "snapshots"));
  assert.deepEqual(
    dashboardV0alpha1?.resources.find(({ resource }) => resource === "snapshots")?.subresources,
    [
      { subresource: "dashboard", responseKind: { kind: "Dashboard" }, verbs: ["get"] },
      { subresource: "deletekey", responseKind: { kind: "DashboardSnapshotWithDeleteKey" }, verbs: ["get"] },
    ],
  );

  const annotations = groups.find(({ metadata }) => metadata.name === "annotation.grafana.app");
  const annotation = annotations?.versions.find(({ version }) => version === "v1beta1")?.resources
    .find(({ resource }) => resource === "annotations");
  assert.deepEqual(annotation?.subresources, [{
    subresource: "status",
    responseKind: { kind: "Annotation" },
    verbs: ["get", "patch", "update"],
  }]);

  const testData = groups.find(({ metadata }) => metadata.name === "grafana-testdata-datasource.datasource.grafana.app");
  assert.deepEqual(testData?.versions[0]?.resources[0], {
    resource: "datasources",
    responseKind: { kind: "DataSource" },
    scope: "Namespaced",
    singularResource: "datasource",
    verbs: ["create", "delete", "deletecollection", "get", "list", "patch", "update"],
    shortNames: [],
    categories: [],
    subresources: [
      { subresource: "access", responseKind: { kind: "DatasourceAccessInfo" }, verbs: ["get"] },
      { subresource: "query", responseKind: { kind: "QueryDataResponse" }, verbs: ["create"] },
      { subresource: "health", responseKind: { kind: "HealthCheckResult" }, verbs: ["get"] },
    ],
  });

  const rejected = await app.inject({
    method: "GET",
    url: "/apis",
    headers: { accept: `${aggregatedAccept};q=0` },
  });
  assert.equal(rejected.json().kind, "APIGroupList");
});

test("does not advertise API groups without their backing stores", async (context) => {
  const database = new SqliteDatabase(":memory:");
  const app = createGrafanaApp({ config: createConfig(), database });
  context.after(() => app.close());

  const response = await app.inject({ method: "GET", url: "/apis" });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json().groups, []);
});

test("advertises global search only when its API feature is enabled", async (context) => {
  const app = await createApp(context, true);
  const response = await app.inject({ method: "GET", url: "/apis" });
  const group = response.json().groups.find((item: { name: string }) => item.name === "search.grafana.app");

  assert.ok(group);
  assert.deepEqual(group.versions, [{ groupVersion: "search.grafana.app/v0alpha1", version: "v0alpha1" }]);
  const resourceList = await app.inject({ method: "GET", url: "/apis/search.grafana.app/v0alpha1/" });
  assert.equal(resourceList.statusCode, 200, resourceList.body);
  assert.deepEqual(resourceList.json(), {
    apiVersion: "v1",
    kind: "APIResourceList",
    groupVersion: "search.grafana.app/v0alpha1",
    resources: [],
  });
});
