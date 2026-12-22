import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { DataSourceStore, DataSourceStoreError } from "../src/datasources/store.js";
import { DataSourcePluginRegistry } from "../src/datasources/plugins.js";
import { DataSourceResourceRegistry } from "../src/datasources/plugin-resources.js";
import { DataSourceProxyRegistry } from "../src/datasources/proxy.js";
import { UserStore } from "../src/identity/user-store.js";

const pluginId = "grafana-testdata-datasource";
const apiVersion = `${pluginId}.datasource.grafana.app/v0alpha1`;

function createConfig(): GrafanaConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "datasource-resource-test" },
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

function basic(login = "admin", password = "admin"): string {
  return `Basic ${Buffer.from(`${login}:${password}`).toString("base64")}`;
}

async function createApp(
  context: { after(callback: () => void | Promise<void>): void },
  encryptionKey?: string,
  pluginRegistry?: DataSourcePluginRegistry,
  resourceRegistry?: DataSourceResourceRegistry,
  proxyRegistry?: DataSourceProxyRegistry,
) {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const dataSources = new DataSourceStore(database, encryptionKey);
  const config = createConfig();
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({
    config,
    database,
    userStore: users,
    dataSourceStore: dataSources,
    ...(pluginRegistry ? { dataSourcePluginRegistry: pluginRegistry } : {}),
    ...(resourceRegistry ? { dataSourceResourceRegistry: resourceRegistry } : {}),
    ...(proxyRegistry ? { dataSourceProxyRegistry: proxyRegistry } : {}),
  });
  context.after(() => app.close());
  return { app, dataSources, users, database };
}

function dataSourceResource(name: string, overrides: Record<string, unknown> = {}) {
  return {
    apiVersion,
    kind: "DataSource",
    metadata: {
      name,
      namespace: "default",
      labels: { team: "platform" },
      annotations: { owner: "observability" },
      ...((overrides.metadata as Record<string, unknown> | undefined) ?? {}),
    },
    spec: {
      title: "TestData",
      access: "proxy",
      jsonData: { scenario: "random_walk" },
      ...((overrides.spec as Record<string, unknown> | undefined) ?? {}),
    },
    ...Object.fromEntries(Object.entries(overrides).filter(([key]) => key !== "metadata" && key !== "spec")),
  };
}

