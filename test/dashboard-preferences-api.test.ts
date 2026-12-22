import assert from "node:assert/strict";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { ServiceAccountStore } from "../src/identity/service-account-store.js";
import { TeamStore } from "../src/identity/team-store.js";
import { UserStore } from "../src/identity/user-store.js";
import {
  dashboardPreferencesDefinition,
  type DashboardMinimumRefreshIntervalProvider,
} from "../src/resources/dashboard-preferences.js";
import { ResourceStore, type ResourceDefinition } from "../src/resources/resource-store.js";

const folderDefinition: ResourceDefinition = {
  group: "folder.grafana.app",
  version: "v1",
  resource: "folders",
  kind: "Folder",
};

function createConfig(): GrafanaConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "dashboard-preferences-test" },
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

function basic(login: string, password: string): string {
  return `Basic ${Buffer.from(`${login}:${password}`).toString("base64")}`;
}

async function createApp(
  context: { after(callback: () => void | Promise<void>): void },
  dashboardMinimumRefreshIntervalProvider?: DashboardMinimumRefreshIntervalProvider,
  minimumRefreshInterval?: string,
) {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const serviceAccounts = new ServiceAccountStore(database);
  const teams = new TeamStore(database);
  const resources = new ResourceStore(database);
  const config = createConfig();
  if (minimumRefreshInterval !== undefined) {
    config.dashboards = { minRefreshInterval: minimumRefreshInterval };
  }
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({
    config,
    database,
    userStore: users,
    serviceAccountStore: serviceAccounts,
    resourceStore: resources,
    teamStore: teams,
    dashboardMinimumRefreshIntervalProvider,
  });
  context.after(() => app.close());
  return { app, users, teams, resources, config };
}

const resourceRoot = "/apis/dashboard.grafana.app/v2beta1";
const preferencesCollection = `${resourceRoot}/namespaces/default/dashboardpreferences`;
const folderCollection = "/apis/folder.grafana.app/v1/namespaces/default/folders";

function preferenceBody(name: string | undefined, spec: Record<string, unknown>) {
  return {
    apiVersion: "dashboard.grafana.app/v2beta1",
    kind: "DashboardPreferences",
    metadata: name === undefined ? {} : { name },
    spec,
  };
}

async function createFolder(app: Awaited<ReturnType<typeof createApp>>["app"], name: string, title: string, parent?: string) {
  const response = await app.inject({
    method: "POST",
    url: folderCollection,
    headers: { authorization: basic("admin", "admin") },
    payload: {
      apiVersion: "folder.grafana.app/v1",
      kind: "Folder",
      metadata: {
        name,
        ...(parent ? { annotations: { "grafana.app/folder": parent } } : {}),
      },
      spec: { title },
    },
  });
  assert.equal(response.statusCode, 201, response.body);
  return response.json() as { metadata: { name: string } };
}

