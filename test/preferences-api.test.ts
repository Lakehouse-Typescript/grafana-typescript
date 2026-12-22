import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { ServiceAccountStore } from "../src/identity/service-account-store.js";
import { TeamStore } from "../src/identity/team-store.js";
import { UserStore } from "../src/identity/user-store.js";
import { ResourceStore } from "../src/resources/resource-store.js";
import { dashboardDefinition } from "../src/resources/routes.js";

function createConfig(): GrafanaConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "preferences-test" },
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
    preferences: {
      defaults: {
        theme: "dark",
        timezone: "browser",
        weekStart: "monday",
        language: "en-US",
        homeURL: "/dashboards",
      },
    },
    healthCacheMs: 5_000,
  };
}

function basic(login: string, password: string): string {
  return `Basic ${Buffer.from(`${login}:${password}`).toString("base64")}`;
}

async function createApp(
  context: { after(callback: () => void | Promise<void>): void },
  config = createConfig(),
) {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const serviceAccounts = new ServiceAccountStore(database);
  const teams = new TeamStore(database);
  const resources = new ResourceStore(database);
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({
    config,
    database,
    userStore: users,
    serviceAccountStore: serviceAccounts,
    resourceStore: resources,
    teamStore: teams,
  });
  context.after(() => app.close());
  return { app, users, teams, resources, serviceAccounts };
}