test("serves plugin-scoped datasource discovery and shared CRUD with selectors and concurrency", async (context) => {
  const { app } = await createApp(context);
  const collection = `/apis/${pluginId}.datasource.grafana.app/v0alpha1/namespaces/default/datasources`;
  const headers = { authorization: basic() };
  const discovery = await app.inject({ method: "GET", url: `/apis/${pluginId}.datasource.grafana.app/v0alpha1/` });
  assert.equal(discovery.statusCode, 200);
  assert.equal(discovery.json().resources[0].name, "datasources");

  const created = await app.inject({
    method: "POST",
    url: collection,
    headers,
    payload: dataSourceResource("test-data"),
  });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.json().apiVersion, apiVersion);
  assert.equal(created.json().metadata.name, "test-data");
  assert.equal(created.json().metadata.resourceVersion, "1");
  assert.equal(created.json().metadata.labels.default, "true");
  assert.equal(created.json().metadata.labels["grafana.app/deprecatedInternalID"], "1");
  assert.equal(created.json().spec.title, "TestData");

  const selected = await app.inject({
    method: "GET",
    url: `${collection}?labelSelector=team%3Dplatform&fieldSelector=spec.title%3DTestData&limit=1`,
    headers,
  });
  assert.equal(selected.statusCode, 200);
  assert.equal(selected.json().kind, "DataSourceList");
  assert.deepEqual(selected.json().items.map((item: { metadata: { name: string } }) => item.metadata.name), ["test-data"]);

  const named = `${collection}/test-data`;
  const fetched = await app.inject({ method: "GET", url: named, headers });
  assert.equal(fetched.statusCode, 200);
  assert.equal(fetched.json().metadata.annotations.owner, "observability");

  const wrongResourceUid = await app.inject({
    method: "PUT",
    url: named,
    headers,
    payload: dataSourceResource("test-data", {
      metadata: { uid: "another-resource", resourceVersion: fetched.json().metadata.resourceVersion },
    }),
  });
  assert.equal(wrongResourceUid.statusCode, 409);

  const updated = await app.inject({
    method: "PUT",
    url: named,
    headers,
    payload: dataSourceResource("test-data", {
      metadata: { resourceVersion: fetched.json().metadata.resourceVersion, labels: { team: "platform" } },
      spec: { title: "Updated TestData", jsonData: { scenario: "csv_metric_values" } },
    }),
  });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.equal(updated.json().spec.title, "Updated TestData");
  assert.equal(updated.json().metadata.resourceVersion, "2");

  const stale = await app.inject({
    method: "PUT",
    url: named,
    headers,
    payload: dataSourceResource("test-data", { metadata: { resourceVersion: "1" } }),
  });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().reason, "Conflict");

  const future = await app.inject({
    method: "PUT",
    url: named,
    headers,
    payload: dataSourceResource("test-data", { metadata: { resourceVersion: "99" } }),
  });
  assert.equal(future.statusCode, 409);
  assert.equal(future.json().reason, "Conflict");

  const patched = await app.inject({
    method: "PATCH",
    url: named,
    headers,
    payload: { metadata: { labels: { team: "observability" } } },
  });
  assert.equal(patched.statusCode, 200, patched.body);
  assert.equal(patched.json().metadata.labels.team, "observability");
  assert.equal(patched.json().metadata.resourceVersion, "3");

  const deleted = await app.inject({ method: "DELETE", url: named, headers });
  assert.equal(deleted.statusCode, 200);
  const missing = await app.inject({ method: "GET", url: named, headers });
  assert.equal(missing.statusCode, 404);
});

test("derives datasource resource UIDs and timestamps from stored metadata", async (context) => {
  const { app, dataSources, database } = await createApp(context);
  const headers = { authorization: basic() };
  const collection = `/apis/${pluginId}.datasource.grafana.app/v0alpha1/namespaces/default/datasources`;
  const created = await app.inject({
    method: "POST",
    url: collection,
    headers,
    payload: dataSourceResource("metadata-source"),
  });
  assert.equal(created.statusCode, 201, created.body);

  const record = dataSources.getByUid("metadata-source", 1)!;
  const expectedUID = createHash("sha256")
    .update(`${pluginId}.datasource.grafana.app|DataSource|default|metadata-source`)
    .digest("base64")
    .replace(/[^A-Za-z0-9]/g, "X");
  assert.equal(created.json().metadata.uid, expectedUID);
  assert.equal(created.json().metadata.creationTimestamp, record.createdAt);

  const updatedAt = new Date(Date.parse(record.createdAt) + 2_000).toISOString();
  database.run("UPDATE grafana_data_source SET updated_at = ? WHERE uid = ? AND organization_id = ?", updatedAt, record.uid, 1);
  const fetched = await app.inject({ method: "GET", url: `${collection}/metadata-source`, headers });
  assert.equal(fetched.json().metadata.annotations["grafana.app/updatedTimestamp"], updatedAt);
});

test("accepts spec.isDefault on datasource creation and keeps the label as the response marker", async (context) => {
  const { app } = await createApp(context);
  const headers = { authorization: basic() };
  const collection = `/apis/${pluginId}.datasource.grafana.app/v0alpha1/namespaces/default/datasources`;
  const first = await app.inject({
    method: "POST",
    url: collection,
    headers,
    payload: dataSourceResource("first-source", { spec: { title: "First source" } }),
  });
  assert.equal(first.statusCode, 201, first.body);

  const second = await app.inject({
    method: "POST",
    url: collection,
    headers,
    payload: dataSourceResource("default-source", { spec: { title: "Default source", isDefault: true } }),
  });
  assert.equal(second.statusCode, 201, second.body);
  assert.equal(second.json().metadata.labels.default, "true");
  assert.equal("isDefault" in second.json().spec, false);

  const previousDefault = await app.inject({ method: "GET", url: `${collection}/first-source`, headers });
  assert.equal(previousDefault.json().metadata.labels.default, undefined);

  const invalid = await app.inject({
    method: "POST",
    url: collection,
    headers,
    payload: dataSourceResource("invalid-default", { spec: { title: "Invalid", isDefault: "true" } }),
  });
  assert.equal(invalid.statusCode, 400);
});