test("serves DashboardPreferences with tier access and visible list filtering", async (context) => {
  const { app, users, resources } = await createApp(context);
  const viewer = await users.createUser({
    login: "viewer",
    email: "viewer@example.test",
    password: "viewer-password",
    organizationId: 1,
    role: "Viewer",
  });
  const other = await users.createUser({
    login: "other",
    email: "other@example.test",
    password: "other-password",
    organizationId: 1,
    role: "Admin",
  });
  const adminHeaders = { authorization: basic("admin", "admin") };
  const viewerHeaders = { authorization: basic("viewer", "viewer-password") };
  const otherHeaders = { authorization: basic("other", "other-password") };

  const discovery = await app.inject({ method: "GET", url: `${resourceRoot}/` });
  assert.equal(discovery.statusCode, 200, discovery.body);
  assert.deepEqual(discovery.json().resources.map((item: { name: string }) => item.name), [
    "dashboards",
    "variables",
    "notebooks",
    "dashboardpreferences",
  ]);

  const ownName = `user-${viewer.uid}`;
  const ownPreference = await app.inject({
    method: "PUT",
    url: `${preferencesCollection}/${ownName}`,
    headers: viewerHeaders,
    payload: preferenceBody(ownName, { dashboard: { preload: true } }),
  });
  assert.equal(ownPreference.statusCode, 201, ownPreference.body);
  assert.equal(ownPreference.json().metadata.labels["dashboard.grafana.app/preferences-tier"], "user");

  const adminCannotReadUserTier = await app.inject({
    method: "GET",
    url: `${preferencesCollection}/${ownName}`,
    headers: adminHeaders,
  });
  assert.equal(adminCannotReadUserTier.statusCode, 403);

  const explicitOtherTier = await app.inject({
    method: "POST",
    url: preferencesCollection,
    headers: viewerHeaders,
    payload: preferenceBody(`user-${other.uid}`, { dashboard: { preload: false } }),
  });
  assert.equal(explicitOtherTier.statusCode, 403);
  const otherName = `user-${other.uid}`;
  const patchedCreate = await app.inject({
    method: "PATCH",
    url: `${preferencesCollection}/${otherName}`,
    headers: otherHeaders,
    payload: { spec: { dashboard: { preload: true } } },
  });
  assert.equal(patchedCreate.statusCode, 201, patchedCreate.body);
  assert.equal(patchedCreate.json().metadata.name, otherName);

  const orgPreference = await app.inject({
    method: "POST",
    url: preferencesCollection,
    headers: adminHeaders,
    payload: preferenceBody(undefined, {
      dashboard: { preload: false, autoRefresh: "5m", unused: true },
      unknown: true,
    }),
  });
  assert.equal(orgPreference.statusCode, 201, orgPreference.body);
  assert.equal(orgPreference.json().metadata.name, "namespace");
  assert.equal(orgPreference.json().metadata.labels["dashboard.grafana.app/preferences-tier"], "org");
  assert.deepEqual(orgPreference.json().spec, { dashboard: { preload: false, autoRefresh: "5m" } });

  const viewerReadsOrgTier = await app.inject({
    method: "GET",
    url: `${preferencesCollection}/namespace`,
    headers: viewerHeaders,
  });
  assert.equal(viewerReadsOrgTier.statusCode, 200, viewerReadsOrgTier.body);
  const viewerCannotWriteOrgTier = await app.inject({
    method: "PUT",
    url: `${preferencesCollection}/namespace`,
    headers: viewerHeaders,
    payload: preferenceBody("namespace", { dashboard: { preload: true } }),
  });
  assert.equal(viewerCannotWriteOrgTier.statusCode, 403);

  const list = await app.inject({ method: "GET", url: preferencesCollection, headers: viewerHeaders });
  assert.equal(list.statusCode, 200, list.body);
  assert.deepEqual(
    list.json().items.map((item: { metadata: { name: string } }) => item.metadata.name).sort(),
    ["namespace", ownName].sort(),
  );
  const firstPage = await app.inject({
    method: "GET",
    url: `${preferencesCollection}?limit=1`,
    headers: viewerHeaders,
  });
  assert.equal(firstPage.statusCode, 200, firstPage.body);
  assert.equal(firstPage.json().items[0].metadata.name, "namespace");
  assert.ok(firstPage.json().metadata.continue);
  const secondPage = await app.inject({
    method: "GET",
    url: `${preferencesCollection}?limit=1&continue=${encodeURIComponent(firstPage.json().metadata.continue)}`,
    headers: viewerHeaders,
  });
  assert.equal(secondPage.statusCode, 200, secondPage.body);
  assert.equal(secondPage.json().items[0].metadata.name, ownName);
  const foreignContinue = await app.inject({
    method: "GET",
    url: `${preferencesCollection}?limit=1&continue=${encodeURIComponent(firstPage.json().metadata.continue)}`,
    headers: otherHeaders,
  });
  assert.equal(foreignContinue.statusCode, 400);
  const unsupportedLabels = await app.inject({
    method: "GET",
    url: `${preferencesCollection}?labelSelector=tier%3Duser`,
    headers: viewerHeaders,
  });
  assert.equal(unsupportedLabels.statusCode, 400);
  const unsupportedFields = await app.inject({
    method: "GET",
    url: `${preferencesCollection}?fieldSelector=kind%3DDashboardPreferences`,
    headers: viewerHeaders,
  });
  assert.equal(unsupportedFields.statusCode, 400);
  const userDelete = await app.inject({
    method: "DELETE",
    url: `/api/admin/users/${other.uid}`,
    headers: adminHeaders,
  });
  assert.equal(userDelete.statusCode, 200, userDelete.body);
  assert.equal(resources.get(dashboardPreferencesDefinition, "default", otherName), null);
});

