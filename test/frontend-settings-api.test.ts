import assert from "node:assert/strict";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import { DataSourceStore } from "../src/datasources/store.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { UserStore } from "../src/identity/user-store.js";

function createConfig(): GrafanaConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    rootUrl: "https://grafana.example.test/monitoring/",
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "settings-test-commit" },
    anonymous: { hideVersion: false },
    security: {
      disableInitialAdminCreation: false,
      allowOrganizationCreation: false,
      adminUser: "admin",
      adminPassword: "admin",
      adminEmail: "admin@localhost",
    },
    auth: {
      basicAuthEnabled: true,
      disableLogin: true,
      disableLoginForm: true,
      loginCookieName: "grafana_session",
      secureCookie: false,
      sessionMaximumLifetimeMs: 30 * 24 * 60 * 60 * 1_000,
      sessionMaximumInactiveMs: 7 * 24 * 60 * 60 * 1_000,
    },
    users: {
      allowSignUp: true,
      verifyEmailEnabled: true,
      autoAssignOrg: false,
      autoAssignOrgId: 1,
    },
    dashboards: { minRefreshInterval: "10s" },
    snapshots: { enabled: false, publicMode: true },
    healthCacheMs: 5_000,
  };
}

function adminAuthorization(): string {
  return `Basic ${Buffer.from("admin:admin").toString("base64")}`;
}

test("serves Grafana-shaped frontend settings with visible datasource and local config", async (context) => {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const config = createConfig();
  config.security.encryptionKey = "frontend-settings-secret-key-with-at-least-32-characters";
  const dataSources = new DataSourceStore(database, config.security.encryptionKey);
  await users.ensureInitialAdmin(config.security);
  const viewer = await users.createUser({
    login: "settings-viewer",
    email: "settings-viewer@example.test",
    password: "viewer-password",
    organizationId: 1,
    role: "Viewer",
  });
  dataSources.create(1, {
    uid: "prom-main",
    name: "Primary Prometheus",
    type: "prometheus",
    access: "proxy",
    url: "https://prometheus.example.test",
    isDefault: true,
    jsonData: { httpMethod: "POST" },
    secureJsonData: { token: "settings-secret-value" },
  });
  dataSources.setAccessGrant("prom-main", 1, { subjectKind: "role", subjectId: "Viewer", permission: "" });

  const app = createGrafanaApp({ config, database, userStore: users, dataSourceStore: dataSources });
  context.after(() => app.close());

  const unauthorized = await app.inject({ method: "GET", url: "/api/frontend/settings" });
  assert.equal(unauthorized.statusCode, 401);

  const response = await app.inject({
    method: "GET",
    url: "/api/frontend/settings/",
    headers: { authorization: adminAuthorization() },
  });
  assert.equal(response.statusCode, 200, response.body);
  const settings = response.json();
  assert.equal(settings.appUrl, "https://grafana.example.test/monitoring/");
  assert.equal(settings.appSubUrl, "/monitoring");
  assert.equal(settings.allowOrgCreate, true);
  assert.equal(settings.defaultDatasource, "Primary Prometheus");
  assert.equal(settings.datasources["Primary Prometheus"].url, "/api/datasources/proxy/uid/prom-main");
  assert.deepEqual(settings.datasources["Primary Prometheus"].jsonData, { httpMethod: "POST" });
  assert.deepEqual(settings.datasources["Primary Prometheus"].secureJsonFields, { token: true });
  assert.equal(settings.datasources["Primary Prometheus"].secureJsonData, undefined);
  assert.equal(response.body.includes("settings-secret-value"), false);
  assert.equal(settings.minRefreshInterval, "10s");
  assert.equal(settings.disableLoginForm, true);
  assert.equal(settings.disableUserSignUp, false);
  assert.equal(settings.verifyEmailEnabled, true);
  assert.equal(settings.autoAssignOrg, false);
  assert.equal(settings.snapshotEnabled, false);
  assert.equal(settings.publicDashboardsEnabled, false);
  assert.equal(settings.namespace, "default");
  assert.deepEqual(settings.buildInfo, {
    hideVersion: false,
    version: "13.4.0-pre",
    versionString: "Grafana v13.4.0-pre (settings-t)",
    commit: "settings-test-commit",
    commitShort: "settings-t",
    buildstamp: 0,
    edition: "oss",
    latestVersion: "",
    hasUpdate: false,
    env: "development",
  });

  const shortRoute = await app.inject({
    method: "GET",
    url: "/api/frontend/settings",
    headers: { authorization: adminAuthorization() },
  });
  assert.equal(shortRoute.statusCode, 200);
  assert.deepEqual(shortRoute.json(), settings);

  const viewerResponse = await app.inject({
    method: "GET",
    url: "/api/frontend/settings",
    headers: { authorization: `Basic ${Buffer.from(`${viewer.login}:viewer-password`).toString("base64")}` },
  });
  assert.equal(viewerResponse.statusCode, 200, viewerResponse.body);
  assert.deepEqual(viewerResponse.json().datasources, {});
  assert.equal(viewerResponse.json().defaultDatasource, "");
});