test("serves preferences in both native versions with owner-based permissions", async (context) => {
  const { app, users, teams } = await createApp(context);
  const viewer = await users.createUser({
    login: "viewer",
    email: "viewer@example.test",
    password: "viewer-password",
    organizationId: 1,
    role: "Viewer",
  });
  const teamAdmin = await users.createUser({
    login: "team-admin",
    email: "team-admin@example.test",
    password: "team-admin-password",
    organizationId: 1,
    role: "Viewer",
  });
  const team = teams.createTeam(1, { title: "Platform" });
  teams.addMember(1, team.uid, viewer.id, "member");
  teams.addMember(1, team.uid, teamAdmin.id, "admin");

  const adminHeaders = { authorization: basic("admin", "admin") };
  const viewerHeaders = { authorization: basic("viewer", "viewer-password") };
  const teamAdminHeaders = { authorization: basic("team-admin", "team-admin-password") };
  const alphaRoot = "/apis/preferences.grafana.app/v1alpha1";
  const v1Root = "/apis/preferences.grafana.app/v1";
  const alphaCollection = `${alphaRoot}/namespaces/default/preferences`;
  const v1Collection = `${v1Root}/namespaces/default/preferences`;

  for (const root of [alphaRoot, v1Root]) {
    const discovery = await app.inject({ method: "GET", url: `${root}/` });
    assert.equal(discovery.statusCode, 200, discovery.body);
    assert.deepEqual(discovery.json().resources.map((item: { name: string }) => item.name), ["preferences"]);
  }

  const viewerOwn = await app.inject({
    method: "PUT",
    url: `${v1Collection}/user-${viewer.uid}`,
    headers: viewerHeaders,
    payload: {
      apiVersion: "preferences.grafana.app/v1",
      kind: "Preferences",
      metadata: { name: `user-${viewer.uid}` },
      spec: { theme: "system" },
    },
  });
  assert.equal(viewerOwn.statusCode, 201, viewerOwn.body);
  assert.equal(viewerOwn.json().spec.theme, "system");

  const adminCannotReadViewer = await app.inject({
    method: "GET",
    url: `${v1Collection}/user-${viewer.uid}`,
    headers: adminHeaders,
  });
  assert.equal(adminCannotReadViewer.statusCode, 403);

  const viewerCannotWriteOrg = await app.inject({
    method: "PUT",
    url: `${v1Collection}/namespace`,
    headers: viewerHeaders,
    payload: {
      apiVersion: "preferences.grafana.app/v1",
      kind: "Preferences",
      metadata: { name: "namespace" },
      spec: { theme: "light" },
    },
  });
  assert.equal(viewerCannotWriteOrg.statusCode, 403);

  const orgPreferences = await app.inject({
    method: "PUT",
    url: `${v1Collection}/namespace`,
    headers: adminHeaders,
    payload: {
      apiVersion: "preferences.grafana.app/v1",
      kind: "Preferences",
      metadata: { name: "namespace" },
      spec: { theme: "light", timezone: "Europe/Berlin" },
    },
  });
  assert.equal(orgPreferences.statusCode, 201, orgPreferences.body);

  const teamPreferences = await app.inject({
    method: "PUT",
    url: `${alphaCollection}/team-${team.uid}`,
    headers: teamAdminHeaders,
    payload: {
      apiVersion: "preferences.grafana.app/v1alpha1",
      kind: "Preferences",
      metadata: { name: `team-${team.uid}` },
      spec: { timezone: "utc", queryHistory: { homeTab: "starred" } },
    },
  });
  assert.equal(teamPreferences.statusCode, 201, teamPreferences.body);
  const longUidTeam = teams.createTeam(1, { title: "Long UID Team" }, { name: "x".repeat(40) });
  const longUidPreference = await app.inject({
    method: "PUT",
    url: `${v1Collection}/team-${longUidTeam.uid}`,
    headers: adminHeaders,
    payload: {
      apiVersion: "preferences.grafana.app/v1",
      kind: "Preferences",
      metadata: { name: `team-${longUidTeam.uid}` },
      spec: { theme: "light" },
    },
  });
  assert.equal(longUidPreference.statusCode, 201, longUidPreference.body);

  const viewerCannotWriteTeam = await app.inject({
    method: "PATCH",
    url: `${v1Collection}/team-${team.uid}`,
    headers: viewerHeaders,
    payload: { spec: { theme: "light" } },
  });
  assert.equal(viewerCannotWriteTeam.statusCode, 403);

  const list = await app.inject({ method: "GET", url: v1Collection, headers: viewerHeaders });
  assert.equal(list.statusCode, 200, list.body);
  assert.deepEqual(list.json().items.map((item: { metadata: { name: string } }) => item.metadata.name), [
    `user-${viewer.uid}`,
    `team-${team.uid}`,
    "namespace",
  ]);

  const merged = await app.inject({ method: "GET", url: `${v1Collection}/merged`, headers: viewerHeaders });
  assert.equal(merged.statusCode, 200, merged.body);
  assert.equal(merged.json().spec.theme, "system");
  assert.equal(merged.json().spec.timezone, "utc");
  assert.equal(merged.json().spec.weekStart, "monday");
  assert.equal(merged.json().spec.language, "en-US");
  assert.equal(merged.json().spec.queryHistory.homeTab, "starred");
  assert.equal(merged.json().metadata.annotations["preferences.grafana.app/source"],
    `user-${viewer.uid},team-${team.uid},namespace`);

  const selectedOrganization = await app.inject({
    method: "GET",
    url: `${v1Collection}?fieldSelector=metadata.name%3Dnamespace`,
    headers: viewerHeaders,
  });
  assert.equal(selectedOrganization.statusCode, 200, selectedOrganization.body);
  assert.deepEqual(selectedOrganization.json().items.map((item: { metadata: { name: string } }) => item.metadata.name), ["namespace"]);
  const unsupportedLabels = await app.inject({
    method: "GET",
    url: `${v1Collection}?labelSelector=team%3Dplatform`,
    headers: viewerHeaders,
  });
  assert.equal(unsupportedLabels.statusCode, 400);
  const unsupportedContinue = await app.inject({
    method: "GET",
    url: `${v1Collection}?continue=next-page`,
    headers: viewerHeaders,
  });
  assert.equal(unsupportedContinue.statusCode, 400);

  const globalHome = await app.inject({
    method: "PATCH",
    url: `${v1Collection}/user-${viewer.uid}`,
    headers: viewerHeaders,
    payload: { spec: { homeDashboardUID: "global-home" } },
  });
  assert.equal(globalHome.statusCode, 200, globalHome.body);
  const globalHomeMerged = await app.inject({ method: "GET", url: `${v1Collection}/merged`, headers: viewerHeaders });
  assert.equal(globalHomeMerged.json().spec.homeURL, "/dashboards");
  assert.equal(globalHomeMerged.json().spec.homeDashboardUID, undefined);

  const readThroughAlpha = await app.inject({
    method: "GET",
    url: `${alphaCollection}/namespace`,
    headers: adminHeaders,
  });
  assert.equal(readThroughAlpha.statusCode, 200, readThroughAlpha.body);
  assert.equal(readThroughAlpha.json().apiVersion, "preferences.grafana.app/v1alpha1");

  const mergedThroughAlpha = await app.inject({
    method: "GET",
    url: `${alphaCollection}/merged`,
    headers: viewerHeaders,
  });
  assert.equal(mergedThroughAlpha.statusCode, 200, mergedThroughAlpha.body);
  assert.equal(mergedThroughAlpha.json().apiVersion, "preferences.grafana.app/v1");

  const invalidTimezone = await app.inject({
    method: "PATCH",
    url: `${v1Collection}/user-${viewer.uid}`,
    headers: viewerHeaders,
    payload: { spec: { timezone: "Mars/Olympus" } },
  });
  assert.equal(invalidTimezone.statusCode, 422);
  const serverOnlyHomeURL = await app.inject({
    method: "PATCH",
    url: `${v1Collection}/user-${viewer.uid}`,
    headers: viewerHeaders,
    payload: { spec: { homeURL: "/admin" } },
  });
  assert.equal(serverOnlyHomeURL.statusCode, 422);

  const deleted = await app.inject({
    method: "DELETE",
    url: `${v1Collection}/user-${viewer.uid}`,
    headers: viewerHeaders,
  });
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.equal(deleted.json().status, "Success");
  const missingAfterDelete = await app.inject({
    method: "GET",
    url: `${v1Collection}/user-${viewer.uid}`,
    headers: viewerHeaders,
  });
  assert.equal(missingAfterDelete.statusCode, 404);

  const deniedCreate = await app.inject({
    method: "POST",
    url: v1Collection,
    headers: adminHeaders,
    payload: {
      apiVersion: "preferences.grafana.app/v1",
      kind: "Preferences",
      metadata: { name: "namespace" },
      spec: {},
    },
  });
  assert.equal(deniedCreate.statusCode, 403);
});