test("merges user, nested folder, and organization tiers with reset precedence", async (context) => {
  const { app, users, resources } = await createApp(context);
  const viewer = await users.createUser({
    login: "viewer",
    email: "viewer@example.test",
    password: "viewer-password",
    organizationId: 1,
    role: "Viewer",
  });
  const adminHeaders = { authorization: basic("admin", "admin") };
  const viewerHeaders = { authorization: basic("viewer", "viewer-password") };
  const parent = await createFolder(app, "parent", "Parent");
  const child = await createFolder(app, "child", "Child", parent.metadata.name);
  resources.replaceAccessGrants(folderDefinition, "default", child.metadata.name, 1, [
    { subjectKind: "user", subjectId: viewer.id, permission: 4 },
  ]);

  const orgWrite = await app.inject({
    method: "PUT",
    url: `${preferencesCollection}/namespace`,
    headers: adminHeaders,
    payload: preferenceBody("namespace", {
      dashboard: { preload: false, autoRefresh: "5m", cursorSync: "Crosshair" },
      reset: ["dashboard.timeRange"],
    }),
  });
  assert.equal(orgWrite.statusCode, 201, orgWrite.body);

  const parentName = `folder-${parent.metadata.name}`;
  const parentWrite = await app.inject({
    method: "PUT",
    url: `${preferencesCollection}/${parentName}`,
    headers: adminHeaders,
    payload: preferenceBody(parentName, {
      dashboard: { autoRefresh: "1m", cursorSync: "Tooltip" },
    }),
  });
  assert.equal(parentWrite.statusCode, 201, parentWrite.body);

  const childName = `folder-${child.metadata.name}`;
  const childWrite = await app.inject({
    method: "PUT",
    url: `${preferencesCollection}/${childName}`,
    headers: viewerHeaders,
    payload: preferenceBody(childName, {
      dashboard: { timeRange: { from: "now-6h", to: "now" } },
      reset: ["dashboard.cursorSync"],
    }),
  });
  assert.equal(childWrite.statusCode, 201, childWrite.body);

  const ownName = `user-${viewer.uid}`;
  const ownWrite = await app.inject({
    method: "PUT",
    url: `${preferencesCollection}/${ownName}`,
    headers: viewerHeaders,
    payload: preferenceBody(ownName, {
      dashboard: { preload: true },
      reset: ["dashboard.autoRefresh"],
    }),
  });
  assert.equal(ownWrite.statusCode, 201, ownWrite.body);

  const merged = await app.inject({
    method: "GET",
    url: `${preferencesCollection}/merged?folder=${child.metadata.name}`,
    headers: viewerHeaders,
  });
  assert.equal(merged.statusCode, 200, merged.body);
  assert.equal(merged.json().kind, "DashboardPreferencesMerged");
  assert.equal(merged.json().spec.dashboard.preload, true);
  assert.equal(merged.json().spec.dashboard.timeRange.from, "now-6h");
  assert.equal(merged.json().spec.dashboard.autoRefresh, undefined);
  assert.equal(merged.json().spec.dashboard.cursorSync, undefined);
  assert.deepEqual(merged.json().sources["dashboard.preload"], {
    tier: "user",
    name: ownName,
  });
  assert.deepEqual(merged.json().sources["dashboard.autoRefresh"], {
    tier: "user",
    name: ownName,
    reset: true,
  });
  assert.deepEqual(merged.json().sources["dashboard.cursorSync"], {
    tier: "folder",
    name: childName,
    reset: true,
  });
  assert.deepEqual(merged.json().sources["dashboard.timeRange"], {
    tier: "folder",
    name: childName,
  });

  const withoutUser = await app.inject({
    method: "GET",
    url: `${preferencesCollection}/merged?folder=${child.metadata.name}&includeUser=false`,
    headers: viewerHeaders,
  });
  assert.equal(withoutUser.statusCode, 200, withoutUser.body);
  assert.equal(withoutUser.json().spec.dashboard.preload, false);
  assert.equal(withoutUser.json().spec.dashboard.autoRefresh, "1m");
  assert.deepEqual(withoutUser.json().sources["dashboard.autoRefresh"], {
    tier: "folder",
    name: parentName,
  });

  const badIncludeUser = await app.inject({
    method: "GET",
    url: `${preferencesCollection}/merged?includeUser=yes`,
    headers: viewerHeaders,
  });
  assert.equal(badIncludeUser.statusCode, 400);

  const unsupportedPanels = await app.inject({
    method: "PUT",
    url: `${preferencesCollection}/namespace`,
    headers: adminHeaders,
    payload: preferenceBody("namespace", { panels: {} }),
  });
  assert.equal(unsupportedPanels.statusCode, 422);
  const duplicateReset = await app.inject({
    method: "PUT",
    url: `${preferencesCollection}/namespace`,
    headers: adminHeaders,
    payload: preferenceBody("namespace", { reset: ["dashboard.preload", "dashboard.preload"] }),
  });
  assert.equal(duplicateReset.statusCode, 422);
  const conflictingReset = await app.inject({
    method: "PUT",
    url: `${preferencesCollection}/namespace`,
    headers: adminHeaders,
    payload: preferenceBody("namespace", {
      dashboard: { preload: true },
      reset: ["dashboard.preload"],
    }),
  });
  assert.equal(conflictingReset.statusCode, 422);
  const badRefresh = await app.inject({
    method: "PUT",
    url: `${preferencesCollection}/namespace`,
    headers: adminHeaders,
    payload: preferenceBody("namespace", { dashboard: { autoRefresh: "often" } }),
  });
  assert.equal(badRefresh.statusCode, 422);

  const annotationWrite = await app.inject({
    method: "PUT",
    url: `${preferencesCollection}/${childName}`,
    headers: adminHeaders,
    payload: {
      ...preferenceBody(childName, {}),
      metadata: { name: childName, annotations: { "grafana.app/folder": child.metadata.name } },
    },
  });
  assert.equal(annotationWrite.statusCode, 400);

  const managedAnnotationWrite = await app.inject({
    method: "PUT",
    url: `${preferencesCollection}/namespace`,
    headers: adminHeaders,
    payload: {
      ...preferenceBody("namespace", {}),
      metadata: { name: "namespace", annotations: { "grafana.app/managedBy": "repo" } },
    },
  });
  assert.equal(managedAnnotationWrite.statusCode, 400);

  const folderDelete = await app.inject({
    method: "DELETE",
    url: `${folderCollection}/${child.metadata.name}`,
    headers: adminHeaders,
  });
  assert.equal(folderDelete.statusCode, 200, folderDelete.body);
  assert.equal(resources.get(dashboardPreferencesDefinition, "default", childName), null);
  const parentDelete = await app.inject({
    method: "DELETE",
    url: `/api/folders/${parent.metadata.name}`,
    headers: adminHeaders,
  });
  assert.equal(parentDelete.statusCode, 200, parentDelete.body);
  assert.equal(resources.get(dashboardPreferencesDefinition, "default", parentName), null);
});