test("checks the expected datasource version at the store boundary", async (context) => {
  const { dataSources } = await createApp(context);
  const created = dataSources.create(1, { uid: "versioned-source", name: "Versioned source", type: pluginId });
  dataSources.update(created.uid, 1, { name: "Updated source", type: pluginId, version: 1 }, 1);

  assert.throws(
    () => dataSources.update(created.uid, 1, { name: "Stale source", type: pluginId, version: 2 }, 1),
    (error: unknown) => error instanceof DataSourceStoreError && error.statusCode === 409,
  );
  assert.equal(dataSources.getByUid(created.uid, 1)?.name, "Updated source");
});

test("serves plugin-scoped query and health with registered subresource discovery", async (context) => {
  const { app, users } = await createApp(context);
  const collection = `/apis/${pluginId}.datasource.grafana.app/v0alpha1/namespaces/default/datasources`;
  const headers = { authorization: basic() };
  const created = await app.inject({
    method: "POST",
    url: collection,
    headers,
    payload: dataSourceResource("queryable-source"),
  });
  assert.equal(created.statusCode, 201, created.body);

  const discovery = await app.inject({ method: "GET", url: `/apis/${pluginId}.datasource.grafana.app/v0alpha1/` });
  const resourceNames = discovery.json().resources.map((resource: { name: string }) => resource.name);
  assert.equal(resourceNames.includes("datasources/query"), true);
  assert.equal(resourceNames.includes("datasources/health"), true);
  assert.equal(resourceNames.includes("datasources/access"), true);

  const named = `${collection}/queryable-source`;
  const query = await app.inject({
    method: "POST",
    url: `${named}/query`,
    headers,
    payload: {
      from: "0",
      to: "3000",
      queries: [{
        refId: "A",
        scenarioId: "csv_metric_values",
        stringInput: "3,4,5",
        timeRange: { from: "1000", to: "3000" },
      }],
    },
  });
  assert.equal(query.statusCode, 200, query.body);
  assert.equal(query.json().apiVersion, apiVersion);
  assert.deepEqual(query.json().results.A.frames[0].data.values, [[1_000, 2_000, 3_000], [3, 4, 5]]);

  const mismatchedQuery = await app.inject({
    method: "POST",
    url: `${named}/query`,
    headers,
    payload: { from: "0", to: "3000", queries: [{ refId: "B", datasource: { uid: "another-source" } }] },
  });
  assert.equal(mismatchedQuery.statusCode, 400);

  const health = await app.inject({ method: "GET", url: `${named}/health`, headers });
  assert.equal(health.statusCode, 200, health.body);
  assert.equal(health.json().apiVersion, apiVersion);
  assert.equal(health.json().kind, "HealthCheckResult");
  assert.equal(health.json().status, "OK");

  const access = await app.inject({ method: "GET", url: `${named}/access`, headers });
  assert.equal(access.statusCode, 200, access.body);
  assert.equal(access.json().kind, "DatasourceAccessInfo");
  assert.equal(access.json().permissions["datasources:query"], true);
  assert.equal(access.json().permissions["datasources:write"], true);

  const viewer = await users.createUser({
    login: "datasource-resource-viewer",
    email: "datasource-resource-viewer@example.test",
    password: "viewer-password",
    organizationId: 1,
    role: "Viewer",
  });
  const viewerAccess = await app.inject({
    method: "GET",
    url: `${named}/access`,
    headers: { authorization: basic(viewer.login, "viewer-password") },
  });
  assert.equal(viewerAccess.statusCode, 200);
  assert.equal(viewerAccess.json().permissions["datasources:query"], true);
  assert.equal(viewerAccess.json().permissions["datasources:write"], undefined);
});

