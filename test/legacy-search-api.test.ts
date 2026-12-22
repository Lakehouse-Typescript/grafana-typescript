import assert from "node:assert/strict";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { ServiceAccountStore } from "../src/identity/service-account-store.js";
import { TeamStore } from "../src/identity/team-store.js";
import { UserStore } from "../src/identity/user-store.js";
import { dashboardDefinition, folderDefinition } from "../src/resources/routes.js";
import { ResourceStore } from "../src/resources/resource-store.js";

function createConfig(): GrafanaConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "legacy-search-test" },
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

async function createSearchApp(context: { after(callback: () => void | Promise<void>): void }) {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const serviceAccounts = new ServiceAccountStore(database);
  const teams = new TeamStore(database);
  const resources = new ResourceStore(database);
  const config = createConfig();
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({
    config,
    database,
    userStore: users,
    serviceAccountStore: serviceAccounts,
    teamStore: teams,
    resourceStore: resources,
  });
  context.after(() => app.close());
  return { app, users, resources };
}

function createFolder(resources: ResourceStore, name: string, title: string) {
  return resources.create(folderDefinition, "default", {
    apiVersion: "folder.grafana.app/v1",
    kind: "Folder",
    metadata: { name },
    spec: { title },
  });
}

function createDashboard(
  resources: ResourceStore,
  name: string,
  title: string,
  tags: string[],
  folderUID = "",
  id = 0,
) {
  const dashboard = resources.create(dashboardDefinition, "default", {
    apiVersion: "dashboard.grafana.app/v2",
    kind: "Dashboard",
    metadata: {
      name,
      annotations: folderUID ? { "grafana.app/folder": folderUID } : {},
    },
    spec: { title, tags, description: `${title} description` },
  });
  if (id > 0) {
    resources.saveClassicDashboardSnapshot("default", name, dashboard.metadata.generation, { title, tags }, id);
  }
  return dashboard;
}

test("serves legacy dashboard and folder search with pinned filters and hit fields", async (context) => {
  const { app, resources } = await createSearchApp(context);
  createFolder(resources, "operations", "Operations");
  createDashboard(resources, "production-service", "Production Service", ["prod", "ops"], "operations", 41);
  createDashboard(resources, "root-systems", "Root Systems", ["infra"], "", 42);
  const folderId = resources.getLegacyFolderId("default", "operations");

  const starred = await app.inject({
    method: "POST",
    url: "/api/user/stars/dashboard/uid/production-service",
    headers: { authorization: basic() },
  });
  assert.equal(starred.statusCode, 200, starred.body);

  const filtered = await app.inject({
    method: "GET",
    url: "/api/search/?query=production&tag=prod&tag=ops&starred=true&folderUIDs=operations",
    headers: { authorization: basic() },
  });
  assert.equal(filtered.statusCode, 200, filtered.body);
  assert.deepEqual(filtered.json(), [{
    id: 41,
    uid: "production-service",
    orgId: 1,
    title: "Production Service",
    uri: "db/production-service",
    url: "/d/production-service/production-service",
    slug: "production-service",
    type: "dash-db",
    tags: ["ops", "prod"],
    isStarred: true,
    sortMeta: 0,
    isDeleted: false,
    description: "Production Service description",
    folderId,
    folderUid: "operations",
    folderTitle: "Operations",
    folderUrl: "/dashboards/f/operations/operations",
  }]);

  const byNumericID = await app.inject({
    method: "GET",
    url: "/api/search?dashboardIds=42",
    headers: { authorization: basic() },
  });
  assert.equal(byNumericID.statusCode, 200, byNumericID.body);
  assert.deepEqual(byNumericID.json().map((hit: { uid: string }) => hit.uid), ["root-systems"]);

  const byLegacyUID = await app.inject({
    method: "GET",
    url: "/api/search?dashboardUID=production-service",
    headers: { authorization: basic() },
  });
  assert.equal(byLegacyUID.statusCode, 200, byLegacyUID.body);
  assert.deepEqual(byLegacyUID.json().map((hit: { uid: string }) => hit.uid), ["production-service"]);

  const byFolderID = await app.inject({
    method: "GET",
    url: `/api/search?folderIds=${folderId}`,
    headers: { authorization: basic() },
  });
  assert.equal(byFolderID.statusCode, 200, byFolderID.body);
  assert.deepEqual(byFolderID.json().map((hit: { uid: string }) => hit.uid), ["production-service"]);

  const folderHits = await app.inject({
    method: "GET",
    url: "/api/search?type=dash-folder&query=operations",
    headers: { authorization: basic() },
  });
  assert.equal(folderHits.statusCode, 200, folderHits.body);
  assert.deepEqual(folderHits.json().map((hit: { uid: string }) => hit.uid), ["operations"]);

  const secondPage = await app.inject({
    method: "GET",
    url: "/api/search?type=dash-db&limit=1&page=2",
    headers: { authorization: basic() },
  });
  assert.equal(secondPage.statusCode, 200, secondPage.body);
  assert.deepEqual(secondPage.json().map((hit: { uid: string }) => hit.uid), ["root-systems"]);

  const descending = await app.inject({
    method: "GET",
    url: "/api/search?type=dash-db&sort=alpha-desc&limit=1",
    headers: { authorization: basic() },
  });
  assert.equal(descending.statusCode, 200, descending.body);
  assert.deepEqual(descending.json().map((hit: { uid: string }) => hit.uid), ["root-systems"]);
});

