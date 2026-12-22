import assert from "node:assert/strict";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { ServiceAccountStore } from "../src/identity/service-account-store.js";
import { TeamStore } from "../src/identity/team-store.js";
import { UserStore } from "../src/identity/user-store.js";
import { dashboardDefinition, folderDefinition } from "../src/resources/routes.js";
import { ResourceStore, type ResourceDefinition } from "../src/resources/resource-store.js";
import { playlistDefinition } from "../src/resources/playlists.js";
import { notebookDefinition, variableV2Definition } from "../src/resources/dashboard-kinds.js";
import type { GlobalHybridSearchProvider, GlobalHybridSearchQuery } from "../src/resources/search.js";

function createConfig(search: GrafanaConfig["search"] = { globalSearchEnabled: true }): GrafanaConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "global-search-test" },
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
    search,
    healthCacheMs: 5_000,
  };
}

function basic(login = "admin", password = "admin"): string {
  return `Basic ${Buffer.from(`${login}:${password}`).toString("base64")}`;
}

async function createSearchApp(
  context: { after(callback: () => void | Promise<void>): void },
  options: {
    search?: GrafanaConfig["search"];
    globalHybridSearchProvider?: GlobalHybridSearchProvider;
  } = {},
) {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const serviceAccounts = new ServiceAccountStore(database);
  const teams = new TeamStore(database);
  const resources = new ResourceStore(database);
  const config = createConfig(options.search ?? { globalSearchEnabled: true });
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({
    config,
    database,
    userStore: users,
    serviceAccountStore: serviceAccounts,
    teamStore: teams,
    resourceStore: resources,
    ...(options.globalHybridSearchProvider ? { globalHybridSearchProvider: options.globalHybridSearchProvider } : {}),
  });
  context.after(() => app.close());
  return { app, resources };
}

function createResource(
  definition: ResourceDefinition,
  name: string,
  spec: Record<string, unknown>,
  annotations: Record<string, string> = {},
  labels: Record<string, string> = {},
  ownerReferences: Array<Record<string, unknown>> = [],
) {
  return {
    apiVersion: `${definition.group}/${definition.version}`,
    kind: definition.kind,
    metadata: {
      name,
      annotations,
      labels,
      ...(ownerReferences.length > 0 ? { ownerReferences } : {}),
    },
    spec,
  };
}

const globalSearchPath = "/apis/search.grafana.app/v0alpha1/namespaces/default/global/search";
const searchQuery = {
  apiVersion: "search.grafana.app/v0alpha1",
  kind: "SearchQuery",
  where: {
    and: [
      { text: { value: "production", fields: ["title"] } },
      { filter: { field: "groupResource", operator: "In", values: ["dashboard.grafana.app/dashboards"] } },
    ],
  },
  fields: ["title", "folder", "tags"],
  facets: ["groupResource", "createdBy"],
  sort: [{ field: "name", direction: "asc" }],
  limit: 1,
  access: ["update", "delete", "set_permissions"],
};