test("keeps legacy user, organization, and team preference routes on shared resources", async (context) => {
  const { app, users, teams, resources } = await createApp(context);
  const viewer = await users.createUser({
    login: "viewer",
    email: "viewer@example.test",
    password: "viewer-password",
    organizationId: 1,
    role: "Viewer",
  });
  const team = teams.createTeam(1, { title: "Operations" });
  teams.addMember(1, team.uid, viewer.id, "member");
  resources.saveClassicDashboardSnapshot("default", "home-view", 1, { title: "Home" }, 812);

  const adminHeaders = { authorization: basic("admin", "admin") };
  const viewerHeaders = { authorization: basic("viewer", "viewer-password") };
  const userPut = await app.inject({
    method: "PUT",
    url: "/api/user/preferences/",
    headers: { ...viewerHeaders, "content-type": "application/json" },
    payload: {
      theme: "light",
      timezone: "utc",
      weekStart: "monday",
      homeDashboardId: 812,
      language: "en-GB",
      queryHistory: { homeTab: "query" },
    },
  });
  assert.equal(userPut.statusCode, 200, userPut.body);

  const legacyRead = await app.inject({ method: "GET", url: "/api/user/preferences", headers: viewerHeaders });
  assert.equal(legacyRead.statusCode, 200, legacyRead.body);
  assert.equal(legacyRead.json().homeDashboardUID, "home-view");
  assert.equal(legacyRead.json().theme, "light");

  const legacyPatch = await app.inject({
    method: "PATCH",
    url: "/api/user/preferences",
    headers: { ...viewerHeaders, "content-type": "application/json" },
    payload: { navbar: { bookmarkUrls: ["/dashboards", "/explore"] } },
  });
  assert.equal(legacyPatch.statusCode, 200, legacyPatch.body);
  const nativeRead = await app.inject({
    method: "GET",
    url: `/apis/preferences.grafana.app/v1/namespaces/default/preferences/user-${viewer.uid}`,
    headers: viewerHeaders,
  });
  assert.equal(nativeRead.statusCode, 200, nativeRead.body);
  assert.deepEqual(nativeRead.json().spec.navbar.bookmarkUrls, ["/dashboards", "/explore"]);
  assert.equal(nativeRead.json().spec.theme, "light");

  const orgReadAsViewer = await app.inject({ method: "GET", url: "/api/org/preferences", headers: viewerHeaders });
  assert.equal(orgReadAsViewer.statusCode, 200, orgReadAsViewer.body);
  const orgWriteAsViewer = await app.inject({
    method: "PUT",
    url: "/api/org/preferences",
    headers: viewerHeaders,
    payload: { theme: "dark" },
  });
  assert.equal(orgWriteAsViewer.statusCode, 403);
  const orgWriteAsAdmin = await app.inject({
    method: "PUT",
    url: "/api/org/preferences",
    headers: adminHeaders,
    payload: { theme: "dark", timezone: "Europe/Berlin" },
  });
  assert.equal(orgWriteAsAdmin.statusCode, 200, orgWriteAsAdmin.body);
  const badLegacyTimezone = await app.inject({
    method: "PATCH",
    url: "/api/user/preferences",
    headers: viewerHeaders,
    payload: { timezone: "Mars/Olympus" },
  });
  assert.equal(badLegacyTimezone.statusCode, 422);

  const teamReadAsMember = await app.inject({
    method: "GET",
    url: `/api/teams/${team.id}/preferences`,
    headers: viewerHeaders,
  });
  assert.equal(teamReadAsMember.statusCode, 200, teamReadAsMember.body);
  const teamWriteAsMember = await app.inject({
    method: "PUT",
    url: `/api/teams/${team.id}/preferences`,
    headers: viewerHeaders,
    payload: { theme: "dark" },
  });
  assert.equal(teamWriteAsMember.statusCode, 403);
  const teamWriteAsOrgAdmin = await app.inject({
    method: "PUT",
    url: `/api/teams/${team.id}/preferences`,
    headers: adminHeaders,
    payload: { theme: "dark" },
  });
  assert.equal(teamWriteAsOrgAdmin.statusCode, 200, teamWriteAsOrgAdmin.body);

  const badTeamId = await app.inject({
    method: "GET",
    url: "/api/teams/not-a-number/preferences",
    headers: adminHeaders,
  });
  assert.equal(badTeamId.statusCode, 400);
});