test("lists legacy sort options and validates search access and limits", async (context) => {
  const { app, users } = await createSearchApp(context);
  const viewer = await users.createUser({
    login: "search-viewer",
    email: "search-viewer@example.test",
    password: "viewer-password",
    organizationId: 1,
    role: "Viewer",
  });
  const viewerHeaders = { authorization: basic(viewer.login, "viewer-password") };

  const sorting = await app.inject({ method: "GET", url: "/api/search/sorting", headers: viewerHeaders });
  assert.equal(sorting.statusCode, 200, sorting.body);
  assert.deepEqual(sorting.json(), {
    sortOptions: [
      {
        name: "alpha-asc",
        displayName: "Alphabetically (A–Z)",
        description: "Sort results in an alphabetically ascending order",
        meta: "",
      },
      {
        name: "alpha-desc",
        displayName: "Alphabetically (Z–A)",
        description: "Sort results in an alphabetically descending order",
        meta: "",
      },
    ],
  });

  const tooMany = await app.inject({ method: "GET", url: "/api/search?limit=5001", headers: viewerHeaders });
  assert.equal(tooMany.statusCode, 422);
  assert.match(tooMany.json().message, /5000/);

  const mixedDashboardIDs = await app.inject({
    method: "GET",
    url: "/api/search?dashboardIds=1&dashboardUIDs=one",
    headers: viewerHeaders,
  });
  assert.equal(mixedDashboardIDs.statusCode, 400);

  const mixedFolderIDs = await app.inject({
    method: "GET",
    url: "/api/search?folderIds=1&folderUIDs=one",
    headers: viewerHeaders,
  });
  assert.equal(mixedFolderIDs.statusCode, 400);

  const deleted = await app.inject({ method: "GET", url: "/api/search?deleted=true", headers: viewerHeaders });
  assert.equal(deleted.statusCode, 401);

  const adminDeleted = await app.inject({ method: "GET", url: "/api/search?deleted=true", headers: { authorization: basic() } });
  assert.equal(adminDeleted.statusCode, 200, adminDeleted.body);
  assert.deepEqual(adminDeleted.json(), []);

  const editOnly = await app.inject({ method: "GET", url: "/api/search?permission=Edit", headers: viewerHeaders });
  assert.equal(editOnly.statusCode, 200, editOnly.body);
  assert.deepEqual(editOnly.json(), []);

  const invalidType = await app.inject({ method: "GET", url: "/api/search?type=unknown", headers: viewerHeaders });
  assert.equal(invalidType.statusCode, 500, invalidType.body);
  assert.match(invalidType.json().message, /Search failed/);
});