test("searches dashboard, folder, and playlist resources with global query contracts", async (context) => {
  const { app, resources } = await createSearchApp(context);
  const folder = resources.create(folderDefinition, "default", createResource(
    folderDefinition,
    "team-folder",
    { title: "Team Folder" },
  ));
  resources.create(dashboardDefinition, "default", createResource(
    dashboardDefinition,
    "prod-dashboard-a",
    { title: "Production North", tags: ["prod", "ops"] },
    { "grafana.app/folder": folder.metadata.name, "grafana.app/createdBy": "user:admin" },
    { visibility: "team" },
  ));
  resources.create(dashboardDefinition, "default", createResource(
    dashboardDefinition,
    "prod-dashboard-b",
    { title: "Production South", tags: ["prod"] },
    { "grafana.app/folder": folder.metadata.name, "grafana.app/createdBy": "user:admin" },
  ));
  resources.create(playlistDefinition, "default", createResource(
    playlistDefinition,
    "production-playlist",
    { title: "Production playlist", interval: "5m", items: [] },
  ));

  const first = await app.inject({
    method: "POST",
    url: globalSearchPath,
    headers: { authorization: basic() },
    payload: searchQuery,
  });
  assert.equal(first.statusCode, 200, first.body);
  const response = first.json();
  assert.equal(response.kind, "GlobalSearchResults");
  assert.equal(response.metadata.totalHits, 2);
  assert.equal(response.items[0].resource.name, "prod-dashboard-a");
  assert.deepEqual(response.items[0].fields, {
    title: "Production North",
    folder: "team-folder",
    tags: ["prod", "ops"],
  });
  assert.equal(response.items[0].score, 1);
  assert.deepEqual(response.items[0].access, { update: true, delete: true, set_permissions: true });
  assert.deepEqual(response.folderPaths["team-folder"], [{ name: "team-folder", title: "Team Folder" }]);
  assert.deepEqual(response.facets.groupResource, [
    { value: "dashboard.grafana.app/dashboards", count: 2 },
    { value: "dashboard.grafana.app/notebooks", count: 0 },
    { value: "dashboard.grafana.app/variables", count: 0 },
    { value: "folder.grafana.app/folders", count: 0 },
    { value: "playlist.grafana.app/playlists", count: 0 },
  ]);
  assert.deepEqual(response.facets.createdBy, [{ value: "user:admin", count: 2 }]);

  const scalarAll = await app.inject({
    method: "POST",
    url: globalSearchPath,
    headers: { authorization: basic() },
    payload: {
      ...searchQuery,
      where: { filter: { field: "name", operator: "All", values: ["prod-dashboard-a"] } },
    },
  });
  assert.equal(scalarAll.statusCode, 200, scalarAll.body);
  assert.equal(scalarAll.json().metadata.totalHits, 1);

  const second = await app.inject({
    method: "POST",
    url: globalSearchPath,
    headers: { authorization: basic() },
    payload: { ...searchQuery, continue: response.metadata.continue },
  });
  assert.equal(second.statusCode, 200, second.body);
  assert.equal(second.json().items[0].resource.name, "prod-dashboard-b");

  resources.create(notebookDefinition, "default", createResource(
    notebookDefinition,
    "production-notebook",
    {
      title: "Production notes",
      tags: ["prod"],
      timeSettings: { from: "now-1h", to: "now" },
      elements: {
        intro: { kind: "Cell", spec: { content: { kind: "Markdown", spec: { text: "Production notes" } } } },
      },
      layout: {
        kind: "NotebookLayout",
        spec: {
          cells: [{
            kind: "NotebookLayoutItem",
            spec: { element: { kind: "ElementReference", name: "intro" }, source: "user" },
          }],
        },
      },
    },
  ));
  resources.create(variableV2Definition, "default", createResource(
    variableV2Definition,
    "production-stage",
    { kind: "CustomVariable", spec: { name: "production-stage", current: { text: "stage", value: "stage" }, options: [] } },
  ));
  const dashboardKinds = await app.inject({
    method: "POST",
    url: globalSearchPath,
    headers: { authorization: basic() },
    payload: {
      ...searchQuery,
      where: {
        and: [
          { text: { value: "production", fields: ["title"] } },
          {
            filter: {
              field: "groupResource",
              operator: "In",
              values: ["dashboard.grafana.app/notebooks", "dashboard.grafana.app/variables"],
            },
          },
        ],
      },
      fields: ["title"],
      facets: ["groupResource"],
      limit: 10,
    },
  });
  assert.equal(dashboardKinds.statusCode, 200, dashboardKinds.body);
  assert.deepEqual(dashboardKinds.json().items.map((item: { resource: { resource: string }; fields: { title: string } }) => [
    item.resource.resource,
    item.fields.title,
  ]), [
    ["notebooks", "Production notes"],
    ["variables", "production-stage"],
  ]);
  assert.deepEqual(dashboardKinds.json().facets.groupResource, [
    { value: "dashboard.grafana.app/notebooks", count: 1 },
    { value: "dashboard.grafana.app/variables", count: 1 },
    { value: "dashboard.grafana.app/dashboards", count: 0 },
    { value: "folder.grafana.app/folders", count: 0 },
    { value: "playlist.grafana.app/playlists", count: 0 },
  ]);

  resources.create(dashboardDefinition, "default", createResource(
    dashboardDefinition,
    "prod-dashboard-c",
    { title: "Production East", tags: ["prod"] },
    { "grafana.app/folder": folder.metadata.name },
  ));
  const stale = await app.inject({
    method: "POST",
    url: globalSearchPath,
    headers: { authorization: basic() },
    payload: { ...searchQuery, continue: response.metadata.continue },
  });
  assert.equal(stale.statusCode, 410, stale.body);
});