test("redirects to merged home preferences and falls back for missing dashboard UIDs", async (context) => {
  const { app, users, resources } = await createApp(context);
  const viewer = await users.createUser({
    login: "home-viewer",
    email: "home-viewer@example.test",
    password: "home-viewer-password",
    organizationId: 1,
    role: "Viewer",
  });
  const viewerHeaders = { authorization: basic("home-viewer", "home-viewer-password") };

  const unauthenticated = await app.inject({ method: "GET", url: "/api/dashboards/home" });
  assert.equal(unauthenticated.statusCode, 401);

  const invalidCredentials = await app.inject({
    method: "GET",
    url: "/api/dashboards/home",
    headers: { authorization: basic("unknown", "invalid-password") },
  });
  assert.equal(invalidCredentials.statusCode, 401);

  const configuredURL = await app.inject({
    method: "GET",
    url: "/api/dashboards/home",
    headers: viewerHeaders,
  });
  assert.equal(configuredURL.statusCode, 200, configuredURL.body);
  assert.deepEqual(configuredURL.json(), { redirectUri: "/dashboards" });

  resources.replace(dashboardDefinition, "default", "custom-home", {
    apiVersion: "dashboard.grafana.app/v2",
    kind: "Dashboard",
    metadata: { name: "custom-home" },
    spec: { title: "Custom Home" },
  });
  const setHomeDashboard = await app.inject({
    method: "PUT",
    url: `/apis/preferences.grafana.app/v1/namespaces/default/preferences/user-${viewer.uid}`,
    headers: viewerHeaders,
    payload: {
      apiVersion: "preferences.grafana.app/v1",
      kind: "Preferences",
      metadata: { name: `user-${viewer.uid}` },
      spec: { homeDashboardUID: "custom-home" },
    },
  });
  assert.equal(setHomeDashboard.statusCode, 201, setHomeDashboard.body);

  const configuredDashboard = await app.inject({
    method: "GET",
    url: "/api/dashboards/home",
    headers: viewerHeaders,
  });
  assert.equal(configuredDashboard.statusCode, 200, configuredDashboard.body);
  assert.deepEqual(configuredDashboard.json(), { redirectUri: "/d/custom-home/custom-home" });

  const missingDashboardPreference = await app.inject({
    method: "PATCH",
    url: `/apis/preferences.grafana.app/v1/namespaces/default/preferences/user-${viewer.uid}`,
    headers: viewerHeaders,
    payload: { spec: { homeDashboardUID: "missing-home" } },
  });
  assert.equal(missingDashboardPreference.statusCode, 200, missingDashboardPreference.body);
  const unavailableDashboard = await app.inject({
    method: "GET",
    url: "/api/dashboards/home",
    headers: viewerHeaders,
  });
  assert.equal(unavailableDashboard.statusCode, 404, unavailableDashboard.body);
});