test("clears a user's preference tier when the user leaves an organization", async (context) => {
  const { app, users, resources } = await createApp(context);
  const viewer = await users.createUser({
    login: "viewer",
    email: "viewer@example.test",
    password: "viewer-password",
    organizationId: 1,
    role: "Viewer",
  });
  const initialAdmin = users.getProfileByLoginOrEmail("admin")!;
  const organization = users.createOrganization("Secondary", initialAdmin.id);
  users.addUserToOrganization(viewer.login, organization.id, "Viewer");
  users.setUserActiveOrganization(viewer.id, organization.id);
  const name = `user-${viewer.uid}`;
  const createPreference = await app.inject({
    method: "PUT",
    url: `/apis/dashboard.grafana.app/v2beta1/namespaces/org-${organization.id}/dashboardpreferences/${name}`,
    headers: { authorization: basic(viewer.login, "viewer-password") },
    payload: preferenceBody(name, { dashboard: { preload: true } }),
  });
  assert.equal(createPreference.statusCode, 201, createPreference.body);

  users.setUserActiveOrganization(viewer.id, 1);
  const removal = await app.inject({
    method: "DELETE",
    url: `/api/orgs/${organization.id}/users/${viewer.id}`,
    headers: { authorization: basic("admin", "admin") },
  });
  assert.equal(removal.statusCode, 200, removal.body);
  assert.equal(resources.get(dashboardPreferencesDefinition, `org-${organization.id}`, name), null);
});