test("filters global results by folder tree and labels", async (context) => {
  const { app, resources } = await createSearchApp(context);
  resources.create(folderDefinition, "default", createResource(folderDefinition, "team", { title: "Team" }));
  resources.create(folderDefinition, "default", createResource(
    folderDefinition,
    "nested-team",
    { title: "Nested Team" },
    { "grafana.app/folder": "team" },
  ));
  resources.create(dashboardDefinition, "default", createResource(
    dashboardDefinition,
    "nested-dashboard",
    { title: "Nested Dashboard", tags: ["ops"] },
    { "grafana.app/folder": "nested-team" },
    { visibility: "team" },
  ));
  resources.create(dashboardDefinition, "default", createResource(
    dashboardDefinition,
    "outside-dashboard",
    { title: "Outside Dashboard" },
  ));

  const response = await app.inject({
    method: "POST",
    url: globalSearchPath,
    headers: { authorization: basic() },
    payload: {
      apiVersion: "search.grafana.app/v0alpha1",
      kind: "SearchQuery",
      where: { filter: { field: "folderTree", operator: "In", values: ["team"] } },
      labelSelector: { matchLabels: { visibility: "team" } },
      fields: ["title", "folder"],
    },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json().items.map((item: { resource: { name: string } }) => item.resource.name), ["nested-dashboard"]);
});

test("searches manager fields from canonical annotations and includes upstream migration cases", async (context) => {
  const { app, resources } = await createSearchApp(context);
  resources.create(dashboardDefinition, "default", createResource(
    dashboardDefinition,
    "managed-dashboard",
    { title: "Managed dashboard" },
    {
      "grafana.app/managedBy": "repo",
      "grafana.app/managerId": "team-repo",
      "grafana.app/managerAllowsEdits": "true",
    },
  ));
  resources.create(dashboardDefinition, "default", createResource(
    dashboardDefinition,
    "unmanaged-dashboard",
    { title: "Unmanaged dashboard" },
    {
      "grafana.app/managedBy": "repo",
      "grafana.app/managerAllowsEdits": "true",
    },
  ));
  resources.create(dashboardDefinition, "default", createResource(
    dashboardDefinition,
    "legacy-repo-dashboard",
    { title: "Legacy repo dashboard" },
    { "grafana.app/repoName": "legacy-repo" },
  ));
  resources.create(dashboardDefinition, "default", createResource(
    dashboardDefinition,
    "classic-dashboard",
    { title: "Classic dashboard" },
    { "grafana.app/managedBy": "classic-api-provisioning" },
  ));
  resources.create(dashboardDefinition, "default", createResource(
    dashboardDefinition,
    "noncanonical-dashboard",
    { title: "Noncanonical dashboard" },
    {
      "grafana.app/managerKind": "repo",
      "grafana.app/managerID": "old-spelling",
      "grafana.app/managerAllowEdits": "true",
    },
  ));

  const response = await app.inject({
    method: "POST",
    url: globalSearchPath,
    headers: { authorization: basic() },
    payload: {
      apiVersion: "search.grafana.app/v0alpha1",
      kind: "SearchQuery",
      fields: ["manager.kind", "manager.id", "manager.allowEdits"],
      facets: ["managedBy"],
      sort: [{ field: "name", direction: "asc" }],
    },
  });
  assert.equal(response.statusCode, 200, response.body);
  const result = response.json();
  assert.deepEqual(result.items.map((item: { resource: { name: string }; fields?: Record<string, unknown> }) => [
    item.resource.name,
    item.fields,
  ]), [
    ["classic-dashboard", { "manager.kind": "classic-api-provisioning", "manager.allowEdits": false }],
    ["legacy-repo-dashboard", { "manager.kind": "repo", "manager.id": "legacy-repo", "manager.allowEdits": false }],
    ["managed-dashboard", { "manager.kind": "repo", "manager.id": "team-repo", "manager.allowEdits": true }],
    ["noncanonical-dashboard", undefined],
    ["unmanaged-dashboard", undefined],
  ]);
  assert.deepEqual(result.facets.managedBy, [
    { value: "classic-api-provisioning:", count: 1 },
    { value: "repo:legacy-repo", count: 1 },
    { value: "repo:team-repo", count: 1 },
  ]);

  const filtered = await app.inject({
    method: "POST",
    url: globalSearchPath,
    headers: { authorization: basic() },
    payload: {
      apiVersion: "search.grafana.app/v0alpha1",
      kind: "SearchQuery",
      where: { filter: { field: "manager.id", operator: "In", values: ["team-repo"] } },
      fields: ["manager.kind", "manager.id"],
    },
  });
  assert.equal(filtered.statusCode, 200, filtered.body);
  assert.deepEqual(filtered.json().items.map((item: { resource: { name: string } }) => item.resource.name), ["managed-dashboard"]);
});

test("matches global regex search against filterable string arrays and persists owner references", async (context) => {
  const { app, resources } = await createSearchApp(context);
  resources.create(dashboardDefinition, "default", createResource(
    dashboardDefinition,
    "owned-dashboard",
    { title: "Owned dashboard", tags: ["prod", "ops"] },
    {},
    {},
    [{ apiVersion: "folder.grafana.app/v1", kind: "Folder", name: "team", uid: "folder-uid" }],
  ));
  resources.create(dashboardDefinition, "default", createResource(
    dashboardDefinition,
    "unowned-dashboard",
    { title: "Unowned dashboard", tags: ["dev"] },
  ));

  const titleRegex = await app.inject({
    method: "POST",
    url: globalSearchPath,
    headers: { authorization: basic() },
    payload: {
      apiVersion: "search.grafana.app/v0alpha1",
      kind: "SearchQuery",
      where: { regex: { field: "title", pattern: "Owned.*" } },
    },
  });
  assert.equal(titleRegex.statusCode, 400, titleRegex.body);

  const tagRegex = await app.inject({
    method: "POST",
    url: globalSearchPath,
    headers: { authorization: basic() },
    payload: {
      apiVersion: "search.grafana.app/v0alpha1",
      kind: "SearchQuery",
      where: { regex: { field: "tags", pattern: "ops" } },
    },
  });
  assert.equal(tagRegex.statusCode, 200, tagRegex.body);
  assert.deepEqual(tagRegex.json().items.map((item: { resource: { name: string } }) => item.resource.name), ["owned-dashboard"]);

  const ownerReferenceRegex = await app.inject({
    method: "POST",
    url: globalSearchPath,
    headers: { authorization: basic() },
    payload: {
      apiVersion: "search.grafana.app/v0alpha1",
      kind: "SearchQuery",
      where: { regex: { field: "ownerReferences", pattern: "folder.*Folder/team" } },
      fields: ["ownerReferences"],
    },
  });
  assert.equal(ownerReferenceRegex.statusCode, 200, ownerReferenceRegex.body);
  assert.deepEqual(ownerReferenceRegex.json().items.map((item: { resource: { name: string }; fields: { ownerReferences: string[] } }) => [
    item.resource.name,
    item.fields.ownerReferences,
  ]), [["owned-dashboard", ["folder.grafana.app/Folder/team"]]]);
});

test("requires authentication and validates global search fields and access verbs", async (context) => {
  const { app } = await createSearchApp(context);
  const unauthorized = await app.inject({ method: "POST", url: globalSearchPath, payload: searchQuery });
  assert.equal(unauthorized.statusCode, 401);

  const unsupportedField = await app.inject({
    method: "POST",
    url: globalSearchPath,
    headers: { authorization: basic() },
    payload: { ...searchQuery, where: { filter: { field: "panel_type", operator: "In", values: ["timeseries"] } } },
  });
  assert.equal(unsupportedField.statusCode, 422, unsupportedField.body);

  const unsupportedAccess = await app.inject({
    method: "POST",
    url: globalSearchPath,
    headers: { authorization: basic() },
    payload: { ...searchQuery, access: ["read"] },
  });
  assert.equal(unsupportedAccess.statusCode, 422, unsupportedAccess.body);

  const emptyText = await app.inject({
    method: "POST",
    url: globalSearchPath,
    headers: { authorization: basic() },
    payload: { ...searchQuery, where: { text: { value: "" } } },
  });
  assert.equal(emptyText.statusCode, 422, emptyText.body);

  const whitespaceText = await app.inject({
    method: "POST",
    url: globalSearchPath,
    headers: { authorization: basic() },
    payload: { ...searchQuery, where: { text: { value: " \t " } } },
  });
  assert.equal(whitespaceText.statusCode, 422, whitespaceText.body);

  const emptyFilterValues = await app.inject({
    method: "POST",
    url: globalSearchPath,
    headers: { authorization: basic() },
    payload: { ...searchQuery, where: { filter: { field: "tags", operator: "In", values: [] } } },
  });
  assert.equal(emptyFilterValues.statusCode, 422, emptyFilterValues.body);

  const wildcardFilterValue = await app.inject({
    method: "POST",
    url: globalSearchPath,
    headers: { authorization: basic() },
    payload: { ...searchQuery, where: { filter: { field: "tags", operator: "In", values: ["prod*"] } } },
  });
  assert.equal(wildcardFilterValue.statusCode, 422, wildcardFilterValue.body);

  const invalidIntegerFilter = await app.inject({
    method: "POST",
    url: globalSearchPath,
    headers: { authorization: basic() },
    payload: { ...searchQuery, where: { filter: { field: "created", operator: "In", values: ["recent"] } } },
  });
  assert.equal(invalidIntegerFilter.statusCode, 422, invalidIntegerFilter.body);

  const multipleScalarAllValues = await app.inject({
    method: "POST",
    url: globalSearchPath,
    headers: { authorization: basic() },
    payload: { ...searchQuery, where: { filter: { field: "name", operator: "All", values: ["a", "b"] } } },
  });
  assert.equal(multipleScalarAllValues.statusCode, 422, multipleScalarAllValues.body);

  const fractionalIntegerRange = await app.inject({
    method: "POST",
    url: globalSearchPath,
    headers: { authorization: basic() },
    payload: { ...searchQuery, where: { range: { field: "created", gte: 1.5 } } },
  });
  assert.equal(fractionalIntegerRange.statusCode, 422, fractionalIntegerRange.body);

  const duplicateTextFields = await app.inject({
    method: "POST",
    url: globalSearchPath,
    headers: { authorization: basic() },
    payload: { ...searchQuery, where: { text: { value: "production", fields: ["title", "title"] } } },
  });
  assert.equal(duplicateTextFields.statusCode, 422, duplicateTextFields.body);

  const emptyRegexPattern = await app.inject({
    method: "POST",
    url: globalSearchPath,
    headers: { authorization: basic() },
    payload: { ...searchQuery, where: { regex: { field: "title", pattern: "" } } },
  });
  assert.equal(emptyRegexPattern.statusCode, 422, emptyRegexPattern.body);

  const numericRegexField = await app.inject({
    method: "POST",
    url: globalSearchPath,
    headers: { authorization: basic() },
    payload: { ...searchQuery, where: { regex: { field: "created", pattern: ".*" } } },
  });
  assert.equal(numericRegexField.statusCode, 422, numericRegexField.body);
});

test("serves provider-backed global hybrid search with validated limits and identity context", async (context) => {
  let observedNamespace = "";
  let observedUserId = 0;
  let observedQuery: GlobalHybridSearchQuery | undefined;
  const provider: GlobalHybridSearchProvider = {
    defaultResources: [{ group: "dashboard.grafana.app", resource: "dashboards" }],
    search: ({ namespace, identity }, query) => {
      observedNamespace = namespace;
      observedUserId = identity.user.id;
      observedQuery = query;
      return [{
        resource: {
          group: "dashboard.grafana.app",
          resource: "dashboards",
          kind: "Dashboard",
          name: "production-dashboard",
        },
        score: 0.91,
        title: "Production Dashboard",
        folder: "general",
        chunks: [{ subresource: "panel/2", content: "Production request rate" }],
      }];
    },
  };
  const { app } = await createSearchApp(context, {
    search: { globalSearchEnabled: false, globalHybridSearchEnabled: true },
    globalHybridSearchProvider: provider,
  });
  const headers = { authorization: basic() };
  const path = "/apis/search.grafana.app/v0alpha1/namespaces/default/global/search/hybrid";
  const groups = await app.inject({ method: "GET", url: "/apis" });
  assert.equal(groups.json().groups.some((group: { name: string }) => group.name === "search.grafana.app"), true);

  const response = await app.inject({
    method: "POST",
    url: path,
    headers,
    payload: {
      apiVersion: "search.grafana.app/v0alpha1",
      kind: "HybridSearchQuery",
      query: "production",
      semanticQuery: "production request rate",
      resources: [{ group: "dashboard.grafana.app", resource: "dashboards" }],
      filters: [{ field: "folder", values: ["team-a"] }],
      limit: 500,
    },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json(), {
    apiVersion: "search.grafana.app/v0alpha1",
    kind: "HybridSearchResults",
    items: [{
      resource: {
        group: "dashboard.grafana.app",
        resource: "dashboards",
        kind: "Dashboard",
        name: "production-dashboard",
      },
      score: 0.91,
      title: "Production Dashboard",
      folder: "general",
      chunks: [{ subresource: "panel/2", content: "Production request rate" }],
    }],
  });
  assert.equal(observedNamespace, "default");
  assert.equal(observedUserId > 0, true);
  assert.equal(observedQuery?.limit, 200);
  assert.equal(observedQuery?.apiVersion, "search.grafana.app/v0alpha1");
  assert.deepEqual(observedQuery?.resources, [{ group: "dashboard.grafana.app", resource: "dashboards" }]);

  const defaults = await app.inject({
    method: "POST",
    url: path,
    headers,
    payload: { apiVersion: "search.grafana.app/v0alpha1", kind: "HybridSearchQuery", query: "production" },
  });
  assert.equal(defaults.statusCode, 200, defaults.body);
  assert.deepEqual(observedQuery?.resources, [{ group: "dashboard.grafana.app", resource: "dashboards" }]);

  const incompatibleReranking = await app.inject({
    method: "POST",
    url: path,
    headers,
    payload: {
      apiVersion: "search.grafana.app/v0alpha1",
      kind: "HybridSearchQuery",
      query: "production",
      minRelevance: "high",
      skipRerank: true,
    },
  });
  assert.equal(incompatibleReranking.statusCode, 422, incompatibleReranking.body);

  const missingEnvelope = await app.inject({
    method: "POST",
    url: path,
    headers,
    payload: { query: "production" },
  });
  assert.equal(missingEnvelope.statusCode, 422, missingEnvelope.body);

  const unsupportedFilter = await app.inject({
    method: "POST",
    url: path,
    headers,
    payload: {
      apiVersion: "search.grafana.app/v0alpha1",
      kind: "HybridSearchQuery",
      query: "production",
      resources: [{ group: "dashboard.grafana.app", resource: "dashboards" }],
      filters: [{ field: "language", values: ["yaml"] }],
    },
  });
  assert.equal(unsupportedFilter.statusCode, 422, unsupportedFilter.body);

  const unauthorized = await app.inject({ method: "POST", url: path, payload: { query: "production" } });
  assert.equal(unauthorized.statusCode, 401);
});

test("advertises global hybrid search only when its provider and feature flag are configured", async (context) => {
  const { app } = await createSearchApp(context, {
    search: { globalSearchEnabled: false, globalHybridSearchEnabled: true },
  });
  const groups = await app.inject({ method: "GET", url: "/apis" });
  assert.equal(groups.json().groups.some((group: { name: string }) => group.name === "search.grafana.app"), false);
  const route = await app.inject({
    method: "POST",
    url: "/apis/search.grafana.app/v0alpha1/namespaces/default/global/search/hybrid",
    headers: { authorization: basic() },
    payload: { query: "production" },
  });
  assert.equal(route.statusCode, 404);
});