test("loads configured classic and Kubernetes home dashboard files", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "grafana-typescript-home-dashboard-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const homeDashboardPath = join(directory, "home.json");
  const config = createConfig();
  config.preferences!.defaults!.homeURL = "";
  config.preferences!.defaults!.homeDashboardUID = "missing-home";
  config.dashboards = { defaultHomeDashboardPath: homeDashboardPath };
  const { app, users } = await createApp(context, config);
  const viewer = await users.createUser({
    login: "file-home-viewer",
    email: "file-home-viewer@example.test",
    password: "file-home-viewer-password",
    organizationId: 1,
    role: "Viewer",
  });
  const viewerHeaders = { authorization: basic("file-home-viewer", "file-home-viewer-password") };

  const classicDashboard = { title: "File Home", uid: "file-home", panels: [] };
  await writeFile(homeDashboardPath, JSON.stringify(classicDashboard));
  const classicResponse = await app.inject({
    method: "GET",
    url: "/api/dashboards/home",
    headers: viewerHeaders,
  });
  assert.equal(classicResponse.statusCode, 200, classicResponse.body);
  assert.deepEqual(classicResponse.json(), {
    meta: { canEdit: false, folderTitle: "General" },
    dashboard: classicDashboard,
  });
  const adminClassicResponse = await app.inject({
    method: "GET",
    url: "/api/dashboards/home",
    headers: { authorization: basic("admin", "admin") },
  });
  assert.equal(adminClassicResponse.statusCode, 200, adminClassicResponse.body);
  assert.equal(adminClassicResponse.json().meta.canEdit, true);

  const nativeDashboard = {
    apiVersion: "dashboard.grafana.app/v2",
    kind: "Dashboard",
    metadata: { name: "file-home" },
    spec: { title: "File Home" },
  };
  await writeFile(homeDashboardPath, JSON.stringify(nativeDashboard));
  const nativeResponse = await app.inject({
    method: "GET",
    url: "/api/dashboards/home",
    headers: viewerHeaders,
  });
  assert.equal(nativeResponse.statusCode, 200, nativeResponse.body);
  assert.deepEqual(nativeResponse.json(), {
    ...nativeDashboard,
    access: {
      canSave: false,
      canShare: false,
      canStar: false,
      canEdit: false,
      canDelete: false,
      canAdmin: false,
    },
  });
  const slashVersionDashboard = {
    ...nativeDashboard,
    apiVersion: "dashboard.grafana.app/v2/compatibility",
  };
  await writeFile(homeDashboardPath, JSON.stringify(slashVersionDashboard));
  const slashVersionResponse = await app.inject({
    method: "GET",
    url: "/api/dashboards/home",
    headers: viewerHeaders,
  });
  assert.equal(slashVersionResponse.statusCode, 200, slashVersionResponse.body);
  assert.deepEqual(slashVersionResponse.json(), {
    ...slashVersionDashboard,
    access: {
      canSave: false,
      canShare: false,
      canStar: false,
      canEdit: false,
      canDelete: false,
      canAdmin: false,
    },
  });

  await writeFile(homeDashboardPath, "{");
  const malformedFile = await app.inject({
    method: "GET",
    url: "/api/dashboards/home",
    headers: viewerHeaders,
  });
  assert.equal(malformedFile.statusCode, 500, malformedFile.body);
  await rm(homeDashboardPath);
  const missingFile = await app.inject({
    method: "GET",
    url: "/api/dashboards/home",
    headers: viewerHeaders,
  });
  assert.equal(missingFile.statusCode, 500, missingFile.body);
});

test("limits merged service-account views to organization preferences", async (context) => {
  const { app, users, serviceAccounts } = await createApp(context);
  const created = serviceAccounts.create(1, "Dashboard renderer", "Viewer");
  const token = serviceAccounts.createToken(created.id, 1, "renderer-token");
  const adminHeaders = { authorization: basic("admin", "admin") };
  const serviceHeaders = { authorization: `Bearer ${token.key}` };
  const collection = "/apis/preferences.grafana.app/v1/namespaces/default/preferences";
  const user = await users.authenticate("admin", "admin");
  assert.ok(user);

  const userPreferences = await app.inject({
    method: "PUT",
    url: `${collection}/user-${user.uid}`,
    headers: adminHeaders,
    payload: {
      apiVersion: "preferences.grafana.app/v1",
      kind: "Preferences",
      metadata: { name: `user-${user.uid}` },
      spec: { theme: "light" },
    },
  });
  assert.equal(userPreferences.statusCode, 201, userPreferences.body);
  const organizationPreferences = await app.inject({
    method: "PUT",
    url: `${collection}/namespace`,
    headers: adminHeaders,
    payload: {
      apiVersion: "preferences.grafana.app/v1",
      kind: "Preferences",
      metadata: { name: "namespace" },
      spec: { timezone: "utc" },
    },
  });
  assert.equal(organizationPreferences.statusCode, 201, organizationPreferences.body);

  const list = await app.inject({ method: "GET", url: collection, headers: serviceHeaders });
  assert.equal(list.statusCode, 200, list.body);
  assert.deepEqual(list.json().items.map((item: { metadata: { name: string } }) => item.metadata.name), ["namespace"]);
  const merged = await app.inject({ method: "GET", url: `${collection}/merged`, headers: serviceHeaders });
  assert.equal(merged.statusCode, 200, merged.body);
  assert.equal(merged.json().spec.theme, "dark");
  assert.equal(merged.json().spec.timezone, "utc");
});