test("enforces the default and per-namespace minimum dashboard refresh intervals", async (context) => {
  const { app, users } = await createApp(context, {
    getMinimumRefreshInterval: (namespace) => namespace === "default" ? undefined : "1s",
  });
  const adminHeaders = { authorization: basic("admin", "admin") };
  const belowDefault = await app.inject({
    method: "PUT",
    url: `${preferencesCollection}/namespace`,
    headers: adminHeaders,
    payload: preferenceBody("namespace", { dashboard: { autoRefresh: "4s" } }),
  });
  assert.equal(belowDefault.statusCode, 422, belowDefault.body);
  assert.match(belowDefault.body, /Dashboard refresh interval is too low/u);

  const defaultMinimum = await app.inject({
    method: "PUT",
    url: `${preferencesCollection}/namespace`,
    headers: adminHeaders,
    payload: preferenceBody("namespace", {
      dashboard: { autoRefresh: "5s", autoRefreshIntervals: ["5s", "10s"] },
    }),
  });
  assert.equal(defaultMinimum.statusCode, 201, defaultMinimum.body);

  const belowIntervalsMinimum = await app.inject({
    method: "PUT",
    url: `${preferencesCollection}/namespace`,
    headers: adminHeaders,
    payload: preferenceBody("namespace", {
      dashboard: { autoRefresh: "auto", autoRefreshIntervals: ["4s"] },
    }),
  });
  assert.equal(belowIntervalsMinimum.statusCode, 422, belowIntervalsMinimum.body);

  const initialAdmin = users.getProfileByLoginOrEmail("admin")!;
  const organization = users.createOrganization("Secondary", initialAdmin.id);
  const secondaryAdmin = await users.createUser({
    login: "secondary-admin",
    email: "secondary-admin@example.test",
    password: "secondary-password",
    organizationId: organization.id,
    role: "Admin",
  });
  const secondaryNamespace = `org-${organization.id}`;
  const namespaceOverride = await app.inject({
    method: "PUT",
    url: `/apis/dashboard.grafana.app/v2beta1/namespaces/${secondaryNamespace}/dashboardpreferences/namespace`,
    headers: { authorization: basic(secondaryAdmin.login, "secondary-password") },
    payload: preferenceBody("namespace", { dashboard: { autoRefresh: "2s" } }),
  });
  assert.equal(namespaceOverride.statusCode, 201, namespaceOverride.body);
});