test("routes plugin datasource resource and proxy subresources through registered handlers", async (context) => {
  const proxiedUrls: string[] = [];
  const server = createServer((request, response) => {
    proxiedUrls.push(request.url ?? "");
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ proxied: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));

  const plugins = new DataSourcePluginRegistry().register("prometheus");
  const resources = new DataSourceResourceRegistry().register("prometheus", {
    call: ({ method, path, query, body }) => ({ status: 202, headers: { "x-plugin-resource": "handled" }, body: { method, path, query, body } }),
  });
  const proxies = new DataSourceProxyRegistry().register("prometheus", [{ method: "GET", path: "ping" }]);
  const { app } = await createApp(context, undefined, plugins, resources, proxies);
  const collection = "/apis/prometheus.datasource.grafana.app/v0alpha1/namespaces/default/datasources";
  const headers = { authorization: basic() };
  const created = await app.inject({
    method: "POST",
    url: collection,
    headers,
    payload: dataSourceResource("prometheus-source", {
      apiVersion: "prometheus.datasource.grafana.app/v0alpha1",
      spec: { title: "Prometheus", url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
    }),
  });
  assert.equal(created.statusCode, 201, created.body);

  const discovery = await app.inject({ method: "GET", url: "/apis/prometheus.datasource.grafana.app/v0alpha1/" });
  const resourceNames = discovery.json().resources.map((resource: { name: string }) => resource.name);
  assert.equal(resourceNames.includes("datasources/resources"), true);
  assert.equal(resourceNames.includes("datasources/proxy"), true);
  assert.equal(resourceNames.includes("queryconvert"), true);

  const named = `${collection}/prometheus-source`;
  const resource = await app.inject({ method: "POST", url: `${named}/resources/metrics`, headers, payload: { query: "up" } });
  assert.equal(resource.statusCode, 202, resource.body);
  assert.equal(resource.headers["x-plugin-resource"], "handled");
  assert.deepEqual(resource.json(), { method: "POST", path: "metrics", query: {}, body: { query: "up" } });
  const legacyResource = await app.inject({
    method: "GET",
    url: `/api/datasources/uid/prometheus-source/resources/metrics?ds_type=prometheus&selector=up`,
    headers,
  });
  assert.equal(legacyResource.statusCode, 202, legacyResource.body);
  assert.deepEqual(legacyResource.json().query, { selector: "up" });

  const proxy = await app.inject({ method: "GET", url: `${named}/proxy/ping?probe=1`, headers });
  assert.equal(proxy.statusCode, 200, proxy.body);
  assert.deepEqual(proxy.json(), { proxied: true });
  assert.equal(proxiedUrls.at(-1), "/ping?probe=1");
  const legacyProxy = await app.inject({
    method: "GET",
    url: "/api/datasources/proxy/uid/prometheus-source/ping?ds_type=prometheus&probe=1",
    headers,
  });
  assert.equal(legacyProxy.statusCode, 200, legacyProxy.body);
  assert.equal(proxiedUrls.at(-1), "/ping?probe=1");
});

test("keeps inline datasource secrets encrypted and applies secure create and remove operations", async (context) => {
  const { app, dataSources } = await createApp(context, "native-test-encryption-key-with-at-least-32-bytes");
  const collection = `/apis/${pluginId}.datasource.grafana.app/v0alpha1/namespaces/default/datasources`;
  const headers = { authorization: basic() };
  const created = await app.inject({
    method: "POST",
    url: collection,
    headers,
    payload: dataSourceResource("secret-source", {
      secure: { apiKey: { create: "first-secret-value" } },
    }),
  });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal("create" in created.json().secure.apiKey, false);
  assert.match(created.json().secure.apiKey.name, /^lds-sv-/);
  assert.deepEqual(dataSources.decryptedSecureJsonData("secret-source", 1), { apiKey: "first-secret-value" });

  const named = `${collection}/secret-source`;
  const updated = await app.inject({
    method: "PATCH",
    url: named,
    headers,
    payload: { secure: { apiKey: { create: "updated-secret-value" } } },
  });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.deepEqual(dataSources.decryptedSecureJsonData("secret-source", 1), { apiKey: "updated-secret-value" });

  const removed = await app.inject({ method: "PATCH", url: named, headers, payload: { secure: { apiKey: { remove: true } } } });
  assert.equal(removed.statusCode, 200, removed.body);
  assert.deepEqual(removed.json().secure, {});
  assert.deepEqual(dataSources.decryptedSecureJsonData("secret-source", 1), {});
});

test("discovers custom plugin groups from the plugin registry", async (context) => {
  const plugins = new DataSourcePluginRegistry().register("prometheus");
  const { app } = await createApp(context, undefined, plugins);
  const discovery = await app.inject({ method: "GET", url: "/apis" });
  const groupNames = discovery.json().groups.map((group: { name: string }) => group.name);
  assert.equal(groupNames.includes("prometheus.datasource.grafana.app"), true);
  assert.equal(groupNames.includes("grafana-testdata-datasource.datasource.grafana.app"), false);

  const resourceList = await app.inject({
    method: "GET",
    url: "/apis/prometheus.datasource.grafana.app/v0alpha1/",
  });
  assert.equal(resourceList.statusCode, 200);
  assert.equal(resourceList.json().groupVersion, "prometheus.datasource.grafana.app/v0alpha1");
});

test("paginates datasource resources and deletes collections by selectors", async (context) => {
  const { app } = await createApp(context);
  const collection = `/apis/${pluginId}.datasource.grafana.app/v0alpha1/namespaces/default/datasources`;
  const headers = { authorization: basic() };
  for (const name of ["data-source-a", "data-source-b"]) {
    const response = await app.inject({
      method: "POST",
      url: collection,
      headers,
      payload: dataSourceResource(name, { spec: { title: name } }),
    });
    assert.equal(response.statusCode, 201, response.body);
  }

  const firstPage = await app.inject({ method: "GET", url: `${collection}?labelSelector=team%3Dplatform&limit=1`, headers });
  assert.equal(firstPage.statusCode, 200);
  assert.equal(firstPage.json().items.length, 1);
  assert.equal(typeof firstPage.json().metadata.continue, "string");

  const nextPage = await app.inject({
    method: "GET",
    url: `${collection}?labelSelector=team%3Dplatform&limit=1&continue=${encodeURIComponent(firstPage.json().metadata.continue)}`,
    headers,
  });
  assert.equal(nextPage.statusCode, 200);
  assert.equal(nextPage.json().items.length, 1);
  assert.notEqual(nextPage.json().items[0].metadata.name, firstPage.json().items[0].metadata.name);

  const mismatchedContinue = await app.inject({
    method: "GET",
    url: `${collection}?labelSelector=team%3Dplatform&fieldSelector=spec.title%3DTestData&continue=${encodeURIComponent(firstPage.json().metadata.continue)}`,
    headers,
  });
  assert.equal(mismatchedContinue.statusCode, 400);

  const deleted = await app.inject({ method: "DELETE", url: `${collection}?labelSelector=team%3Dplatform`, headers });
  assert.equal(deleted.statusCode, 200);
  assert.equal(deleted.json().status, "Success");
  const remaining = await app.inject({ method: "GET", url: collection, headers });
  assert.equal(remaining.json().items.length, 0);
});

test("validates data-source plugin registry identifiers and uniqueness", () => {
  const plugins = new DataSourcePluginRegistry().register("prometheus").register("loki");
  assert.deepEqual(plugins.list(), ["loki", "prometheus"]);
  assert.equal(plugins.has("prometheus"), true);
  assert.throws(() => plugins.register("prometheus"), /already registered/);
  assert.throws(() => plugins.register("bad/plugin"), /URL-safe identifier/);
});

test("migrates datasource keys and grants while adding metadata to existing databases", async () => {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const config = createConfig();
  await users.ensureInitialAdmin(config.security);
  database.exec(`
    CREATE TABLE grafana_data_source (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uid TEXT NOT NULL,
      organization_id INTEGER NOT NULL REFERENCES grafana_org(id) ON DELETE CASCADE,
      name TEXT NOT NULL COLLATE NOCASE,
      type TEXT NOT NULL,
      access TEXT NOT NULL CHECK (access IN ('proxy', 'direct')),
      url TEXT NOT NULL DEFAULT '',
      user TEXT NOT NULL DEFAULT '',
      database_name TEXT NOT NULL DEFAULT '',
      basic_auth INTEGER NOT NULL DEFAULT 0 CHECK (basic_auth IN (0, 1)),
      basic_auth_user TEXT NOT NULL DEFAULT '',
      with_credentials INTEGER NOT NULL DEFAULT 0 CHECK (with_credentials IN (0, 1)),
      is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
      json_data TEXT NOT NULL DEFAULT '{}',
      secure_json_data TEXT NOT NULL DEFAULT '{}',
      version INTEGER NOT NULL DEFAULT 1,
      read_only INTEGER NOT NULL DEFAULT 0 CHECK (read_only IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (organization_id, uid),
      UNIQUE (organization_id, name)
    );
    INSERT INTO grafana_data_source
      (uid, organization_id, name, type, access, created_at, updated_at)
    VALUES ('legacy-source', 1, 'Legacy Source', 'grafana-testdata-datasource', 'proxy', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
    CREATE TABLE grafana_data_source_permission (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      organization_id INTEGER NOT NULL,
      data_source_uid TEXT NOT NULL,
      subject_kind TEXT NOT NULL CHECK (subject_kind IN ('user', 'team', 'role')),
      subject_id TEXT NOT NULL,
      permission TEXT NOT NULL CHECK (permission IN ('', 'Query', 'Edit', 'Admin')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (organization_id, data_source_uid, subject_kind, subject_id),
      FOREIGN KEY (organization_id, data_source_uid)
        REFERENCES grafana_data_source(organization_id, uid) ON DELETE CASCADE
    );
    INSERT INTO grafana_data_source_permission
      (organization_id, data_source_uid, subject_kind, subject_id, permission, created_at, updated_at)
    VALUES (1, 'legacy-source', 'user', '1', 'Query', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
  `);

  const store = new DataSourceStore(database);
  const migrated = store.getByUid("legacy-source", 1);
  assert.ok(migrated);
  assert.deepEqual(migrated.labels, {});
  assert.deepEqual(migrated.annotations, {});
  assert.equal(database.all<{ name: string }>("PRAGMA table_info(grafana_data_source)").some(({ name }) => name === "labels_json"), true);
  assert.equal(database.all<{ name: string }>("PRAGMA table_info(grafana_data_source_permission)").some(({ name }) => name === "data_source_id"), true);
  assert.equal(
    store.listAccessGrants("legacy-source", 1, pluginId)
      .some((grant) => grant.subjectKind === "user" && grant.subjectId === 1 && grant.permission === "Query"),
    true,
  );

  const duplicateUid = store.create(1, { uid: "legacy-source", name: "Legacy Loki", type: "loki" });
  assert.equal(store.getByUid("legacy-source", 1), null);
  assert.equal(store.getByUidAndType("legacy-source", 1, "loki")?.id, duplicateUid.id);
  assert.equal(store.listAccessGrants("legacy-source", 1, pluginId)
    .some((grant) => grant.subjectKind === "user" && grant.subjectId === 1), true);
  store.delete(duplicateUid.uid, 1, duplicateUid.type);
  assert.equal(store.getByUidAndType("legacy-source", 1, pluginId)?.id, migrated.id);
  assert.deepEqual(database.all("PRAGMA foreign_key_check"), []);
  database.close();
});