test("uses the default minimum when the provider fails and keeps existing durations on floor changes", async (context) => {
  let minimum: string | null = "5s";
  const { app } = await createApp(context, {
    getMinimumRefreshInterval: () => {
      if (minimum === null) {
        throw new Error("settings unavailable");
      }
      return minimum;
    },
  });
  const headers = { authorization: basic("admin", "admin") };

  const created = await app.inject({
    method: "PUT",
    url: `${preferencesCollection}/namespace`,
    headers,
    payload: preferenceBody("namespace", {
      dashboard: { autoRefresh: "5s", autoRefreshIntervals: ["5s"] },
    }),
  });
  assert.equal(created.statusCode, 201, created.body);

  minimum = "10s";
  const unchangedAfterIncrease = await app.inject({
    method: "PATCH",
    url: `${preferencesCollection}/namespace`,
    headers,
    payload: { spec: { dashboard: { autoRefresh: "5s" } } },
  });
  assert.equal(unchangedAfterIncrease.statusCode, 200, unchangedAfterIncrease.body);

  const newlySetBelowIncrease = await app.inject({
    method: "PATCH",
    url: `${preferencesCollection}/namespace`,
    headers,
    payload: { spec: { dashboard: { autoRefresh: "6s" } } },
  });
  assert.equal(newlySetBelowIncrease.statusCode, 422, newlySetBelowIncrease.body);

  minimum = "not-a-duration";
  const invalidProviderValue = await app.inject({
    method: "PATCH",
    url: `${preferencesCollection}/namespace`,
    headers,
    payload: { spec: { dashboard: { autoRefresh: "4s" } } },
  });
  assert.equal(invalidProviderValue.statusCode, 422, invalidProviderValue.body);

  minimum = null;
  const providerFailure = await app.inject({
    method: "PATCH",
    url: `${preferencesCollection}/namespace`,
    headers,
    payload: { spec: { dashboard: { autoRefresh: "4s" } } },
  });
  assert.equal(providerFailure.statusCode, 422, providerFailure.body);
  assert.match(providerFailure.body, /Dashboard refresh interval is too low/u);
});

test("reads the per-namespace minimum only for changed fixed refresh values", async (context) => {
  const namespaces: string[] = [];
  const { app } = await createApp(context, {
    getMinimumRefreshInterval: (namespace) => {
      namespaces.push(namespace);
      return "10s";
    },
  });
  const headers = { authorization: basic("admin", "admin") };

  const created = await app.inject({
    method: "PUT",
    url: `${preferencesCollection}/namespace`,
    headers,
    payload: preferenceBody("namespace", { dashboard: { autoRefresh: "auto", preload: true } }),
  });
  assert.equal(created.statusCode, 201, created.body);
  assert.deepEqual(namespaces, []);

  const disabledRefresh = await app.inject({
    method: "PATCH",
    url: `${preferencesCollection}/namespace`,
    headers,
    payload: { spec: { dashboard: { autoRefresh: "" } } },
  });
  assert.equal(disabledRefresh.statusCode, 200, disabledRefresh.body);
  assert.deepEqual(namespaces, []);

  const fixedRefresh = await app.inject({
    method: "PATCH",
    url: `${preferencesCollection}/namespace`,
    headers,
    payload: {
      spec: { dashboard: { autoRefresh: "15s", autoRefreshIntervals: ["15s", "20s"] } },
    },
  });
  assert.equal(fixedRefresh.statusCode, 200, fixedRefresh.body);
  assert.deepEqual(namespaces, ["default"]);

  const unchangedRefresh = await app.inject({
    method: "PATCH",
    url: `${preferencesCollection}/namespace`,
    headers,
    payload: { spec: { dashboard: { autoRefresh: "auto" } } },
  });
  assert.equal(unchangedRefresh.statusCode, 200, unchangedRefresh.body);
  assert.deepEqual(namespaces, ["default"]);

  const newShortInterval = await app.inject({
    method: "PATCH",
    url: `${preferencesCollection}/namespace`,
    headers,
    payload: { spec: { dashboard: { autoRefreshIntervals: ["15s", "20s", "5s"] } } },
  });
  assert.equal(newShortInterval.statusCode, 422, newShortInterval.body);
  assert.deepEqual(namespaces, ["default", "default"]);
});

test("compares calendar refresh durations using Grafana's average month and year", async (context) => {
  let minimum = "1M";
  const { app } = await createApp(context, {
    getMinimumRefreshInterval: () => minimum,
  });
  const headers = { authorization: basic("admin", "admin") };

  const belowMonth = await app.inject({
    method: "PUT",
    url: `${preferencesCollection}/namespace`,
    headers,
    payload: preferenceBody("namespace", { dashboard: { autoRefresh: "30d" } }),
  });
  assert.equal(belowMonth.statusCode, 422, belowMonth.body);

  const aboveMonth = await app.inject({
    method: "PUT",
    url: `${preferencesCollection}/namespace`,
    headers,
    payload: preferenceBody("namespace", { dashboard: { autoRefresh: "31d" } }),
  });
  assert.equal(aboveMonth.statusCode, 201, aboveMonth.body);

  minimum = "1y";
  const belowYear = await app.inject({
    method: "PATCH",
    url: `${preferencesCollection}/namespace`,
    headers,
    payload: { spec: { dashboard: { autoRefresh: "365d" } } },
  });
  assert.equal(belowYear.statusCode, 422, belowYear.body);

  const aboveYear = await app.inject({
    method: "PATCH",
    url: `${preferencesCollection}/namespace`,
    headers,
    payload: { spec: { dashboard: { autoRefresh: "366d" } } },
  });
  assert.equal(aboveYear.statusCode, 200, aboveYear.body);
});

test("accepts Grafana's zero duration when the configured minimum is zero", async (context) => {
  const { app } = await createApp(context, {
    getMinimumRefreshInterval: () => "0s",
  });
  const response = await app.inject({
    method: "PUT",
    url: `${preferencesCollection}/namespace`,
    headers: { authorization: basic("admin", "admin") },
    payload: preferenceBody("namespace", { dashboard: { autoRefresh: "0" } }),
  });
  assert.equal(response.statusCode, 201, response.body);
});

test("rejects refresh durations outside Grafana's signed duration range", async (context) => {
  const { app } = await createApp(context, {
    getMinimumRefreshInterval: () => "0s",
  });
  const response = await app.inject({
    method: "PUT",
    url: preferencesCollection + "/namespace",
    headers: { authorization: basic("admin", "admin") },
    payload: preferenceBody("namespace", { dashboard: { autoRefresh: "9999999999s" } }),
  });
  assert.equal(response.statusCode, 422, response.body);
  assert.match(response.body, /valid refresh duration/u);
});

test("uses the configured instance minimum and supports an empty minimum", async (context) => {
  const { app, config } = await createApp(context, undefined, "10s");
  const headers = { authorization: basic("admin", "admin") };
  const belowInstanceMinimum = await app.inject({
    method: "PUT",
    url: preferencesCollection + "/namespace",
    headers,
    payload: preferenceBody("namespace", { dashboard: { autoRefresh: "5s" } }),
  });
  assert.equal(belowInstanceMinimum.statusCode, 422, belowInstanceMinimum.body);

  const instanceMinimum = await app.inject({
    method: "PUT",
    url: preferencesCollection + "/namespace",
    headers,
    payload: preferenceBody("namespace", { dashboard: { autoRefresh: "10s" } }),
  });
  assert.equal(instanceMinimum.statusCode, 201, instanceMinimum.body);

  config.dashboards!.minRefreshInterval = "";
  const disabledMinimum = await app.inject({
    method: "PATCH",
    url: preferencesCollection + "/namespace",
    headers,
    payload: { spec: { dashboard: { autoRefresh: "0" } } },
  });
  assert.equal(disabledMinimum.statusCode, 200, disabledMinimum.body);
});

test("uses the instance minimum when a namespace override is invalid", async (context) => {
  const { app } = await createApp(context, {
    getMinimumRefreshInterval: () => "invalid",
  }, "10s");
  const headers = { authorization: basic("admin", "admin") };

  const belowFallback = await app.inject({
    method: "PUT",
    url: preferencesCollection + "/namespace",
    headers,
    payload: preferenceBody("namespace", { dashboard: { autoRefresh: "5s" } }),
  });
  assert.equal(belowFallback.statusCode, 422, belowFallback.body);

  const fallbackMinimum = await app.inject({
    method: "PUT",
    url: preferencesCollection + "/namespace",
    headers,
    payload: preferenceBody("namespace", { dashboard: { autoRefresh: "10s" } }),
  });
  assert.equal(fallbackMinimum.statusCode, 201, fallbackMinimum.body);
});
