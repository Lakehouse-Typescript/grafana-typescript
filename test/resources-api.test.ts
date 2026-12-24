import assert from "node:assert/strict";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { DataSourceStore } from "../src/datasources/store.js";
import { UserStore } from "../src/identity/user-store.js";
import { ServiceAccountStore } from "../src/identity/service-account-store.js";
import { TeamStore } from "../src/identity/team-store.js";
import { ResourceStore } from "../src/resources/resource-store.js";
import { dashboardDefinition, folderDefinition } from "../src/resources/routes.js";
import { effectiveResourcePermission, permissionAllows } from "../src/resources/permissions.js";
import type { AuthenticatedIdentity } from "../src/identity/authentication.js";

function createConfig(): GrafanaConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "resource-test" },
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

async function createResourcesApp(context: { after(callback: () => void | Promise<void>): void }) {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const serviceAccounts = new ServiceAccountStore(database);
  const teams = new TeamStore(database);
  const resources = new ResourceStore(database);
  const dataSources = new DataSourceStore(database);
  const config = createConfig();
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
  return { app, database, users, serviceAccounts, teams, resources, dataSources };
}

interface DashboardTestResource {
  apiVersion: string;
  kind: string;
  metadata: {
    name: string;
    annotations: Record<string, string>;
    labels: Record<string, string>;
    resourceVersion?: string;
  };
  spec: {
    title: string;
    annotations: unknown[];
    cursorSync: string;
    elements: Record<string, unknown>;
    layout: Record<string, unknown>;
    links: unknown[];
    preload: boolean;
    tags: string[];
    timeSettings: Record<string, unknown>;
    variables: unknown[];
  };
}

function dashboard(
  name: string,
  title = name,
  annotations: Record<string, string> = {},
  labels: Record<string, string> = {},
): DashboardTestResource {
  return {
    apiVersion: "dashboard.grafana.app/v2",
    kind: "Dashboard",
    metadata: { name, annotations, labels },
    spec: {
      title,
      annotations: [],
      cursorSync: "Off",
      elements: {},
      layout: { kind: "GridLayout", spec: { items: [] } },
      links: [],
      preload: false,
      tags: ["operational"],
      timeSettings: { from: "now-6h", to: "now" },
      variables: [],
    },
  };
}

function panelElement(id: number) {
  return {
    kind: "Panel",
    spec: {
      id,
      title: `Panel ${id}`,
      links: [],
      data: {
        kind: "QueryGroup",
        spec: { queries: [], transformations: [], queryOptions: {} },
      },
      vizConfig: {
        kind: "VizConfig",
        group: "timeseries",
        version: "v0",
        spec: { options: {}, fieldConfig: { defaults: {}, overrides: [] } },
      },
    },
  };
}

function gridLayoutItem(elementName: string, x = 0, y = 0, width = 12, height = 8) {
  return {
    kind: "GridLayoutItem",
    spec: {
      x,
      y,
      width,
      height,
      element: { kind: "ElementReference", name: elementName },
    },
  };
}

test("adds owner-reference storage when upgrading an existing resource schema", () => {
  const database = new SqliteDatabase(":memory:");
  try {
    const resources = new ResourceStore(database);
    const beforeMigration = resources.create(folderDefinition, "default", {
      apiVersion: "folder.grafana.app/v1",
      kind: "Folder",
      metadata: { name: "before-owner-reference-migration" },
      spec: { title: "Before owner reference migration" },
    });

    database.exec("ALTER TABLE grafana_resource DROP COLUMN owner_references_json; DELETE FROM grafana_resource_schema_migration WHERE version = 11;");
    const migratedResources = new ResourceStore(database);
    assert.ok(migratedResources.get(folderDefinition, "default", beforeMigration.metadata.name));

    const ownerReference = {
      apiVersion: "folder.grafana.app/v1",
      kind: "Folder",
      name: "before-owner-reference-migration",
      uid: beforeMigration.metadata.uid,
    };
    const afterMigration = migratedResources.create(folderDefinition, "default", {
      apiVersion: "folder.grafana.app/v1",
      kind: "Folder",
      metadata: { name: "after-owner-reference-migration", ownerReferences: [ownerReference] },
      spec: { title: "After owner reference migration" },
    });
    assert.deepEqual(afterMigration.metadata.ownerReferences, [ownerReference]);
    assert.equal(
      database.get<{ version: number }>("SELECT MAX(version) AS version FROM grafana_resource_schema_migration")?.version,
      12,
    );
  } finally {
    database.close();
  }
});

test("creates, updates, lists, and deletes folders with optimistic concurrency", async (context) => {
  const { app } = await createResourcesApp(context);
  const folderPath = "/apis/folder.grafana.app/v1/namespaces/default/folders";
  const created = await app.inject({
    method: "POST",
    url: folderPath,
    headers: { authorization: basic() },
    payload: { metadata: { name: "operations" }, spec: { title: "Operations" } },
  });

  assert.equal(created.statusCode, 201);
  assert.equal(created.json().kind, "Folder");
  assert.equal(created.json().apiVersion, "folder.grafana.app/v1");
  assert.equal(created.json().metadata.namespace, "default");
  assert.equal(created.json().spec.title, "Operations");
  assert.equal(typeof created.json().metadata.uid, "string");
  assert.equal(typeof created.json().metadata.resourceVersion, "string");

  const firstVersion = created.json().metadata.resourceVersion as string;
  const fetched = await app.inject({
    method: "GET",
    url: `${folderPath}/operations`,
    headers: { authorization: basic() },
  });
  assert.equal(fetched.statusCode, 200);
  assert.equal(fetched.json().metadata.name, "operations");

  const updateWithoutVersion = await app.inject({
    method: "PUT",
    url: `${folderPath}/operations`,
    headers: { authorization: basic() },
    payload: { metadata: { name: "operations" }, spec: { title: "Unversioned update" } },
  });
  assert.equal(updateWithoutVersion.statusCode, 409);

  const updated = await app.inject({
    method: "PUT",
    url: `${folderPath}/operations`,
    headers: { authorization: basic() },
    payload: {
      metadata: { name: "operations", resourceVersion: firstVersion },
      spec: { title: "Platform operations" },
    },
  });
  assert.equal(updated.statusCode, 200);
  assert.equal(updated.json().spec.title, "Platform operations");
  assert.equal(updated.json().metadata.generation, 2);
  assert.notEqual(updated.json().metadata.resourceVersion, firstVersion);

  const staleUpdate = await app.inject({
    method: "PUT",
    url: `${folderPath}/operations`,
    headers: { authorization: basic() },
    payload: {
      metadata: { name: "operations", resourceVersion: firstVersion },
      spec: { title: "Stale title" },
    },
  });
  assert.equal(staleUpdate.statusCode, 409);
  assert.equal(staleUpdate.json().reason, "Conflict");

  const list = await app.inject({ method: "GET", url: `${folderPath}?limit=1`, headers: { authorization: basic() } });
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().kind, "FolderList");
  assert.equal(list.json().items.length, 1);

  const deleted = await app.inject({
    method: "DELETE",
    url: `${folderPath}/operations`,
    headers: { authorization: basic() },
  });
  assert.equal(deleted.statusCode, 200);
  assert.equal(deleted.json().status, "Success");

  const createdByPut = await app.inject({
    method: "PUT",
    url: `${folderPath}/put-created`,
    headers: { authorization: basic() },
    payload: { metadata: { name: "put-created" }, spec: { title: "Created through PUT" } },
  });
  assert.equal(createdByPut.statusCode, 201);
  assert.equal(createdByPut.json().metadata.name, "put-created");
});

test("serves folder v1beta1 requests through shared v1 storage", async (context) => {
  const { app } = await createResourcesApp(context);
  const betaPath = "/apis/folder.grafana.app/v1beta1/namespaces/default/folders";
  const create = await app.inject({
    method: "POST",
    url: betaPath,
    headers: { authorization: basic() },
    payload: {
      apiVersion: "folder.grafana.app/v1beta1",
      kind: "Folder",
      metadata: { name: "shared-folder" },
      spec: { title: "Shared folder" },
    },
  });
  assert.equal(create.statusCode, 201, create.body);
  assert.equal(create.json().apiVersion, "folder.grafana.app/v1beta1");

  const throughBeta = await app.inject({
    method: "GET",
    url: `${betaPath}/shared-folder`,
    headers: { authorization: basic() },
  });
  assert.equal(throughBeta.statusCode, 200, throughBeta.body);
  assert.equal(throughBeta.json().apiVersion, "folder.grafana.app/v1beta1");

  const throughV1 = await app.inject({
    method: "GET",
    url: `/apis/folder.grafana.app/v1/namespaces/default/folders/shared-folder`,
    headers: { authorization: basic() },
  });
  assert.equal(throughV1.statusCode, 200, throughV1.body);
  assert.equal(throughV1.json().apiVersion, "folder.grafana.app/v1");

  const pendingDeletionRoute = await app.inject({
    method: "GET",
    url: "/apis/folder.grafana.app/v1beta1/namespaces/default/pendingfolderdeletions",
    headers: { authorization: basic() },
  });
  assert.equal(pendingDeletionRoute.statusCode, 404, pendingDeletionRoute.body);

  const searchWithUnsupportedMethod = await app.inject({
    method: "GET",
    url: "/apis/folder.grafana.app/v1beta1/namespaces/default/folders/search",
    headers: { authorization: basic() },
  });
  assert.equal(searchWithUnsupportedMethod.statusCode, 405, searchWithUnsupportedMethod.body);
  assert.equal(searchWithUnsupportedMethod.headers.allow, "POST");
});

test("serves dashboard v2alpha1 through the v2 dashboard store", async (context) => {
  const { app } = await createResourcesApp(context);
  const dashboardsPath = "/apis/dashboard.grafana.app/v2alpha1/namespaces/default/dashboards";
  const dashboardName = "alpha-dashboard";
  const baseDashboard = dashboard(dashboardName, "Alpha dashboard");
  const create = await app.inject({
    method: "POST",
    url: dashboardsPath,
    headers: { authorization: basic() },
    payload: {
      ...baseDashboard,
      apiVersion: "dashboard.grafana.app/v2alpha1",
      spec: {
        ...baseDashboard.spec,
        annotations: [{
          kind: "AnnotationQuery",
          spec: {
            datasource: { type: "grafana", uid: "-- Grafana --" },
            query: { kind: "grafana", spec: { type: "dashboard", limit: 25 } },
            enable: true,
            hide: false,
            iconColor: "blue",
            name: "Grafana events",
          },
        }],
        elements: {
          alphaPanel: {
            kind: "Panel",
            spec: {
              id: 1,
              title: "Alpha panel",
              links: [],
              data: {
                kind: "QueryGroup",
                spec: {
                  queries: [{
                    kind: "PanelQuery",
                    spec: {
                      query: { kind: "prometheus", spec: { expr: "up" } },
                      datasource: { type: "prometheus", uid: "gdev-prometheus" },
                      refId: "A",
                      hidden: false,
                    },
                  }],
                  transformations: [{ kind: "reduce", spec: { id: "reduce", options: { mode: "reduceFields" } } }],
                  queryOptions: {},
                },
              },
              vizConfig: {
                kind: "timeseries",
                spec: {
                  pluginVersion: "13.4.0-pre",
                  options: { legend: { showLegend: true } },
                  fieldConfig: { defaults: {}, overrides: [] },
                },
              },
            },
          },
        },
        prompts: [{ text: "v2beta1 field" }],
        preferences: { layout: { kind: "GridLayout", spec: { items: [] } } },
        variables: [
          {
            kind: "QueryVariable",
            spec: {
              name: "query_var",
              datasource: { type: "prometheus", uid: "gdev-prometheus" },
              query: { kind: "prometheus", spec: { expr: "up" } },
            },
          },
          {
            kind: "GroupByVariable",
            spec: {
              name: "group_by",
              datasource: { type: "prometheus", uid: "gdev-prometheus" },
            },
          },
          {
            kind: "IntervalVariable",
            spec: { name: "interval", refresh: "never" },
          },
        ],
      },
    },
  });
  assert.equal(create.statusCode, 201, create.body);
  assert.equal(create.json().apiVersion, "dashboard.grafana.app/v2alpha1");
  assert.equal(create.json().metadata.name, dashboardName);
  assert.equal("prompts" in create.json().spec, false);
  assert.equal("preferences" in create.json().spec, false);
  assert.deepEqual(create.json().spec.annotations[0].spec.query, {
    kind: "grafana",
    spec: { type: "dashboard", limit: 25 },
  });
  assert.deepEqual(create.json().spec.annotations[0].spec.datasource, {
    type: "grafana",
    uid: "-- Grafana --",
  });
  assert.deepEqual(create.json().spec.elements.alphaPanel.spec.data.spec.queries[0].spec.query, {
    kind: "prometheus",
    spec: { expr: "up" },
  });
  assert.deepEqual(create.json().spec.elements.alphaPanel.spec.data.spec.queries[0].spec.datasource, {
    type: "prometheus",
    uid: "gdev-prometheus",
  });
  assert.equal(create.json().spec.elements.alphaPanel.spec.vizConfig.kind, "timeseries");
  assert.equal(create.json().spec.elements.alphaPanel.spec.vizConfig.spec.pluginVersion, "13.4.0-pre");
  assert.deepEqual(create.json().spec.variables[1].spec.datasource, {
    type: "prometheus",
    uid: "gdev-prometheus",
  });
  assert.deepEqual(create.json().spec.variables[0].spec.query, {
    kind: "prometheus",
    spec: { expr: "up" },
  });
  assert.deepEqual(create.json().spec.variables[0].spec.datasource, {
    type: "prometheus",
    uid: "gdev-prometheus",
  });

  const alphaPatch = await app.inject({
    method: "PATCH",
    url: `${dashboardsPath}/${dashboardName}`,
    headers: { authorization: basic() },
    payload: {
      spec: {
        elements: {
          alphaPanel: {
            kind: "Panel",
            spec: {
              data: {
                kind: "QueryGroup",
                spec: {
                  queries: [{
                    kind: "PanelQuery",
                    spec: {
                      query: { kind: "prometheus", spec: { expr: "up == 1" } },
                      datasource: { type: "prometheus", uid: "gdev-prometheus" },
                      refId: "A",
                      hidden: false,
                    },
                  }],
                },
              },
            },
          },
        },
      },
    },
  });
  assert.equal(alphaPatch.statusCode, 200, alphaPatch.body);
  assert.equal(alphaPatch.json().spec.elements.alphaPanel.spec.data.spec.queries[0].spec.query.spec.expr, "up == 1");
  const alphaDescriptionPatch = await app.inject({
    method: "PATCH",
    url: `${dashboardsPath}/${dashboardName}`,
    headers: { authorization: basic() },
    payload: { spec: { description: "Updated through alpha patch" } },
  });
  assert.equal(alphaDescriptionPatch.statusCode, 200, alphaDescriptionPatch.body);
  assert.equal(alphaDescriptionPatch.json().spec.description, "Updated through alpha patch");
  assert.equal(
    alphaDescriptionPatch.json().spec.elements.alphaPanel.spec.data.spec.queries[0].spec.query.spec.expr,
    "up == 1",
  );

  const throughAlpha = await app.inject({
    method: "GET",
    url: `${dashboardsPath}/${dashboardName}`,
    headers: { authorization: basic() },
  });
  assert.equal(throughAlpha.statusCode, 200, throughAlpha.body);
  assert.equal(throughAlpha.json().apiVersion, "dashboard.grafana.app/v2alpha1");
  assert.equal(throughAlpha.json().spec.elements.alphaPanel.spec.data.spec.queries[0].spec.query.spec.expr, "up == 1");

  const throughV2 = await app.inject({
    method: "GET",
    url: `/apis/dashboard.grafana.app/v2/namespaces/default/dashboards/${dashboardName}`,
    headers: { authorization: basic() },
  });
  assert.equal(throughV2.statusCode, 200, throughV2.body);
  assert.equal(throughV2.json().apiVersion, "dashboard.grafana.app/v2");
  assert.equal("prompts" in throughV2.json().spec, false);
  assert.equal("preferences" in throughV2.json().spec, false);
  const canonicalPanel = throughV2.json().spec.elements.alphaPanel.spec;
  assert.deepEqual(canonicalPanel.data.spec.queries[0].spec.query, {
    kind: "DataQuery",
    group: "prometheus",
    version: "v0",
    datasource: { name: "gdev-prometheus" },
    spec: { expr: "up == 1" },
  });
  assert.deepEqual(canonicalPanel.data.spec.transformations[0], {
    kind: "Transformation",
    group: "reduce",
    spec: { options: { mode: "reduceFields" } },
  });
  assert.equal(canonicalPanel.vizConfig.kind, "VizConfig");
  assert.equal(canonicalPanel.vizConfig.group, "timeseries");
  assert.equal(canonicalPanel.vizConfig.version, "13.4.0-pre");
  assert.deepEqual(throughV2.json().spec.annotations[0].spec.query, {
    kind: "DataQuery",
    group: "grafana",
    version: "v0",
    datasource: { name: "-- Grafana --" },
    spec: { type: "dashboard", limit: 25 },
  });
  assert.deepEqual(throughV2.json().spec.variables[0].spec.query, {
    kind: "DataQuery",
    group: "prometheus",
    version: "v0",
    datasource: { name: "gdev-prometheus" },
    spec: { expr: "up" },
  });
  assert.equal(throughV2.json().spec.variables[1].group, "prometheus");
  assert.deepEqual(throughV2.json().spec.variables[1].datasource, { name: "gdev-prometheus" });
  assert.equal(throughV2.json().spec.variables[2].spec.refresh, "onTimeRangeChanged");

  const nativeDashboardName = "native-v2-dashboard";
  const nativeDashboard = dashboard(nativeDashboardName, "Native v2 dashboard");
  const nativeCreate = await app.inject({
    method: "POST",
    url: "/apis/dashboard.grafana.app/v2/namespaces/default/dashboards",
    headers: { authorization: basic() },
    payload: {
      ...nativeDashboard,
      spec: {
        ...nativeDashboard.spec,
        elements: {
          nativePanel: {
            kind: "Panel",
            spec: {
              id: 1,
              title: "Native panel",
              links: [],
              data: {
                kind: "QueryGroup",
                spec: {
                  queries: [{
                    kind: "PanelQuery",
                    spec: {
                      query: {
                        kind: "DataQuery",
                        group: "prometheus",
                        version: "v1",
                        datasource: { name: "gdev-prometheus" },
                        spec: { expr: "up" },
                      },
                      conditionalRendering: { kind: "ConditionalRenderingGroup", spec: {} },
                      refId: "A",
                      hidden: false,
                    },
                  }],
                  transformations: [{
                    kind: "Transformation",
                    group: "reduce",
                    spec: { options: { mode: "reduceFields" } },
                  }],
                  queryOptions: { timeTo: "now-1h" },
                },
              },
              vizConfig: {
                kind: "VizConfig",
                group: "timeseries",
                version: "13.4.0-pre",
                spec: {
                  options: {},
                  fieldConfig: { defaults: {}, overrides: [] },
                },
              },
            },
          },
        },
        layout: {
          kind: "RowsLayout",
          spec: {
            rows: [{
              kind: "RowsLayoutRow",
              spec: {
                annotations: [],
                prompts: [{ text: "row prompt" }],
                variables: [],
                layout: {
                  kind: "TabsLayout",
                  spec: {
                    tabs: [{
                      kind: "TabsLayoutTab",
                      spec: {
                        annotations: [],
                        prompts: [{ text: "tab prompt" }],
                        variables: [],
                        layout: {
                          kind: "AutoGridLayout",
                          spec: {
                            items: [],
                            fitContent: true,
                            matchRowHeights: true,
                            minHeight: 80,
                            maxHeight: 480,
                          },
                        },
                      },
                    }],
                  },
                },
              },
            }],
          },
        },
        links: [{
          title: "Data source link",
          type: "link",
          icon: "external-link-alt",
          tooltip: "Open source",
          url: "https://example.test",
          origin: { type: "datasource", group: "prometheus" },
        }],
        variables: [{
          kind: "GroupByVariable",
          group: "prometheus",
          datasource: { name: "gdev-prometheus" },
          spec: { name: "native-group", origin: { type: "datasource", group: "prometheus" } },
        }, {
          kind: "IntervalVariable",
          spec: { name: "native-interval", refresh: "onTimeRangeChanged" },
        }, {
          kind: "QueryVariable",
          spec: {
            name: "native-query",
            origin: { type: "datasource", group: "prometheus" },
            query: {
              kind: "DataQuery",
              group: "prometheus",
              version: "v0",
              datasource: { name: "gdev-prometheus" },
              spec: { expr: "up" },
            },
          },
        }],
        prompts: [{ text: "v2beta1 field" }],
        preferences: { layout: { kind: "GridLayout", spec: { items: [] } } },
      },
    },
  });
  assert.equal(nativeCreate.statusCode, 201, nativeCreate.body);

  const nativeThroughAlpha = await app.inject({
    method: "GET",
    url: `${dashboardsPath}/${nativeDashboardName}`,
    headers: { authorization: basic() },
  });
  assert.equal(nativeThroughAlpha.statusCode, 200, nativeThroughAlpha.body);
  assert.equal(nativeThroughAlpha.json().apiVersion, "dashboard.grafana.app/v2alpha1");
  assert.equal("prompts" in nativeThroughAlpha.json().spec, false);
  assert.equal("preferences" in nativeThroughAlpha.json().spec, false);
  const alphaPanel = nativeThroughAlpha.json().spec.elements.nativePanel.spec;
  assert.deepEqual(alphaPanel.data.spec.queries[0].spec.query, {
    kind: "prometheus",
    spec: { expr: "up" },
  });
  assert.equal("conditionalRendering" in alphaPanel.data.spec.queries[0].spec, false);
  assert.equal("timeTo" in alphaPanel.data.spec.queryOptions, false);
  assert.equal(alphaPanel.vizConfig.kind, "timeseries");
  assert.equal(alphaPanel.vizConfig.spec.pluginVersion, "13.4.0-pre");
  const alphaRow = nativeThroughAlpha.json().spec.layout.spec.rows[0].spec;
  assert.equal("annotations" in alphaRow, false);
  assert.equal("prompts" in alphaRow, false);
  assert.equal("variables" in alphaRow, false);
  const alphaTab = alphaRow.layout.spec.tabs[0].spec;
  assert.equal("annotations" in alphaTab, false);
  assert.equal("prompts" in alphaTab, false);
  assert.equal("variables" in alphaTab, false);
  assert.equal("fitContent" in alphaTab.layout.spec, false);
  assert.equal("matchRowHeights" in alphaTab.layout.spec, false);
  assert.deepEqual(nativeThroughAlpha.json().spec.variables[0].spec.datasource, {
    type: "prometheus",
    uid: "gdev-prometheus",
  });
  assert.equal("group" in nativeThroughAlpha.json().spec.variables[0], false);
  assert.equal("datasource" in nativeThroughAlpha.json().spec.variables[0], false);
  assert.equal("origin" in nativeThroughAlpha.json().spec.variables[0].spec, false);
  assert.equal(nativeThroughAlpha.json().spec.variables[1].spec.refresh, "load");
  assert.equal("origin" in nativeThroughAlpha.json().spec.variables[2].spec, false);
  assert.deepEqual(nativeThroughAlpha.json().spec.variables[2].spec.query, {
    kind: "prometheus",
    spec: { expr: "up" },
  });
  assert.deepEqual(nativeThroughAlpha.json().spec.variables[2].spec.datasource, {
    type: "prometheus",
    uid: "gdev-prometheus",
  });
  assert.equal("origin" in nativeThroughAlpha.json().spec.links[0], false);

  const alphaList = await app.inject({
    method: "GET",
    url: dashboardsPath,
    headers: { authorization: basic() },
  });
  assert.equal(alphaList.statusCode, 200, alphaList.body);
  const listedNative = alphaList.json().items.find((item: { metadata: { name: string } }) => item.metadata.name === nativeDashboardName);
  assert.equal(listedNative.apiVersion, "dashboard.grafana.app/v2alpha1");
  assert.equal("prompts" in listedNative.spec, false);
  assert.equal("preferences" in listedNative.spec, false);

  const variables = await app.inject({
    method: "GET",
    url: "/apis/dashboard.grafana.app/v2alpha1/namespaces/default/variables",
    headers: { authorization: basic() },
  });
  assert.equal(variables.statusCode, 404, variables.body);

  const unsupportedMethod = await app.inject({
    method: "GET",
    url: `${dashboardsPath}/search`,
    headers: { authorization: basic() },
  });
  assert.equal(unsupportedMethod.statusCode, 405, unsupportedMethod.body);
  assert.equal(unsupportedMethod.headers.allow, "POST");
});

test("serves dashboard v2beta1 alongside its other dashboard-app resources", async (context) => {
  const { app } = await createResourcesApp(context);
  const dashboardsPath = "/apis/dashboard.grafana.app/v2beta1/namespaces/default/dashboards";
  const baseDashboard = dashboard("beta-dashboard", "Beta dashboard");
  const panel = panelElement(1);
  panel.spec.data.spec.transformations = [{ kind: "reduce", spec: { id: "reduce", options: {} } }];
  const create = await app.inject({
    method: "POST",
    url: dashboardsPath,
    headers: { authorization: basic() },
    payload: {
      ...baseDashboard,
      apiVersion: "dashboard.grafana.app/v2beta1",
      spec: {
        ...baseDashboard.spec,
        elements: { panel1: panel },
        layout: {
          kind: "AutoGridLayout",
          spec: {
            columnWidthMode: "standard",
            rowHeightMode: "standard",
            fillScreen: false,
            fitContent: true,
            matchRowHeights: false,
            minHeightMode: "none",
            maxHeightMode: "unlimited",
            items: [{
              kind: "AutoGridLayoutItem",
              spec: { element: { kind: "ElementReference", name: "panel1" }, fitContent: true },
            }],
          },
        },
        prompts: [{ text: "Show the latest sample" }],
        preferences: { layout: { kind: "GridLayout", spec: { items: [] } } },
      },
    },
  });
  assert.equal(create.statusCode, 201, create.body);
  assert.equal(create.json().apiVersion, "dashboard.grafana.app/v2beta1");
  assert.equal(create.json().spec.prompts[0].text, "Show the latest sample");
  assert.equal("preferences" in create.json().spec, false);
  assert.equal("fitContent" in create.json().spec.layout.spec, false);
  const betaTransformation = create.json().spec.elements.panel1.spec.data.spec.transformations[0];
  assert.equal(betaTransformation.kind, "reduce");
  assert.equal(betaTransformation.spec.id, "reduce");
  assert.equal("group" in betaTransformation, false);

  const throughV2 = await app.inject({
    method: "GET",
    url: `/apis/dashboard.grafana.app/v2/namespaces/default/dashboards/${baseDashboard.metadata.name}`,
    headers: { authorization: basic() },
  });
  assert.equal(throughV2.statusCode, 200, throughV2.body);
  const v2Transformation = throughV2.json().spec.elements.panel1.spec.data.spec.transformations[0];
  assert.equal(v2Transformation.kind, "Transformation");
  assert.equal(v2Transformation.group, "reduce");
  assert.equal("id" in v2Transformation.spec, false);

  const betaList = await app.inject({
    method: "GET",
    url: dashboardsPath,
    headers: { authorization: basic() },
  });
  assert.equal(betaList.statusCode, 200, betaList.body);
  assert.equal(betaList.json().items[0].apiVersion, "dashboard.grafana.app/v2beta1");
});

test("serves legacy folder listing, lookup, creation, update, and move routes", async (context) => {
  const { app, database } = await createResourcesApp(context);
  const headers = { authorization: basic() };
  const root = await app.inject({
    method: "POST",
    url: "/api/folders",
    headers,
    payload: { uid: "legacy-root", title: "Legacy root" },
  });
  assert.equal(root.statusCode, 200, root.body);
  assert.equal(root.json().uid, "legacy-root");
  assert.equal(root.json().title, "Legacy root");
  assert.ok(root.json().id > 0);
  assert.equal(root.json().version, 1);

  const child = await app.inject({
    method: "POST",
    url: "/api/folders",
    headers,
    payload: { title: "Legacy child", parentUid: "legacy-root" },
  });
  assert.equal(child.statusCode, 200, child.body);
  assert.equal(child.json().parentUid, "legacy-root");

  const list = await app.inject({ method: "GET", url: "/api/folders?limit=10", headers });
  assert.equal(list.statusCode, 200, list.body);
  assert.deepEqual(list.json().map((folder: { uid: string }) => folder.uid), ["legacy-root"]);
  assert.equal(list.json()[0].id, root.json().id);

  const children = await app.inject({
    method: "GET",
    url: "/api/folders?parentUid=legacy-root&limit=10",
    headers,
  });
  assert.equal(children.statusCode, 200, children.body);
  assert.deepEqual(children.json().map((folder: { uid: string }) => folder.uid), [child.json().uid]);

  const byUid = await app.inject({ method: "GET", url: "/api/folders/legacy-root/", headers });
  assert.equal(byUid.statusCode, 200, byUid.body);
  assert.equal(byUid.json().id, root.json().id);
  assert.equal(byUid.json().canEdit, true);
  assert.equal(byUid.json().parents.length, 0);
  const childByUid = await app.inject({ method: "GET", url: `/api/folders/${child.json().uid}`, headers });
  assert.equal(childByUid.statusCode, 200, childByUid.body);
  assert.equal(childByUid.json().parents.length, 1);
  assert.equal(childByUid.json().parents[0].uid, "legacy-root");

  const byId = await app.inject({ method: "GET", url: `/api/folders/id/${root.json().id}`, headers });
  assert.equal(byId.statusCode, 200, byId.body);
  assert.equal(byId.json().uid, "legacy-root");
  const reloadedStore = new ResourceStore(database);
  assert.equal(reloadedStore.getLegacyFolderId("default", "legacy-root"), root.json().id);
  database.exec("DROP TABLE grafana_legacy_folder_id");
  database.run("DELETE FROM grafana_resource_schema_migration WHERE version = 6");
  const migratedStore = new ResourceStore(database);
  assert.equal(migratedStore.getLegacyFolderId("default", "legacy-root"), root.json().id);
  const general = await app.inject({ method: "GET", url: "/api/folders/id/0", headers });
  assert.equal(general.statusCode, 200, general.body);
  assert.equal(general.json().uid, "general");
  assert.equal(general.json().id, 0);

  const staleUpdate = await app.inject({
    method: "PUT",
    url: "/api/folders/legacy-root",
    headers,
    payload: { title: "Stale update", version: 0 },
  });
  assert.equal(staleUpdate.statusCode, 412);
  const invalidVersion = await app.inject({
    method: "PUT",
    url: "/api/folders/legacy-root",
    headers,
    payload: { title: "Invalid version type", version: "1" },
  });
  assert.equal(invalidVersion.statusCode, 400);

  const updated = await app.inject({
    method: "PUT",
    url: "/api/folders/legacy-root",
    headers,
    payload: { title: "Renamed root", version: root.json().version },
  });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.equal(updated.json().title, "Renamed root");
  assert.equal(updated.json().version, 2);

  const moved = await app.inject({
    method: "POST",
    url: `/api/folders/${child.json().uid}/move`,
    headers,
    payload: { parentUid: "general" },
  });
  assert.equal(moved.statusCode, 200, moved.body);
  assert.equal(moved.json().parentUid, undefined);
  assert.equal(moved.json().id, child.json().id);
});

test("stores dashboard v2 resources, applies selectors and patches, and protects populated folders", async (context) => {
  const { app } = await createResourcesApp(context);
  const foldersPath = "/apis/folder.grafana.app/v1/namespaces/default/folders";
  const dashboardsPath = "/apis/dashboard.grafana.app/v2/namespaces/default/dashboards";
  const headers = { authorization: basic() };
  const folder = await app.inject({
    method: "POST",
    url: foldersPath,
    headers,
    payload: { metadata: { name: "service-health" }, spec: { title: "Service health" } },
  });
  assert.equal(folder.statusCode, 201);

  for (const [name, team] of [["alpha", "ops"], ["beta", "platform"], ["gamma", "ops"]] as const) {
    const created = await app.inject({
      method: "POST",
      url: dashboardsPath,
      headers,
      payload: dashboard(name, name.toUpperCase(), { "grafana.app/folder": "service-health" }, { team }),
    });
    assert.equal(created.statusCode, 201, created.body);
    assert.equal(created.json().status && Object.keys(created.json().status).length, 0);
  }

  const firstPage = await app.inject({
    method: "GET",
    url: `${dashboardsPath}?limit=1&labelSelector=${encodeURIComponent("team in (ops, platform)")}`,
    headers,
  });
  assert.equal(firstPage.statusCode, 200);
  assert.equal(firstPage.json().items.length, 1);
  assert.ok(firstPage.json().metadata.continue);

  const secondPage = await app.inject({
    method: "GET",
    url: `${dashboardsPath}?limit=1&labelSelector=${encodeURIComponent("team in (ops, platform)")}&continue=${encodeURIComponent(firstPage.json().metadata.continue)}`,
    headers,
  });
  assert.equal(secondPage.statusCode, 200);
  assert.equal(secondPage.json().items.length, 1);
  assert.notEqual(secondPage.json().items[0].metadata.name, firstPage.json().items[0].metadata.name);

  const mismatchedSelector = await app.inject({
    method: "GET",
    url: `${dashboardsPath}?limit=1&labelSelector=team%3Dops&continue=${encodeURIComponent(firstPage.json().metadata.continue)}`,
    headers,
  });
  assert.equal(mismatchedSelector.statusCode, 400);

  const concurrentCreate = await app.inject({
    method: "POST",
    url: dashboardsPath,
    headers,
    payload: dashboard("delta", "DELTA", { "grafana.app/folder": "service-health" }, { team: "ops" }),
  });
  assert.equal(concurrentCreate.statusCode, 201);
  const expiredPage = await app.inject({
    method: "GET",
    url: `${dashboardsPath}?limit=1&labelSelector=${encodeURIComponent("team in (ops, platform)")}&continue=${encodeURIComponent(firstPage.json().metadata.continue)}`,
    headers,
  });
  assert.equal(expiredPage.statusCode, 410);

  const selected = await app.inject({
    method: "GET",
    url: `${dashboardsPath}?fieldSelector=metadata.name=beta&labelSelector=team=platform`,
    headers,
  });
  assert.equal(selected.statusCode, 200);
  assert.deepEqual(selected.json().items.map((item: { metadata: { name: string } }) => item.metadata.name), ["beta"]);

  const beforePatch = await app.inject({ method: "GET", url: `${dashboardsPath}/alpha`, headers });
  const patch = await app.inject({
    method: "PATCH",
    url: `${dashboardsPath}/alpha`,
    headers,
    payload: { spec: { description: "Updated through merge patch" } },
  });
  assert.equal(patch.statusCode, 200);
  assert.equal(patch.json().spec.description, "Updated through merge patch");
  assert.equal(patch.json().metadata.generation, 2);
  assert.notEqual(patch.json().metadata.resourceVersion, beforePatch.json().metadata.resourceVersion);

  const nonEmptyFolderDelete = await app.inject({
    method: "DELETE",
    url: `${foldersPath}/service-health`,
    headers,
  });
  assert.equal(nonEmptyFolderDelete.statusCode, 400);
  assert.equal(nonEmptyFolderDelete.json().reason, "FolderNotEmpty");

  const invalidDashboard = await app.inject({
    method: "POST",
    url: dashboardsPath,
    headers,
    payload: { metadata: { name: "invalid" }, spec: { title: "Missing v2 fields" } },
  });
  assert.equal(invalidDashboard.statusCode, 422);

  const invalidLayoutBody = dashboard("invalid-layout");
  invalidLayoutBody.spec.layout = { kind: "UnknownLayout", spec: { items: [] } };
  const invalidLayout = await app.inject({ method: "POST", url: dashboardsPath, headers, payload: invalidLayoutBody });
  assert.equal(invalidLayout.statusCode, 422);
  assert.equal(invalidLayout.json().details.field, "spec.layout");

  for (const [name, layout] of [
    ["auto-grid", { kind: "AutoGridLayout", spec: { items: [] } }],
    ["rows", { kind: "RowsLayout", spec: { rows: [] } }],
    ["tabs", { kind: "TabsLayout", spec: { tabs: [] } }],
  ] as const) {
    const resource = dashboard(name);
    resource.spec.layout = layout;
    const response = await app.inject({ method: "POST", url: dashboardsPath, headers, payload: resource });
    assert.equal(response.statusCode, 201, response.body);
  }
});

test("matches dashboard v2 layout constraints and preserves existing duplicates on update", async (context) => {
  const { app, resources } = await createResourcesApp(context);
  const dashboardsPath = "/apis/dashboard.grafana.app/v2/namespaces/default/dashboards";
  const headers = { authorization: basic() };

  const schemaCompatible = dashboard("schema-compatible", "");
  schemaCompatible.spec.layout = {
    kind: "GridLayout",
    spec: { items: [gridLayoutItem("unresolved", -1, 0, 0, -1)] },
  };
  const schemaCompatibleResponse = await app.inject({
    method: "POST",
    url: dashboardsPath,
    headers,
    payload: schemaCompatible,
  });
  assert.equal(schemaCompatibleResponse.statusCode, 201, schemaCompatibleResponse.body);

  const defaultedFieldsResponse = await app.inject({
    method: "POST",
    url: dashboardsPath,
    headers,
    payload: {
      apiVersion: "dashboard.grafana.app/v2",
      kind: "Dashboard",
      metadata: { name: "defaulted-fields" },
      spec: {
        title: "Defaulted fields",
        layout: { kind: "GridLayout", spec: { items: [] } },
        timeSettings: {},
        prompts: [{
          text: "Summarize the dashboard",
          sources: [{ element: { kind: "ElementReference", name: "unresolved" } }],
        }],
        preferences: { layout: { kind: "GridLayout", spec: { items: [] } } },
      },
    },
  });
  assert.equal(defaultedFieldsResponse.statusCode, 201, defaultedFieldsResponse.body);

  const invalidTimeSettings = await app.inject({
    method: "POST",
    url: dashboardsPath,
    headers,
    payload: {
      apiVersion: "dashboard.grafana.app/v2",
      kind: "Dashboard",
      metadata: { name: "invalid-time-settings" },
      spec: {
        title: "Invalid time settings",
        layout: { kind: "GridLayout", spec: { items: [] } },
        timeSettings: { from: 6 },
      },
    },
  });
  assert.equal(invalidTimeSettings.statusCode, 422);
  assert.equal(invalidTimeSettings.json().details.field, "spec.timeSettings.from");

  const invalidAutoGrid = dashboard("invalid-auto-grid");
  invalidAutoGrid.spec.layout = { kind: "AutoGridLayout", spec: { items: [], columnWidthMode: "medium" } };
  const invalidAutoGridResponse = await app.inject({
    method: "POST",
    url: dashboardsPath,
    headers,
    payload: invalidAutoGrid,
  });
  assert.equal(invalidAutoGridResponse.statusCode, 422);
  assert.equal(invalidAutoGridResponse.json().details.field, "spec.layout.spec.columnWidthMode");

  const invalidLink = dashboard("invalid-link");
  invalidLink.spec.links = [{ title: "", type: "link", icon: "", tooltip: "", includeVars: "yes" }];
  const invalidLinkResponse = await app.inject({
    method: "POST",
    url: dashboardsPath,
    headers,
    payload: invalidLink,
  });
  assert.equal(invalidLinkResponse.statusCode, 422);
  assert.equal(invalidLinkResponse.json().details.field, "spec.links[0].includeVars");

  const invalidPanel = dashboard("invalid-panel");
  invalidPanel.spec.elements = { panel: { kind: "Panel", spec: { id: 5 } } };
  const invalidPanelResponse = await app.inject({
    method: "POST",
    url: dashboardsPath,
    headers,
    payload: invalidPanel,
  });
  assert.equal(invalidPanelResponse.statusCode, 422);
  assert.equal(invalidPanelResponse.json().details.field, "spec.elements.panel.spec.title");

  const repeatedReference = dashboard("repeated-reference");
  repeatedReference.spec.layout = {
    kind: "GridLayout",
    spec: { items: [gridLayoutItem("missing"), gridLayoutItem("missing")] },
  };
  const repeatedReferenceResponse = await app.inject({
    method: "POST",
    url: dashboardsPath,
    headers,
    payload: repeatedReference,
  });
  assert.equal(repeatedReferenceResponse.statusCode, 422);
  assert.equal(repeatedReferenceResponse.json().details.field, "spec.layout.spec.items[1].spec.element.name");

  const nestedRepeatedReference = dashboard("nested-repeated-reference");
  nestedRepeatedReference.spec.layout = {
    kind: "TabsLayout",
    spec: {
      tabs: [
        { kind: "TabsLayoutTab", spec: { layout: { kind: "GridLayout", spec: { items: [gridLayoutItem("same")] } } } },
        { kind: "TabsLayoutTab", spec: { layout: { kind: "GridLayout", spec: { items: [gridLayoutItem("same")] } } } },
      ],
    },
  };
  const nestedRepeatedReferenceResponse = await app.inject({
    method: "POST",
    url: dashboardsPath,
    headers,
    payload: nestedRepeatedReference,
  });
  assert.equal(nestedRepeatedReferenceResponse.statusCode, 422);
  assert.equal(
    nestedRepeatedReferenceResponse.json().details.field,
    "spec.layout.spec.tabs[1].spec.layout.spec.items[0].spec.element.name",
  );

  const repeatedPanelId = dashboard("repeated-panel-id");
  repeatedPanelId.spec.elements = { first: panelElement(7), second: panelElement(7) };
  const repeatedPanelIdResponse = await app.inject({
    method: "POST",
    url: dashboardsPath,
    headers,
    payload: repeatedPanelId,
  });
  assert.equal(repeatedPanelIdResponse.statusCode, 422);
  assert.equal(repeatedPanelIdResponse.json().details.field, "spec.elements.second.spec.id");

  const legacyDashboard = dashboard("legacy-duplicates");
  legacyDashboard.spec.elements = { first: panelElement(9), second: panelElement(9) };
  legacyDashboard.spec.layout = {
    kind: "GridLayout",
    spec: { items: [gridLayoutItem("first"), gridLayoutItem("first")] },
  };
  const legacyResource = resources.create(dashboardDefinition, "default", legacyDashboard);
  const preservedDuplicates = await app.inject({
    method: "PUT",
    url: `${dashboardsPath}/legacy-duplicates`,
    headers,
    payload: {
      ...legacyDashboard,
      metadata: { ...legacyDashboard.metadata, resourceVersion: legacyResource.metadata.resourceVersion },
    },
  });
  assert.equal(preservedDuplicates.statusCode, 200, preservedDuplicates.body);

  const addsLayoutDuplicate = await app.inject({
    method: "PUT",
    url: `${dashboardsPath}/legacy-duplicates`,
    headers,
    payload: {
      ...legacyDashboard,
      metadata: { ...legacyDashboard.metadata, resourceVersion: preservedDuplicates.json().metadata.resourceVersion },
      spec: {
        ...legacyDashboard.spec,
        layout: {
          kind: "GridLayout",
          spec: { items: [gridLayoutItem("first"), gridLayoutItem("first"), gridLayoutItem("first")] },
        },
      },
    },
  });
  assert.equal(addsLayoutDuplicate.statusCode, 422);
  assert.equal(addsLayoutDuplicate.json().details.field, "spec.layout.spec.items[2].spec.element.name");

  const addsPanelIdDuplicate = await app.inject({
    method: "PUT",
    url: `${dashboardsPath}/legacy-duplicates`,
    headers,
    payload: {
      ...legacyDashboard,
      metadata: { ...legacyDashboard.metadata, resourceVersion: preservedDuplicates.json().metadata.resourceVersion },
      spec: { ...legacyDashboard.spec, elements: { ...legacyDashboard.spec.elements, third: panelElement(9) } },
    },
  });
  assert.equal(addsPanelIdDuplicate.statusCode, 422);
  assert.equal(addsPanelIdDuplicate.json().details.field, "spec.elements.third.spec.id");
});

test("reads, saves, and deletes v2-backed dashboards through legacy routes", async (context) => {
  const { app } = await createResourcesApp(context);
  const dashboardsPath = "/apis/dashboard.grafana.app/v2/namespaces/default/dashboards";
  const headers = { authorization: basic() };
  const created = await app.inject({
    method: "POST",
    url: dashboardsPath,
    headers,
    payload: dashboard("legacy-view", "Legacy view"),
  });
  assert.equal(created.statusCode, 201, created.body);

  const unauthenticated = await app.inject({ method: "GET", url: "/api/dashboards/uid/legacy-view" });
  assert.equal(unauthenticated.statusCode, 401);

  const fetched = await app.inject({
    method: "GET",
    url: "/api/dashboards/uid/legacy-view?apiVersion=v2",
    headers,
  });
  assert.equal(fetched.statusCode, 200);
  assert.equal(fetched.json().dashboard.uid, "legacy-view");
  assert.equal(fetched.json().dashboard.version, created.json().metadata.generation);
  assert.equal(fetched.json().dashboard.title, "Legacy view");
  assert.equal(fetched.json().meta.apiVersion, "dashboard.grafana.app/v2");
  assert.equal(fetched.json().meta.canSave, true);

  const missingVersion = await app.inject({
    method: "POST",
    url: "/api/dashboards/db",
    headers,
    payload: {
      dashboard: {
        apiVersion: "dashboard.grafana.app/v2",
        kind: "Dashboard",
        metadata: { name: "legacy-view" },
        spec: { ...created.json().spec, title: "Unversioned title" },
      },
    },
  });
  assert.equal(missingVersion.statusCode, 409);

  const saved = await app.inject({
    method: "POST",
    url: "/api/dashboards/db",
    headers,
    payload: {
      dashboard: {
        apiVersion: "dashboard.grafana.app/v2",
        kind: "Dashboard",
        metadata: { name: "legacy-view" },
        spec: {
          ...created.json().spec,
          title: "Updated through legacy API",
          version: created.json().metadata.generation,
        },
      },
      folderUid: "general",
      message: "Saved through legacy API",
    },
  });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().status, "success");
  assert.equal(saved.json().uid, "legacy-view");
  assert.equal(saved.json().version, 2);

  const savedVersions = await app.inject({
    method: "GET",
    url: "/api/dashboards/uid/legacy-view/versions?limit=10",
    headers,
  });
  assert.equal(savedVersions.statusCode, 200, savedVersions.body);
  assert.deepEqual(savedVersions.json().versions.map((version: { version: number }) => version.version), [2, 1]);
  assert.equal(savedVersions.json().versions[0].data.title, "Updated through legacy API");

  const createdThroughLegacy = await app.inject({
    method: "POST",
    url: "/api/dashboards/db",
    headers,
    payload: {
      dashboard: {
        apiVersion: "dashboard.grafana.app/v2",
        kind: "Dashboard",
        metadata: { name: "created-through-legacy" },
        spec: { ...dashboard("created-through-legacy", "Created through legacy").spec, id: 9001 },
      },
    },
  });
  assert.equal(createdThroughLegacy.statusCode, 200, createdThroughLegacy.body);
  assert.equal(createdThroughLegacy.json().uid, "created-through-legacy");
  assert.equal(createdThroughLegacy.json().version, 1);
  assert.equal(createdThroughLegacy.json().id, 9001);
  const v2EnvelopeRead = await app.inject({
    method: "GET",
    url: "/api/dashboards/uid/created-through-legacy",
    headers,
  });
  assert.equal(v2EnvelopeRead.json().meta.apiVersion, "dashboard.grafana.app/v0alpha1");
  assert.equal(v2EnvelopeRead.json().dashboard.id, 9001);
  assert.equal(v2EnvelopeRead.json().dashboard.title, "Created through legacy");
  assert.equal(v2EnvelopeRead.json().dashboard.panels, undefined);
  const explicitV2Read = await app.inject({
    method: "GET",
    url: "/api/dashboards/uid/created-through-legacy?apiVersion=v2",
    headers,
  });
  assert.equal(explicitV2Read.json().meta.apiVersion, "dashboard.grafana.app/v2");
  assert.equal(explicitV2Read.json().dashboard.title, "Created through legacy");

  const deleted = await app.inject({
    method: "DELETE",
    url: "/api/dashboards/uid/legacy-view",
    headers,
  });
  assert.equal(deleted.statusCode, 200);
  assert.equal(deleted.json().uid, "legacy-view");
  assert.equal(deleted.json().message, "Dashboard Updated through legacy API deleted");

  const missing = await app.inject({ method: "GET", url: `${dashboardsPath}/legacy-view`, headers });
  assert.equal(missing.statusCode, 404);
});

test("returns a readable-dashboard tag cloud across native and classic saves", async (context) => {
  const { app } = await createResourcesApp(context);
  const headers = { authorization: basic() };
  const dashboardsPath = "/apis/dashboard.grafana.app/v2/namespaces/default/dashboards";
  const first = dashboard("tag-first", "Tag first");
  first.spec.tags = ["operations", "shared", "shared"];
  const second = dashboard("tag-second", "Tag second");
  second.spec.tags = ["shared", "latency"];
  for (const resource of [first, second]) {
    const created = await app.inject({ method: "POST", url: dashboardsPath, headers, payload: resource });
    assert.equal(created.statusCode, 201, created.body);
  }
  const classicCreated = await app.inject({
    method: "POST",
    url: "/api/dashboards/db",
    headers,
    payload: {
      dashboard: { id: null, title: "Classic tag source", uid: "classic-tag-source", tags: ["classic", "shared"] },
      folderUid: "general",
    },
  });
  assert.equal(classicCreated.statusCode, 200, classicCreated.body);

  const unauthenticated = await app.inject({ method: "GET", url: "/api/dashboards/tags" });
  assert.equal(unauthenticated.statusCode, 401);

  const tags = await app.inject({ method: "GET", url: "/api/dashboards/tags", headers });
  assert.equal(tags.statusCode, 200, tags.body);
  assert.deepEqual(tags.json(), [
    { term: "shared", count: 3 },
    { term: "classic", count: 1 },
    { term: "latency", count: 1 },
    { term: "operations", count: 1 },
  ]);
});

test("converts legacy dashboard IDs to UIDs and skips invalid or missing IDs", async (context) => {
  const { app } = await createResourcesApp(context);
  const headers = { authorization: basic() };
  const createDashboard = async (uid: string) => app.inject({
    method: "POST",
    url: "/api/dashboards/db",
    headers,
    payload: { dashboard: { title: `Dashboard ${uid}`, uid, tags: [] } },
  });
  const first = await createDashboard("id-lookup-first");
  const second = await createDashboard("id-lookup-second");
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(second.statusCode, 200, second.body);

  const converted = await app.inject({
    method: "GET",
    url: `/api/dashboards/ids/${first.json().id},invalid,999999,${second.json().id},${first.json().id}`,
    headers,
  });
  assert.equal(converted.statusCode, 200, converted.body);
  assert.deepEqual(converted.json(), ["id-lookup-first", "id-lookup-second", "id-lookup-first"]);
});

test("lists dashboard versions and restores a prior version as a new generation", async (context) => {
  const { app } = await createResourcesApp(context);
  const headers = { authorization: basic() };
  const foldersPath = "/apis/folder.grafana.app/v1/namespaces/default/folders";
  const folder = await app.inject({
    method: "POST",
    url: foldersPath,
    headers,
    payload: { metadata: { name: "history-folder" }, spec: { title: "History folder" } },
  });
  assert.equal(folder.statusCode, 201, folder.body);

  const dashboardsPath = "/apis/dashboard.grafana.app/v2/namespaces/default/dashboards";
  const created = await app.inject({
    method: "POST",
    url: dashboardsPath,
    headers,
    payload: dashboard("version-history", "First title", { "grafana.app/folder": "history-folder" }),
  });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.json().metadata.generation, 1);

  const updated = await app.inject({
    method: "PUT",
    url: `${dashboardsPath}/version-history`,
    headers,
    payload: {
      ...created.json(),
      metadata: { ...created.json().metadata, resourceVersion: created.json().metadata.resourceVersion },
      spec: { ...created.json().spec, title: "Second title" },
    },
  });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.equal(updated.json().metadata.generation, 2);

  const firstPage = await app.inject({
    method: "GET",
    url: "/api/dashboards/uid/version-history/versions?limit=1",
    headers,
  });
  assert.equal(firstPage.statusCode, 200, firstPage.body);
  assert.equal(firstPage.json().versions.length, 1);
  assert.equal(firstPage.json().versions[0].version, 2);
  assert.equal(firstPage.json().versions[0].uid, "version-history");
  assert.equal(firstPage.json().versions[0].data.title, "Second title");
  assert.notEqual(firstPage.json().continueToken, "");

  const secondPage = await app.inject({
    method: "GET",
    url: `/api/dashboards/uid/version-history/versions?limit=1&continueToken=${encodeURIComponent(firstPage.json().continueToken)}`,
    headers,
  });
  assert.equal(secondPage.statusCode, 200, secondPage.body);
  assert.equal(secondPage.json().versions.length, 1);
  assert.equal(secondPage.json().versions[0].version, 1);
  assert.equal(secondPage.json().versions[0].data.title, "First title");
  assert.equal(secondPage.json().continueToken, "");

  const versionOne = await app.inject({
    method: "GET",
    url: "/api/dashboards/uid/version-history/versions/1",
    headers,
  });
  assert.equal(versionOne.statusCode, 200, versionOne.body);
  assert.equal(versionOne.json().data.title, "First title");
  assert.equal(versionOne.json().createdBy, "admin");

  const restored = await app.inject({
    method: "POST",
    url: "/api/dashboards/uid/version-history/restore",
    headers,
    payload: { version: 1 },
  });
  assert.equal(restored.statusCode, 200, restored.body);
  assert.equal(restored.json().status, "success");
  assert.equal(restored.json().uid, "version-history");
  assert.equal(restored.json().version, 3);
  assert.equal(restored.json().folderUid, "history-folder");

  const current = await app.inject({
    method: "GET",
    url: `${dashboardsPath}/version-history`,
    headers,
  });
  assert.equal(current.statusCode, 200, current.body);
  assert.equal(current.json().spec.title, "First title");
  assert.equal(current.json().metadata.generation, 3);

  const restoredVersion = await app.inject({
    method: "GET",
    url: "/api/dashboards/uid/version-history/versions/3",
    headers,
  });
  assert.equal(restoredVersion.statusCode, 200, restoredVersion.body);
  assert.equal(restoredVersion.json().parentVersion, 2);
  assert.equal(restoredVersion.json().restoredFrom, 1);
  assert.equal(restoredVersion.json().message, "Restored from version 1");

  const restoreCurrent = await app.inject({
    method: "POST",
    url: "/api/dashboards/uid/version-history/restore",
    headers,
    payload: { version: 3 },
  });
  assert.equal(restoreCurrent.statusCode, 400);
});

test("round-trips classic dashboard JSON and keeps its legacy ID across v2 updates", async (context) => {
  const { app, dataSources } = await createResourcesApp(context);
  dataSources.create(1, { uid: "loki-default", name: "Loki", type: "loki" });
  dataSources.create(1, { uid: "prom-main", name: "Prometheus", type: "prometheus" });
  const headers = { authorization: basic() };
  const classicDashboard = {
    title: "Classic source dashboard",
    uid: "classic-source",
    id: 0,
    version: 0,
    description: "Kept with its legacy JSON representation",
    timezone: "utc",
    refresh: "30s",
    time: { from: "now-12h", to: "now" },
    timepicker: { hidden: false, refresh_intervals: ["30s", "1m"] },
    tags: ["legacy", "operations"],
    panels: [
      {
        id: 7,
        type: "timeseries",
        title: "Requests per second",
        gridPos: { x: 0, y: 0, w: 12, h: 8 },
        datasource: "Prometheus",
        targets: [
          { refId: "A", expr: "sum(rate(http_requests_total[5m]))", datasource: { uid: "prom-main" } },
          { refId: "B", expr: "up" },
        ],
        options: { legend: { showLegend: true } },
        fieldConfig: { defaults: { unit: "reqps" }, overrides: [] },
      },
      {
        id: 8,
        type: "row",
        title: "Shared panels",
        gridPos: { x: 0, y: 9, w: 24, h: 1 },
        panels: [{
          id: 9,
          type: "library-panel",
          title: "Service health",
          libraryPanel: { name: "Service health", uid: "service-health" },
          gridPos: { x: 0, y: 10, w: 12, h: 8 },
        }],
      },
    ],
    links: [{ title: "Runbook", type: "link", url: "https://example.test/runbook", icon: "external link", tooltip: "Open runbook" }],
    templating: { list: [
      {
        type: "custom",
        name: "environment",
        query: "prod,staging",
        current: { text: "prod", value: "prod" },
        options: [{ text: "prod", value: "prod", selected: true }, { text: "staging", value: "staging" }],
        multi: false,
        includeAll: false,
        hide: 0,
        skipUrlSync: false,
      },
      {
        type: "query",
        name: "service",
        query: { query: "label_values(http_requests_total, service)" },
        datasource: { uid: "prom-main" },
        current: { text: "api", value: "api" },
        options: [],
        refresh: 1,
        sort: "alphabeticalAsc",
        hide: 0,
        multi: false,
        includeAll: false,
        skipUrlSync: false,
      },
    ] },
    annotations: { list: [{
      name: "Deployments",
      enable: true,
      hide: false,
      iconColor: "#00a3ff",
      datasource: { uid: "missing-source" },
      target: { refId: "A", expr: "deployment_events_total" },
    }] },
  };
  const created = await app.inject({
    method: "POST",
    url: "/api/dashboards/db",
    headers,
    payload: { dashboard: classicDashboard, folderUid: "general" },
  });
  assert.equal(created.statusCode, 200, created.body);
  assert.equal(created.json().uid, "classic-source");
  assert.ok(created.json().id > 0);
  assert.equal(created.json().version, 1);

  const legacyRead = await app.inject({ method: "GET", url: "/api/dashboards/uid/classic-source", headers });
  assert.equal(legacyRead.statusCode, 200, legacyRead.body);
  assert.deepEqual(legacyRead.json().dashboard.panels, classicDashboard.panels);
  assert.deepEqual(legacyRead.json().dashboard.templating, classicDashboard.templating);
  assert.equal(legacyRead.json().dashboard.id, created.json().id);
  assert.equal(legacyRead.json().dashboard.version, 1);
  assert.equal(legacyRead.json().meta.apiVersion, "dashboard.grafana.app/v0alpha1");

  const dashboardsPath = "/apis/dashboard.grafana.app/v2/namespaces/default/dashboards/classic-source";
  const resourceRead = await app.inject({ method: "GET", url: dashboardsPath, headers });
  assert.equal(resourceRead.statusCode, 200, resourceRead.body);
  assert.equal(resourceRead.json().spec.layout.spec.rows[0].spec.hideHeader, true);
  assert.equal(resourceRead.json().spec.layout.spec.rows[0].spec.layout.spec.items[0].spec.element.name, "panel-7");
  assert.equal(resourceRead.json().spec.layout.spec.rows[1].spec.title, "Shared panels");
  assert.equal(resourceRead.json().spec.layout.spec.rows[1].spec.layout.spec.items[0].spec.element.name, "panel-9");
  assert.equal(resourceRead.json().spec.elements["panel-7"].spec.data.spec.queries[0].spec.query.spec.expr,
    "sum(rate(http_requests_total[5m]))");
  assert.equal(resourceRead.json().spec.elements["panel-7"].spec.data.spec.queries[0].spec.query.group, "prometheus");
  assert.equal(resourceRead.json().spec.elements["panel-7"].spec.data.spec.queries[1].spec.query.group, "prometheus");
  assert.equal(resourceRead.json().spec.elements["panel-9"].kind, "LibraryPanel");
  assert.equal(resourceRead.json().spec.variables[0].kind, "CustomVariable");
  assert.equal(resourceRead.json().spec.variables[1].kind, "QueryVariable");
  assert.equal(resourceRead.json().spec.variables[1].spec.query.group, "prometheus");
  assert.equal(resourceRead.json().spec.annotations[0].spec.name, "Deployments");
  assert.equal(resourceRead.json().spec.annotations[0].spec.query.group, "loki");

  const classicUpdated = await app.inject({
    method: "POST",
    url: "/api/dashboards/db",
    headers,
    payload: {
      dashboard: { ...legacyRead.json().dashboard, title: "Updated classic dashboard" },
      folderUid: "general",
    },
  });
  assert.equal(classicUpdated.statusCode, 200, classicUpdated.body);
  assert.equal(classicUpdated.json().id, created.json().id);
  assert.equal(classicUpdated.json().version, 2);

  const afterClassicUpdate = await app.inject({ method: "GET", url: "/api/dashboards/uid/classic-source", headers });
  assert.equal(afterClassicUpdate.json().dashboard.title, "Updated classic dashboard");
  assert.deepEqual(afterClassicUpdate.json().dashboard.panels, classicDashboard.panels);

  const latestResource = await app.inject({ method: "GET", url: dashboardsPath, headers });
  assert.equal(latestResource.statusCode, 200, latestResource.body);
  const v2Update = await app.inject({
    method: "PUT",
    url: dashboardsPath,
    headers,
    payload: {
      ...latestResource.json(),
      metadata: { ...latestResource.json().metadata, resourceVersion: latestResource.json().metadata.resourceVersion },
      spec: { ...latestResource.json().spec, title: "Updated through v2" },
    },
  });
  assert.equal(v2Update.statusCode, 200, v2Update.body);
  const afterV2Update = await app.inject({ method: "GET", url: "/api/dashboards/uid/classic-source", headers });
  assert.equal(afterV2Update.json().dashboard.title, "Updated through v2");
  assert.equal(afterV2Update.json().dashboard.id, created.json().id);
  assert.equal(afterV2Update.json().meta.apiVersion, "dashboard.grafana.app/v0alpha1");
  assert.equal(afterV2Update.json().dashboard.panels[0].title, "Requests per second");
  assert.equal(afterV2Update.json().dashboard.panels[0].targets[0].expr, "sum(rate(http_requests_total[5m]))");
  assert.equal(afterV2Update.json().dashboard.panels[2].type, "library-panel-ref");
  assert.equal(afterV2Update.json().dashboard.templating.list[1].query.query, "label_values(http_requests_total, service)");

  const classicResave = await app.inject({
    method: "POST",
    url: "/api/dashboards/db",
    headers,
    payload: {
      dashboard: {
        ...classicDashboard,
        id: created.json().id,
        version: afterV2Update.json().dashboard.version,
        title: "Saved back through classic",
      },
      overwrite: true,
      folderUid: "general",
    },
  });
  assert.equal(classicResave.statusCode, 200, classicResave.body);
  assert.equal(classicResave.json().id, created.json().id);
  const finalRead = await app.inject({ method: "GET", url: "/api/dashboards/uid/classic-source", headers });
  assert.equal(finalRead.json().dashboard.title, "Saved back through classic");
  assert.equal(finalRead.json().meta.apiVersion, "dashboard.grafana.app/v0alpha1");

  const versions = await app.inject({
    method: "GET",
    url: "/api/dashboards/uid/classic-source/versions?limit=10",
    headers,
  });
  assert.equal(versions.statusCode, 200, versions.body);
  assert.deepEqual(versions.json().versions.map((version: { version: number }) => version.version), [4, 3, 2, 1]);
});

test("stores v1beta1 library panels and applies their repeat settings to classic references", async (context) => {
  const { app } = await createResourcesApp(context);
  const headers = { authorization: basic() };
  const libraryPanelsPath = "/apis/dashboard.grafana.app/v1beta1/namespaces/default/librarypanels";
  const libraryPanel = {
    apiVersion: "dashboard.grafana.app/v1beta1",
    kind: "LibraryPanel",
    metadata: { name: "repeatable-panel" },
    spec: {
      title: "Repeatable panel",
      panel: {
        type: "timeseries",
        repeat: "service",
        repeatDirection: "h",
        maxPerRow: 4,
        targets: [],
        options: {},
      },
    },
  };
  const created = await app.inject({
    method: "POST",
    url: libraryPanelsPath,
    headers,
    payload: libraryPanel,
  });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.json().spec.panel.repeat, "service");
  assert.deepEqual(created.json().status, {});

  const discovery = await app.inject({ method: "GET", url: "/apis/dashboard.grafana.app/v1beta1/", headers });
  assert.equal(discovery.statusCode, 200);
  assert.equal(discovery.json().resources.some((resource: { name: string }) => resource.name === "librarypanels"), true);

  const invalid = await app.inject({
    method: "POST",
    url: libraryPanelsPath,
    headers,
    payload: {
      ...libraryPanel,
      metadata: { name: "invalid-library-panel" },
      spec: { title: "Invalid", panel: { options: {} } },
    },
  });
  assert.equal(invalid.statusCode, 422);
  assert.equal(invalid.json().details.field, "spec.panel.type");

  const dashboardCreated = await app.inject({
    method: "POST",
    url: "/api/dashboards/db",
    headers,
    payload: {
      dashboard: {
        title: "Library repeat lookup",
        uid: "library-repeat-lookup",
        panels: [
          {
            id: 1,
            type: "library-panel-ref",
            title: "From definition",
            libraryPanel: { uid: "repeatable-panel", name: "Repeatable panel" },
          },
          {
            id: 2,
            type: "library-panel-ref",
            title: "Instance override",
            repeat: "team",
            repeatDirection: "v",
            maxPerRow: 2,
            libraryPanel: { uid: "repeatable-panel", name: "Repeatable panel" },
          },
        ],
      },
    },
  });
  assert.equal(dashboardCreated.statusCode, 200, dashboardCreated.body);

  const dashboardResource = await app.inject({
    method: "GET",
    url: "/apis/dashboard.grafana.app/v2/namespaces/default/dashboards/library-repeat-lookup",
    headers,
  });
  assert.equal(dashboardResource.statusCode, 200, dashboardResource.body);
  const items = dashboardResource.json().spec.layout.spec.items;
  assert.deepEqual(items[0].spec.repeat, { mode: "variable", value: "service", direction: "h", maxPerRow: 4 });
  assert.deepEqual(items[1].spec.repeat, { mode: "variable", value: "team", direction: "v", maxPerRow: 2 });
});

test("round-trips library panels between v0alpha1 and v1beta1", async (context) => {
  const { app } = await createResourcesApp(context);
  const headers = { authorization: basic() };
  const alphaCollection = "/apis/dashboard.grafana.app/v0alpha1/namespaces/default/librarypanels";
  const betaCollection = "/apis/dashboard.grafana.app/v1beta1/namespaces/default/librarypanels";
  const alphaDiscovery = await app.inject({
    method: "GET",
    url: "/apis/dashboard.grafana.app/v0alpha1",
    headers,
  });
  assert.equal(alphaDiscovery.statusCode, 200);
  assert.equal(alphaDiscovery.json().groupVersion, "dashboard.grafana.app/v0alpha1");
  assert.equal(alphaDiscovery.json().resources.some((resource: { name: string }) => resource.name === "librarypanels/status"), true);

  const created = await app.inject({
    method: "POST",
    url: alphaCollection,
    headers,
    payload: {
      apiVersion: "dashboard.grafana.app/v0alpha1",
      kind: "LibraryPanel",
      metadata: { name: "alpha-panel" },
      spec: {
        type: "timeseries",
        title: "Alpha panel",
        panelTitle: "Panel title",
        pluginVersion: "11.2.0",
        description: "Shared panel description",
        options: { legend: { displayMode: "list" } },
        fieldConfig: { defaults: { unit: "ms" }, overrides: [] },
        datasource: { type: "prometheus", uid: "prom-main" },
        gridPos: { x: 1, y: 2, w: 24, h: 8 },
        transparent: true,
        links: [{ title: "Documentation", url: "https://grafana.com/docs" }],
        targets: [{ refId: "A", datasource: "prom-main", maxDataPoints: "15", pluginData: { keep: true } }],
        additionalProperties: { repeat: "service", repeatDirection: "h", maxPerRow: 3, pluginData: { keep: true } },
      },
      status: { warnings: ["Preserved during conversion"] },
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  const alpha = created.json();
  assert.deepEqual(alpha.spec.additionalProperties, {
    repeat: "service",
    repeatDirection: "h",
    maxPerRow: 3,
    pluginData: { keep: true },
  });
  assert.deepEqual(alpha.status.missing, alpha.spec.additionalProperties);
  assert.deepEqual(alpha.status.warnings, ["Preserved during conversion"]);
  assert.deepEqual(alpha.spec.targets[0], {
    refId: "A",
    datasource: { type: "", uid: "prom-main" },
    maxDataPoints: 15,
    pluginData: { keep: true },
  });
  const legacyRead = await app.inject({ method: "GET", url: "/api/library-elements/alpha-panel", headers });
  assert.equal(legacyRead.statusCode, 200, legacyRead.body);
  assert.equal(legacyRead.json().result.meta.createdBy.id > 0, true);

  const betaRead = await app.inject({
    method: "GET",
    url: `${betaCollection}/alpha-panel`,
    headers,
  });
  assert.equal(betaRead.statusCode, 200, betaRead.body);
  assert.equal(betaRead.json().spec.panel.repeat, "service");
  assert.deepEqual(betaRead.json().spec.panel.options, { legend: { displayMode: "list" } });
  assert.equal(betaRead.json().spec.panel.title, "Panel title");
  assert.deepEqual(betaRead.json().status.warnings, ["Preserved during conversion"]);

  const patched = await app.inject({
    method: "PATCH",
    url: `${alphaCollection}/alpha-panel`,
    headers,
    payload: { spec: { description: "Updated via alpha" } },
  });
  assert.equal(patched.statusCode, 200, patched.body);
  const betaAfterPatch = await app.inject({
    method: "GET",
    url: `${betaCollection}/alpha-panel`,
    headers,
  });
  assert.equal(betaAfterPatch.json().spec.panel.description, "Updated via alpha");
  assert.equal(betaAfterPatch.json().spec.panel.repeat, "service");
  assert.deepEqual(betaAfterPatch.json().spec.panel.pluginData, { keep: true });

  const alphaStatus = await app.inject({
    method: "PATCH",
    url: `${alphaCollection}/alpha-panel/status`,
    headers,
    payload: {
      metadata: { resourceVersion: betaAfterPatch.json().metadata.resourceVersion },
      status: { warnings: ["Reviewed in alpha"] },
    },
  });
  assert.equal(alphaStatus.statusCode, 200, alphaStatus.body);
  assert.deepEqual(alphaStatus.json().status.warnings, ["Reviewed in alpha"]);
  assert.deepEqual(alphaStatus.json().status.missing, alphaStatus.json().spec.additionalProperties);

  const betaCreated = await app.inject({
    method: "POST",
    url: betaCollection,
    headers,
    payload: {
      apiVersion: "dashboard.grafana.app/v1beta1",
      kind: "LibraryPanel",
      metadata: { name: "beta-panel" },
      spec: {
        title: "Beta panel",
        panel: {
          type: "timeseries",
          gridPos: { x: 2, y: 3 },
          targets: [{ refId: "B", datasource: "legacy-source", maxDataPoints: null, pluginData: { maxDataPoints: null } }],
        },
      },
    },
  });
  assert.equal(betaCreated.statusCode, 201, betaCreated.body);
  const alphaRead = await app.inject({
    method: "GET",
    url: `${alphaCollection}/beta-panel`,
    headers,
  });
  assert.equal(alphaRead.statusCode, 200, alphaRead.body);
  assert.deepEqual(alphaRead.json().spec.targets[0], {
    refId: "B",
    datasource: { type: "", uid: "legacy-source" },
    pluginData: { maxDataPoints: null },
  });
  assert.deepEqual(alphaRead.json().spec.gridPos, { x: 2, y: 3, h: 9, w: 12 });

  const collectionDeleted = await app.inject({
    method: "DELETE",
    url: `${alphaCollection}?fieldSelector=metadata.name%3Dbeta-panel`,
    headers,
  });
  assert.equal(collectionDeleted.statusCode, 200, collectionDeleted.body);
  assert.equal(collectionDeleted.json().details.deleted, 1);

  const dashboardCreated = await app.inject({
    method: "POST",
    url: "/api/dashboards/db",
    headers,
    payload: {
      dashboard: {
        title: "Alpha library reference",
        uid: "alpha-library-reference",
        panels: [{
          id: 1,
          type: "library-panel-ref",
          title: "From alpha definition",
          libraryPanel: { uid: "alpha-panel", name: "Alpha panel" },
        }],
      },
    },
  });
  assert.equal(dashboardCreated.statusCode, 200, dashboardCreated.body);
  const dashboard = await app.inject({
    method: "GET",
    url: "/apis/dashboard.grafana.app/v2/namespaces/default/dashboards/alpha-library-reference",
    headers,
  });
  assert.equal(dashboard.json().spec.layout.spec.items[0].spec.repeat.value, "service");

  const invalid = await app.inject({
    method: "POST",
    url: alphaCollection,
    headers,
    payload: {
      apiVersion: "dashboard.grafana.app/v0alpha1",
      kind: "LibraryPanel",
      metadata: { name: "invalid-alpha-panel" },
      spec: { type: "timeseries" },
    },
  });
  assert.equal(invalid.statusCode, 422);
  assert.equal(invalid.json().details.field, "spec.options");

  const invalidStorageShape = await app.inject({
    method: "POST",
    url: betaCollection,
    headers,
    payload: {
      apiVersion: "dashboard.grafana.app/v1beta1",
      kind: "LibraryPanel",
      metadata: { name: "unsupported-grid-field" },
      spec: { title: "Unsupported grid field", panel: { type: "timeseries", gridPos: { static: true } } },
    },
  });
  assert.equal(invalidStorageShape.statusCode, 422);
  assert.equal(invalidStorageShape.json().details.field, "spec.panel.gridPos.static");
});

test("serves the legacy library-element API with searches, versions, and dashboard connections", async (context) => {
  const { app } = await createResourcesApp(context);
  const headers = { authorization: basic() };
  const created = await app.inject({
    method: "POST",
    url: "/api/library-elements",
    headers,
    payload: {
      uid: "legacy-panel",
      folderUid: "",
      name: "Service health panel",
      kind: 1,
      model: {
        type: "timeseries",
        title: "Health over time",
        description: "Shared service health view",
        options: { legend: { displayMode: "list" } },
        fieldConfig: { defaults: { unit: "percent" }, overrides: [] },
        targets: [{ refId: "A", expr: "up", datasource: "prom-main", maxDataPoints: null, pluginData: { maxDataPoints: null } }],
      },
    },
  });
  assert.equal(created.statusCode, 200, created.body);
  assert.equal(created.json().result.uid, "legacy-panel");
  assert.equal(created.json().result.name, "Service health panel");
  assert.equal(created.json().result.version, 1);
  assert.equal(created.json().result.meta.createdBy.id > 0, true);
  assert.equal(created.json().result.model.title, "Health over time");
  assert.deepEqual(created.json().result.model.libraryPanel, { name: "Service health panel", uid: "legacy-panel" });

  const folderCreated = await app.inject({
    method: "POST",
    url: "/apis/folder.grafana.app/v1/namespaces/default/folders",
    headers,
    payload: {
      apiVersion: "folder.grafana.app/v1",
      kind: "Folder",
      metadata: { name: "library-folder", labels: { "grafana.app/deprecatedInternalID": "7" } },
      spec: { title: "Library panels" },
    },
  });
  assert.equal(folderCreated.statusCode, 201, folderCreated.body);
  const folderPanelCreated = await app.inject({
    method: "POST",
    url: "/api/library-elements",
    headers,
    payload: {
      uid: "folder-panel",
      folderId: 7,
      name: "Folder library panel",
      kind: 1,
      model: { type: "stat", options: {}, fieldConfig: {} },
    },
  });
  assert.equal(folderPanelCreated.statusCode, 200, folderPanelCreated.body);
  assert.equal(folderPanelCreated.json().result.meta.folderName, "Library panels");
  assert.equal(folderPanelCreated.json().result.folderUid, "library-folder");
  assert.equal(folderPanelCreated.json().result.folderId, 7);

  const byUid = await app.inject({ method: "GET", url: "/api/library-elements/legacy-panel", headers });
  assert.equal(byUid.statusCode, 200, byUid.body);
  assert.deepEqual(byUid.json().result.model.targets, [{
    refId: "A",
    expr: "up",
    datasource: { type: "", uid: "prom-main" },
    pluginData: { maxDataPoints: null },
  }]);

  const byName = await app.inject({ method: "GET", url: "/api/library-elements/name/Service%20health%20panel", headers });
  assert.equal(byName.statusCode, 200, byName.body);
  assert.equal(byName.json().result.length, 1);

  const list = await app.inject({
    method: "GET",
    url: "/api/library-elements?perPage=1&page=1&kind=1&typeFilter=timeseries&searchString=service%20health",
    headers,
  });
  assert.equal(list.statusCode, 200, list.body);
  assert.equal(list.json().result.totalCount, 1);
  assert.equal(list.json().result.elements[0].uid, "legacy-panel");
  const folderFiltered = await app.inject({
    method: "GET",
    url: "/api/library-elements?folderFilterUIDs=library-folder",
    headers,
  });
  assert.equal(folderFiltered.statusCode, 200, folderFiltered.body);
  assert.deepEqual(folderFiltered.json().result.elements.map((element: { uid: string }) => element.uid), ["folder-panel"]);
  const numericFolderFiltered = await app.inject({ method: "GET", url: "/api/library-elements?folderFilter=7", headers });
  assert.deepEqual(numericFolderFiltered.json().result.elements.map((element: { uid: string }) => element.uid), ["folder-panel"]);
  const rootFiltered = await app.inject({ method: "GET", url: "/api/library-elements?folderFilter=0", headers });
  assert.deepEqual(rootFiltered.json().result.elements.map((element: { uid: string }) => element.uid), ["legacy-panel"]);
  const excluded = await app.inject({ method: "GET", url: "/api/library-elements?excludeUid=legacy-panel", headers });
  assert.deepEqual(excluded.json().result.elements.map((element: { uid: string }) => element.uid), ["folder-panel"]);

  const updated = await app.inject({
    method: "PATCH",
    url: "/api/library-elements/legacy-panel",
    headers,
    payload: { name: "Updated service panel", kind: 1, version: 1 },
  });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.equal(updated.json().result.version, 2);
  assert.equal(updated.json().result.model.title, "Health over time");
  assert.equal(updated.json().result.meta.updatedBy.id > 0, true);

  const missingVersion = await app.inject({
    method: "PATCH",
    url: "/api/library-elements/legacy-panel",
    headers,
    payload: { name: "Missing version", kind: 1 },
  });
  assert.equal(missingVersion.statusCode, 412);

  const staleUpdate = await app.inject({
    method: "PATCH",
    url: "/api/library-elements/legacy-panel",
    headers,
    payload: { name: "Stale name", kind: 1, version: 1 },
  });
  assert.equal(staleUpdate.statusCode, 412);

  const dashboardCreated = await app.inject({
    method: "POST",
    url: "/api/dashboards/db",
    headers,
    payload: {
      dashboard: {
        title: "Library panel consumer",
        uid: "library-panel-consumer",
        panels: [{
          id: 1,
          type: "library-panel-ref",
          title: "Shared service panel",
          libraryPanel: { uid: "legacy-panel", name: "Updated service panel" },
        }],
      },
    },
  });
  assert.equal(dashboardCreated.statusCode, 200, dashboardCreated.body);

  const connections = await app.inject({
    method: "GET",
    url: "/api/library-elements/legacy-panel/connections/",
    headers,
  });
  assert.equal(connections.statusCode, 200, connections.body);
  assert.equal(connections.json().result.length, 1);
  assert.equal(connections.json().result[0].connectionUid, "library-panel-consumer");

  const connectedList = await app.inject({ method: "GET", url: "/api/library-elements?searchString=updated", headers });
  assert.equal(connectedList.json().result.elements[0].meta.connectedDashboards, 1);

  const blockedDelete = await app.inject({ method: "DELETE", url: "/api/library-elements/legacy-panel", headers });
  assert.equal(blockedDelete.statusCode, 403);

  const dashboardDeleted = await app.inject({
    method: "DELETE",
    url: "/api/dashboards/uid/library-panel-consumer",
    headers,
  });
  assert.equal(dashboardDeleted.statusCode, 200, dashboardDeleted.body);
  const deleted = await app.inject({ method: "DELETE", url: "/api/library-elements/legacy-panel", headers });
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.deepEqual(deleted.json(), { message: "Library element deleted", id: 0 });
});

test("enforces API authentication, organization namespaces, and viewer permissions", async (context) => {
  const { app, database, users } = await createResourcesApp(context);
  const now = new Date().toISOString();
  database.run("INSERT INTO grafana_org (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)", 2, "Second Org", now, now);
  await users.createUser({
    login: "viewer",
    email: "viewer@example.test",
    password: "viewer-password",
    organizationId: 1,
    role: "Viewer",
  });
  const folderPath = "/apis/folder.grafana.app/v1/namespaces/default/folders";

  const anonymous = await app.inject({ method: "GET", url: folderPath });
  assert.equal(anonymous.statusCode, 401);
  assert.equal(anonymous.headers["www-authenticate"], 'Basic realm="Grafana"');

  const read = await app.inject({ method: "GET", url: folderPath, headers: { authorization: basic("viewer", "viewer-password") } });
  assert.equal(read.statusCode, 200);

  const login = await app.inject({ method: "POST", url: "/login", payload: { user: "admin", password: "admin" } });
  assert.equal(login.statusCode, 200);
  const sessionCookie = (login.headers["set-cookie"] as string).split(";", 1)[0];
  const sessionRead = await app.inject({ method: "GET", url: folderPath, headers: { cookie: sessionCookie } });
  assert.equal(sessionRead.statusCode, 200);

  const write = await app.inject({
    method: "POST",
    url: folderPath,
    headers: { authorization: basic("viewer", "viewer-password") },
    payload: { metadata: { name: "viewer-folder" }, spec: { title: "Viewer folder" } },
  });
  assert.equal(write.statusCode, 403);

  const wrongOrganization = await app.inject({
    method: "GET",
    url: "/apis/folder.grafana.app/v1/namespaces/org-2/folders",
    headers: { authorization: basic("viewer", "viewer-password") },
  });
  assert.equal(wrongOrganization.statusCode, 403);

  const adminCrossOrg = await app.inject({
    method: "GET",
    url: "/apis/folder.grafana.app/v1/namespaces/org-2/folders",
    headers: { authorization: basic() },
  });
  assert.equal(adminCrossOrg.statusCode, 200);

  const missingOrganization = await app.inject({
    method: "GET",
    url: "/apis/folder.grafana.app/v1/namespaces/org-99/folders",
    headers: { authorization: basic() },
  });
  assert.equal(missingOrganization.statusCode, 404);

  const malformedJson = await app.inject({
    method: "POST",
    url: folderPath,
    headers: { authorization: basic(), "content-type": "application/json" },
    payload: "{",
  });
  assert.equal(malformedJson.statusCode, 400);
  assert.equal(malformedJson.json().kind, "Status");
  assert.equal(typeof malformedJson.json().message, "string");
});

test("supports generated resource names and rejects malformed selectors", async (context) => {
  const { app } = await createResourcesApp(context);
  const folderPath = "/apis/folder.grafana.app/v1/namespaces/default/folders";
  const generated = await app.inject({
    method: "POST",
    url: folderPath,
    headers: { authorization: basic() },
    payload: { metadata: { generateName: "auto-" }, spec: { title: "Generated" } },
  });
  assert.equal(generated.statusCode, 201);
  assert.match(generated.json().metadata.name, /^auto-[0-9a-f]{8}$/);

  const malformed = await app.inject({
    method: "GET",
    url: `${folderPath}?labelSelector=${encodeURIComponent("team in (ops, platform")}`,
    headers: { authorization: basic() },
  });
  assert.equal(malformed.statusCode, 400);
});

test("preserves folder tree integrity and avoids writes for invalid parent references", async (context) => {
  const { app } = await createResourcesApp(context);
  const folderPath = "/apis/folder.grafana.app/v1/namespaces/default/folders";
  const dashboardsPath = "/apis/dashboard.grafana.app/v2/namespaces/default/dashboards";
  const headers = { authorization: basic() };
  for (const name of ["root-folder", "child-folder"]) {
    const created = await app.inject({
      method: "POST",
      url: folderPath,
      headers,
      payload: {
        metadata: {
          name,
          ...(name === "child-folder" ? { annotations: { "grafana.app/folder": "root-folder" } } : {}),
        },
        spec: { title: name },
      },
    });
    assert.equal(created.statusCode, 201, created.body);
  }

  const cycle = await app.inject({
    method: "PUT",
    url: `${folderPath}/root-folder`,
    headers,
    payload: {
      metadata: {
        name: "root-folder",
        annotations: { "grafana.app/folder": "child-folder" },
      },
      spec: { title: "Root folder" },
    },
  });
  assert.equal(cycle.statusCode, 400);

  const missingParent = await app.inject({
    method: "POST",
    url: dashboardsPath,
    headers,
    payload: dashboard("orphan", "Orphan", { "grafana.app/folder": "missing-folder" }),
  });
  assert.equal(missingParent.statusCode, 404);
  const list = await app.inject({ method: "GET", url: dashboardsPath, headers });
  assert.deepEqual(list.json().items, []);
});

test("deletes legacy folder trees with nested dashboards", async (context) => {
  const { app } = await createResourcesApp(context);
  const headers = { authorization: basic() };
  const foldersPath = "/apis/folder.grafana.app/v1/namespaces/default/folders";
  const dashboardsPath = "/apis/dashboard.grafana.app/v2/namespaces/default/dashboards";
  const generalDelete = await app.inject({ method: "DELETE", url: "/api/folders/general", headers });
  assert.equal(generalDelete.statusCode, 400, generalDelete.body);
  for (const [name, parentUid] of [["delete-root", ""], ["delete-child", "delete-root"]]) {
    const created = await app.inject({
      method: "POST",
      url: foldersPath,
      headers,
      payload: {
        metadata: { name, ...(parentUid ? { annotations: { "grafana.app/folder": parentUid } } : {}) },
        spec: { title: name },
      },
    });
    assert.equal(created.statusCode, 201, created.body);
  }
  const createdDashboard = await app.inject({
    method: "POST",
    url: dashboardsPath,
    headers,
    payload: dashboard("nested-dashboard", "Nested dashboard", { "grafana.app/folder": "delete-child" }),
  });
  assert.equal(createdDashboard.statusCode, 201, createdDashboard.body);

  const deleted = await app.inject({ method: "DELETE", url: "/api/folders/delete-root", headers });
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.deepEqual(deleted.json(), { message: "Folder deleted" });
  for (const [path, label] of [
    [`${foldersPath}/delete-root`, "root folder"],
    [`${foldersPath}/delete-child`, "child folder"],
    [`${dashboardsPath}/nested-dashboard`, "dashboard"],
  ]) {
    const removed = await app.inject({ method: "GET", url: path, headers });
    assert.equal(removed.statusCode, 404, `${label} should be removed`);
  }
});

test("rolls back a folder cascade when a child resource delete fails", async (context) => {
  const { app, database } = await createResourcesApp(context);
  const headers = { authorization: basic() };
  const folderUid = "atomic-folder";
  const folder = await app.inject({
    method: "POST",
    url: "/apis/folder.grafana.app/v1/namespaces/default/folders",
    headers,
    payload: {
      metadata: { name: folderUid, labels: { "grafana.app/deprecatedInternalID": "7" } },
      spec: { title: "Atomic folder" },
    },
  });
  assert.equal(folder.statusCode, 201, folder.body);
  const panel = await app.inject({
    method: "POST",
    url: "/api/library-elements",
    headers,
    payload: {
      uid: "atomic-panel",
      folderId: 7,
      name: "Atomic panel",
      kind: 1,
      model: { type: "stat", options: {}, fieldConfig: {} },
    },
  });
  assert.equal(panel.statusCode, 200, panel.body);
  const dashboardPath = "/apis/dashboard.grafana.app/v2/namespaces/default/dashboards/atomic-dashboard";
  const dashboardCreated = await app.inject({
    method: "POST",
    url: "/apis/dashboard.grafana.app/v2/namespaces/default/dashboards",
    headers,
    payload: dashboard("atomic-dashboard", "Atomic dashboard", { "grafana.app/folder": folderUid }),
  });
  assert.equal(dashboardCreated.statusCode, 201, dashboardCreated.body);

  database.exec(`
    CREATE TRIGGER reject_atomic_dashboard_delete
    BEFORE DELETE ON grafana_resource
    WHEN OLD.group_name = 'dashboard.grafana.app'
      AND OLD.resource_name = 'dashboards'
      AND OLD.name = 'atomic-dashboard'
    BEGIN
      SELECT RAISE(ABORT, 'simulated dashboard delete failure');
    END;
  `);
  const failedDelete = await app.inject({ method: "DELETE", url: `/api/folders/${folderUid}`, headers });
  assert.equal(failedDelete.statusCode, 500, failedDelete.body);
  assert.equal((await app.inject({
    method: "GET",
    url: "/apis/folder.grafana.app/v1/namespaces/default/folders/atomic-folder",
    headers,
  })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: "/api/library-elements/atomic-panel", headers })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: dashboardPath, headers })).statusCode, 200);
});

test("protects folder rules unless forced and deletes rule sequences with the folder", async (context) => {
  const { app } = await createResourcesApp(context);
  const headers = { authorization: basic() };
  const foldersPath = "/apis/folder.grafana.app/v1/namespaces/default/folders";
  const rulesPath = "/apis/rules.alerting.grafana.app/v1beta1/namespaces/default/alertrules";
  const recordingRulesPath = "/apis/rules.alerting.grafana.app/v1beta1/namespaces/default/recordingrules";
  const sequencesPath = "/apis/rules.alerting.grafana.app/v1beta1/namespaces/default/rulesequences";
  const folderUid = "rules-to-delete";
  const folder = await app.inject({
    method: "POST",
    url: foldersPath,
    headers,
    payload: { metadata: { name: folderUid }, spec: { title: "Rules to delete" } },
  });
  assert.equal(folder.statusCode, 201, folder.body);
  const rule = await app.inject({
    method: "POST",
    url: rulesPath,
    headers,
    payload: {
      apiVersion: "rules.alerting.grafana.app/v1beta1",
      kind: "AlertRule",
      metadata: { name: "delete-alert-rule", annotations: { "grafana.app/folder": folderUid } },
      spec: {
        title: "CPU is high",
        trigger: { interval: "1m" },
        noDataState: "NoData",
        execErrState: "Error",
        expressions: { A: { source: true, model: { expr: "up" } } },
      },
    },
  });
  assert.equal(rule.statusCode, 201, rule.body);
  const recordingRule = await app.inject({
    method: "POST",
    url: recordingRulesPath,
    headers,
    payload: {
      apiVersion: "rules.alerting.grafana.app/v1beta1",
      kind: "RecordingRule",
      metadata: { name: "delete-recording-rule", annotations: { "grafana.app/folder": folderUid } },
      spec: {
        title: "CPU rate",
        metric: "node_cpu:rate1m",
        targetDatasourceUID: "prometheus",
        trigger: { interval: "1m" },
        expressions: { A: { source: true, model: { expr: "rate(cpu_total[1m])" } } },
      },
    },
  });
  assert.equal(recordingRule.statusCode, 201, recordingRule.body);
  const sequence = await app.inject({
    method: "POST",
    url: sequencesPath,
    headers,
    payload: {
      apiVersion: "rules.alerting.grafana.app/v1beta1",
      kind: "RuleSequence",
      metadata: { name: "delete-sequence", annotations: { "grafana.app/folder": folderUid } },
      spec: {
        trigger: { interval: "1m" },
        recordingRules: [{ name: "delete-recording-rule" }],
        alertRules: [{ name: "delete-alert-rule" }],
      },
    },
  });
  assert.equal(sequence.statusCode, 201, sequence.body);

  const blocked = await app.inject({ method: "DELETE", url: `/api/folders/${folderUid}`, headers });
  assert.equal(blocked.statusCode, 400, blocked.body);
  assert.equal((await app.inject({ method: "GET", url: `${foldersPath}/${folderUid}`, headers })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: `${rulesPath}/delete-alert-rule`, headers })).statusCode, 200);

  const forced = await app.inject({
    method: "DELETE",
    url: `/api/folders/${folderUid}?forceDeleteRules=true`,
    headers,
  });
  assert.equal(forced.statusCode, 200, forced.body);
  for (const path of [
    `${foldersPath}/${folderUid}`,
    `${rulesPath}/delete-alert-rule`,
    `${recordingRulesPath}/delete-recording-rule`,
    `${sequencesPath}/delete-sequence`,
  ]) {
    assert.equal((await app.inject({ method: "GET", url: path, headers })).statusCode, 404, path);
  }

  const emptyFolder = await app.inject({
    method: "POST",
    url: foldersPath,
    headers,
    payload: { metadata: { name: "empty-folder" }, spec: { title: "Empty folder" } },
  });
  assert.equal(emptyFolder.statusCode, 201, emptyFolder.body);
  const invalidFlag = await app.inject({
    method: "DELETE",
    url: "/api/folders/empty-folder?forceDeleteRules=perhaps",
    headers,
  });
  assert.equal(invalidFlag.statusCode, 200, invalidFlag.body);
});

test("keeps a folder when one of its library panels is connected to a dashboard", async (context) => {
  const { app } = await createResourcesApp(context);
  const headers = { authorization: basic() };
  const createdFolder = await app.inject({
    method: "POST",
    url: "/apis/folder.grafana.app/v1/namespaces/default/folders",
    headers,
    payload: {
      metadata: { name: "connected-folder", labels: { "grafana.app/deprecatedInternalID": "7" } },
      spec: { title: "Connected panels" },
    },
  });
  assert.equal(createdFolder.statusCode, 201, createdFolder.body);
  const createdPanel = await app.inject({
    method: "POST",
    url: "/api/library-elements",
    headers,
    payload: {
      uid: "connected-panel",
      folderId: 7,
      name: "Connected panel",
      kind: 1,
      model: { type: "stat", options: {}, fieldConfig: {} },
    },
  });
  assert.equal(createdPanel.statusCode, 200, createdPanel.body);
  const createdDashboard = await app.inject({
    method: "POST",
    url: "/api/dashboards/db",
    headers,
    payload: {
      dashboard: {
        title: "External library connection",
        uid: "external-library-connection",
        panels: [{
          id: 1,
          type: "library-panel-ref",
          title: "Connected panel instance",
          libraryPanel: { uid: "connected-panel", name: "Connected panel" },
        }],
      },
    },
  });
  assert.equal(createdDashboard.statusCode, 200, createdDashboard.body);

  const blocked = await app.inject({ method: "DELETE", url: "/api/folders/connected-folder", headers });
  assert.equal(blocked.statusCode, 403, blocked.body);
  assert.match(blocked.json().message, /library elements in use/);
  assert.equal((await app.inject({ method: "GET", url: "/api/folders/connected-folder", headers })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: "/api/library-elements/connected-panel", headers })).statusCode, 200);
});

test("applies folder permission grants to dashboards and serves legacy ACL routes", async (context) => {
  const { app, users, teams } = await createResourcesApp(context);
  const adminHeaders = { authorization: basic() };
  const viewer = await users.createUser({
    login: "acl-viewer",
    email: "acl-viewer@example.test",
    password: "viewer-password",
    organizationId: 1,
    role: "Viewer",
  });
  const teamMember = await users.createUser({
    login: "team-member",
    email: "team-member@example.test",
    password: "team-password",
    organizationId: 1,
    role: "Viewer",
  });
  const outsider = await users.createUser({
    login: "acl-outsider",
    email: "acl-outsider@example.test",
    password: "outsider-password",
    organizationId: 1,
    role: "Viewer",
  });
  const team = teams.createTeam(1, { title: "Dashboard Editors" });
  teams.addMember(1, team.uid, teamMember.id);

  const folderPath = "/apis/folder.grafana.app/v1/namespaces/default/folders";
  const dashboardPath = "/apis/dashboard.grafana.app/v2/namespaces/default/dashboards";
  const folder = await app.inject({
    method: "POST",
    url: folderPath,
    headers: adminHeaders,
    payload: { metadata: { name: "acl-folder" }, spec: { title: "ACL folder" } },
  });
  assert.equal(folder.statusCode, 201, folder.body);
  const initialDashboard = await app.inject({
    method: "POST",
    url: dashboardPath,
    headers: adminHeaders,
    payload: dashboard("acl-dashboard", "ACL dashboard", { "grafana.app/folder": "acl-folder" }),
  });
  assert.equal(initialDashboard.statusCode, 201, initialDashboard.body);

  const permissionPath = "/api/folders/acl-folder/permissions";
  const grant = await app.inject({
    method: "POST",
    url: permissionPath,
    headers: adminHeaders,
    payload: {
      items: [
        { userId: viewer.id, permission: 2 },
        { teamId: team.id, permission: 2 },
      ],
    },
  });
  assert.equal(grant.statusCode, 200, grant.body);

  const permissions = await app.inject({ method: "GET", url: permissionPath, headers: adminHeaders });
  assert.equal(permissions.statusCode, 200, permissions.body);
  assert.equal(permissions.json().length, 2);
  assert.ok(permissions.json().some((item: { userId: number }) => item.userId === viewer.id));
  assert.ok(permissions.json().some((item: { teamId: number }) => item.teamId === team.id));

  const viewerHeaders = { authorization: basic("acl-viewer", "viewer-password") };
  const nativeFolderAccess = await app.inject({
    method: "GET",
    url: `${folderPath}/acl-folder/access`,
    headers: viewerHeaders,
  });
  assert.equal(nativeFolderAccess.statusCode, 200, nativeFolderAccess.body);
  assert.equal(nativeFolderAccess.json().kind, "FolderAccessInfo");
  assert.equal(nativeFolderAccess.json().canEdit, true);
  assert.equal(nativeFolderAccess.json().accessControl["folders:write"], true);

  const nativeRead = await app.inject({ method: "GET", url: `${dashboardPath}/acl-dashboard`, headers: viewerHeaders });
  assert.equal(nativeRead.statusCode, 200, nativeRead.body);
  assert.equal(nativeRead.json().access.canEdit, true);
  const nativeDashboardAccess = await app.inject({
    method: "GET",
    url: `${dashboardPath}/acl-dashboard/access`,
    headers: viewerHeaders,
  });
  assert.equal(nativeDashboardAccess.statusCode, 200, nativeDashboardAccess.body);
  assert.equal(nativeDashboardAccess.json().canEdit, true);
  const legacyRead = await app.inject({
    method: "GET",
    url: "/api/dashboards/uid/acl-dashboard",
    headers: viewerHeaders,
  });
  assert.equal(legacyRead.statusCode, 200, legacyRead.body);
  assert.equal(legacyRead.json().meta.canSave, true);
  assert.equal(legacyRead.json().meta.hasACL, true);
  const viewerAclRead = await app.inject({
    method: "GET",
    url: "/api/dashboards/uid/acl-dashboard/permissions",
    headers: viewerHeaders,
  });
  assert.equal(viewerAclRead.statusCode, 403);

  const generalGrant = await app.inject({
    method: "POST",
    url: "/api/folders/general/permissions",
    headers: adminHeaders,
    payload: { items: [{ role: "Viewer", permission: 2 }] },
  });
  assert.equal(generalGrant.statusCode, 200, generalGrant.body);
  const outsiderHeaders = { authorization: basic("acl-outsider", "outsider-password") };
  const generalAccess = await app.inject({
    method: "GET",
    url: `${folderPath}/general/access`,
    headers: outsiderHeaders,
  });
  assert.equal(generalAccess.statusCode, 200, generalAccess.body);
  assert.equal(generalAccess.json().canEdit, true);
  const generalDashboard = await app.inject({
    method: "POST",
    url: dashboardPath,
    headers: outsiderHeaders,
    payload: dashboard("general-dashboard", "General dashboard"),
  });
  assert.equal(generalDashboard.statusCode, 201, generalDashboard.body);

  const inheritedCreate = await app.inject({
    method: "POST",
    url: dashboardPath,
    headers: viewerHeaders,
    payload: dashboard("viewer-created", "Viewer created", { "grafana.app/folder": "acl-folder" }),
  });
  assert.equal(inheritedCreate.statusCode, 201, inheritedCreate.body);

  const teamHeaders = { authorization: basic("team-member", "team-password") };
  const teamUpdate = await app.inject({
    method: "PATCH",
    url: `${dashboardPath}/acl-dashboard`,
    headers: teamHeaders,
    payload: { spec: { title: "Updated by team" } },
  });
  assert.equal(teamUpdate.statusCode, 200, teamUpdate.body);
  assert.equal(teamUpdate.json().spec.title, "Updated by team");

  const deniedUpdate = await app.inject({
    method: "PATCH",
    url: `${dashboardPath}/acl-dashboard`,
    headers: outsiderHeaders,
    payload: { spec: { title: "Not allowed" } },
  });
  assert.equal(deniedUpdate.statusCode, 403);

  const replacePermissions = await app.inject({
    method: "POST",
    url: permissionPath,
    headers: adminHeaders,
    payload: { items: [{ role: "Viewer", permission: 1 }] },
  });
  assert.equal(replacePermissions.statusCode, 200, replacePermissions.body);
  const revokedUpdate = await app.inject({
    method: "PATCH",
    url: `${dashboardPath}/acl-dashboard`,
    headers: viewerHeaders,
    payload: { spec: { title: "No longer allowed" } },
  });
  assert.equal(revokedUpdate.statusCode, 403);
});

test("serves notebook and variable resources using the Grafana dashboard API versions", async (context) => {
  const { app } = await createResourcesApp(context);
  const headers = { authorization: basic() };
  const foldersPath = "/apis/folder.grafana.app/v1/namespaces/default/folders";
  const notebooksPath = "/apis/dashboard.grafana.app/v2beta1/namespaces/default/notebooks";
  const variablesBetaPath = "/apis/dashboard.grafana.app/v2beta1/namespaces/default/variables";
  const variablesV2Path = "/apis/dashboard.grafana.app/v2/namespaces/default/variables";

  const folder = await app.inject({
    method: "POST",
    url: foldersPath,
    headers,
    payload: { metadata: { name: "notebook-folder" }, spec: { title: "Notebook folder" } },
  });
  assert.equal(folder.statusCode, 201, folder.body);

  const notebook = await app.inject({
    method: "POST",
    url: notebooksPath,
    headers,
    payload: {
      apiVersion: "dashboard.grafana.app/v2beta1",
      kind: "Notebook",
      metadata: { name: "production-notes" },
      spec: {
        title: "Production notes",
        tags: ["production"],
        timeSettings: { from: "now-1h", to: "now" },
        elements: {
          intro: { kind: "Cell", spec: { content: { kind: "Markdown", spec: { text: "Service notes" } } } },
          query: { kind: "Cell", spec: { content: { kind: "Code", spec: { language: "promql", code: "up" } } } },
        },
        layout: {
          kind: "NotebookLayout",
          spec: {
            cells: [
              {
                kind: "NotebookLayoutItem",
                spec: { element: { kind: "ElementReference", name: "intro" }, source: "user" },
              },
              {
                kind: "NotebookLayoutItem",
                spec: { element: { kind: "ElementReference", name: "query" }, source: "assistant", collapsed: true },
              },
            ],
          },
        },
      },
    },
  });
  assert.equal(notebook.statusCode, 201, notebook.body);
  assert.equal(notebook.json().apiVersion, "dashboard.grafana.app/v2beta1");
  assert.equal(notebook.json().kind, "Notebook");
  const notebookCellId = notebook.json().spec.layout.spec.cells[0].spec.id as string;
  assert.match(notebookCellId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  const notebookPatch = await app.inject({
    method: "PATCH",
    url: `${notebooksPath}/production-notes`,
    headers,
    payload: { spec: { title: "Updated production notes" } },
  });
  assert.equal(notebookPatch.statusCode, 200, notebookPatch.body);
  assert.equal(notebookPatch.json().spec.layout.spec.cells[0].spec.id, notebookCellId);

  const variable = await app.inject({
    method: "POST",
    url: variablesBetaPath,
    headers,
    payload: {
      apiVersion: "dashboard.grafana.app/v2beta1",
      kind: "Variable",
      metadata: { annotations: { "grafana.app/folder": "notebook-folder" } },
      spec: { kind: "CustomVariable", spec: { name: "environment", current: { text: "stage", value: "stage" }, options: [] } },
    },
  });
  assert.equal(variable.statusCode, 201, variable.body);
  assert.equal(variable.json().metadata.name, "environment--notebook-folder");
  assert.equal(variable.json().apiVersion, "dashboard.grafana.app/v2beta1");

  const variableReadV2 = await app.inject({
    method: "GET",
    url: `${variablesV2Path}/environment--notebook-folder`,
    headers,
  });
  assert.equal(variableReadV2.statusCode, 200, variableReadV2.body);
  assert.equal(variableReadV2.json().apiVersion, "dashboard.grafana.app/v2");
  assert.equal(variableReadV2.json().spec.spec.name, "environment");

  const globalVariable = await app.inject({
    method: "POST",
    url: variablesV2Path,
    headers,
    payload: {
      apiVersion: "dashboard.grafana.app/v2",
      kind: "Variable",
      metadata: {},
      spec: { kind: "CustomVariable", spec: { name: "global-region", current: { text: "eu", value: "eu" }, options: [] } },
    },
  });
  assert.equal(globalVariable.statusCode, 201, globalVariable.body);
  assert.equal(globalVariable.json().metadata.name, "global-region");
  const variablePatch = await app.inject({
    method: "PATCH",
    url: `${variablesV2Path}/global-region`,
    headers,
    payload: { spec: { spec: { current: { text: "us", value: "us" } } } },
  });
  assert.equal(variablePatch.statusCode, 200, variablePatch.body);
  assert.equal(variablePatch.json().spec.spec.current.value, "us");
  const variableRename = await app.inject({
    method: "PATCH",
    url: `${variablesV2Path}/global-region`,
    headers,
    payload: { spec: { spec: { name: "renamed-region" } } },
  });
  assert.equal(variableRename.statusCode, 422, variableRename.body);

  const mismatchedName = await app.inject({
    method: "POST",
    url: variablesV2Path,
    headers,
    payload: {
      apiVersion: "dashboard.grafana.app/v2",
      kind: "Variable",
      metadata: { name: "wrong-name" },
      spec: { kind: "CustomVariable", spec: { name: "actual-name", current: { text: "", value: "" }, options: [] } },
    },
  });
  assert.equal(mismatchedName.statusCode, 422, mismatchedName.body);

  const notebooks = await app.inject({ method: "GET", url: notebooksPath, headers });
  assert.equal(notebooks.statusCode, 200, notebooks.body);
  assert.deepEqual(notebooks.json().items.map((resource: { metadata: { name: string } }) => resource.metadata.name), ["production-notes"]);
  const variables = await app.inject({ method: "GET", url: variablesV2Path, headers });
  assert.equal(variables.statusCode, 200, variables.body);
  assert.deepEqual(variables.json().items.map((resource: { metadata: { name: string } }) => resource.metadata.name), [
    "environment--notebook-folder",
    "global-region",
  ]);
});

test("validates all dashboard Variable kinds against the pinned schema in both API versions", async (context) => {
  const { app } = await createResourcesApp(context);
  const headers = { authorization: basic() };
  const fixtures: Array<{ kind: string; spec: Record<string, unknown>; group?: string }> = [
    {
      kind: "QueryVariable",
      spec: {
        name: "query",
        current: { text: ["prod"], value: ["production"], selected: true, properties: { region: "eu" } },
        query: {
          kind: "DataQuery",
          group: "prometheus",
          version: "v1",
          labels: { environment: "production" },
          datasource: { name: "prometheus-main" },
          spec: { expr: "up" },
        },
        sort: "disabled",
        refresh: "onDashboardLoad",
        hide: "inControlsMenu",
        regexApplyTo: "text",
        options: [{ text: "Production", value: "prod" }],
        staticOptions: [{ text: "All", value: "all", selected: false }],
        staticOptionsOrder: "before",
        multi: true,
        includeAll: true,
        allowCustomValue: false,
      },
    },
    {
      kind: "TextVariable",
      spec: { name: "text", query: "initial", current: { text: "stage", value: "stage" }, origin: { type: "datasource", group: "prometheus" } },
    },
    { kind: "ConstantVariable", spec: { name: "constant", query: "production", current: { text: "prod", value: "prod" } } },
    {
      kind: "DatasourceVariable",
      spec: {
        name: "datasource",
        pluginId: "prometheus",
        refresh: "onTimeRangeChanged",
        regex: ".*",
        current: { text: "prometheus-main", value: "prometheus-main" },
        options: [{ text: "Prometheus", value: "prometheus" }],
        multi: false,
        includeAll: true,
        allValue: "*",
        allowCustomValue: false,
      },
    },
    {
      kind: "IntervalVariable",
      spec: {
        name: "interval",
        query: "1m,5m",
        current: { text: "1m", value: "1m" },
        options: [{ text: "5m", value: "5m" }],
        auto: true,
        auto_min: "10s",
        auto_count: 6,
        refresh: "onTimeRangeChanged",
      },
    },
    {
      kind: "CustomVariable",
      spec: {
        name: "custom",
        current: { text: "prod", value: "prod" },
        options: [{ text: "Production", value: "prod", selected: true }],
        multi: true,
        includeAll: true,
        allValue: "*",
        allowCustomValue: false,
        valuesFormat: "csv",
      },
    },
    {
      kind: "GroupByVariable",
      group: "prometheus",
      spec: {
        name: "group-by",
        defaultValue: { text: "Service", value: "service" },
        current: { text: "service", value: "service" },
        options: [{ text: "Service", value: "service" }],
        multi: true,
      },
      labels: { environment: "production" },
      datasource: { name: "prometheus-main" },
    },
    {
      kind: "AdhocVariable",
      group: "prometheus",
      spec: {
        name: "adhoc",
        baseFilters: [{ key: "environment", operator: "=", value: "prod", values: ["prod"], keyLabel: "Environment", valueLabels: ["Production"], forceEdit: false, origin: "dashboard", condition: "AND" }],
        filters: [{ key: "service", operator: "=~", value: ".+" }],
        defaultKeys: [{ text: "Environment", value: "environment", group: "Labels", expandable: true }],
        allowCustomValue: true,
        enableGroupBy: true,
      },
      labels: { environment: "production" },
      datasource: { name: "prometheus-main" },
    },
    {
      kind: "SwitchVariable",
      spec: { name: "switch", current: "true", enabledValue: "true", disabledValue: "false" },
    },
  ];

  for (const version of ["v2beta1", "v2"] as const) {
    const variablesPath = `/apis/dashboard.grafana.app/${version}/namespaces/default/variables`;
    for (const fixture of fixtures) {
      const variableName = `${String(fixture.spec.name)}-${version}`;
      const payload = {
        apiVersion: `dashboard.grafana.app/${version}`,
        kind: "Variable",
        metadata: { name: variableName },
        spec: {
          kind: fixture.kind,
          ...(fixture.group ? { group: fixture.group } : {}),
          spec: { ...fixture.spec, name: variableName },
        },
      };
      const response = await app.inject({ method: "POST", url: variablesPath, headers, payload });
      assert.equal(response.statusCode, 201, `${version} ${fixture.kind}: ${response.body}`);
      assert.deepEqual(response.json().spec, payload.spec);
    }
  }

  const invalidFixtures: Array<{ kind: string; spec: Record<string, unknown>; group?: string }> = [
    { kind: "QueryVariable", spec: { name: "missing-query" } },
    {
      kind: "CustomVariable",
      spec: { name: "bad-format", current: { text: "prod", value: "prod" }, valuesFormat: "yaml" },
    },
    { kind: "TextVariable", spec: { name: "unknown-field", unexpected: true } },
    { kind: "TextVariable", spec: { name: "prototype-key", toString: true } },
    { kind: "toString", spec: { name: "unknown-kind" } },
    {
      kind: "AdhocVariable",
      group: "prometheus",
      spec: { name: "bad-filter", filters: [{ key: "service", operator: false, value: "api" }] },
    },
    { kind: "GroupByVariable", spec: { name: "missing-group" } },
  ];

  for (const [index, fixture] of invalidFixtures.entries()) {
    const version = index % 2 === 0 ? "v2beta1" : "v2";
    const variablesPath = `/apis/dashboard.grafana.app/${version}/namespaces/default/variables`;
    const variableName = `${String(fixture.spec.name)}-${index}-${version}`;
    const response = await app.inject({
      method: "POST",
      url: variablesPath,
      headers,
      payload: {
        apiVersion: `dashboard.grafana.app/${version}`,
        kind: "Variable",
        metadata: { name: variableName },
        spec: {
          kind: fixture.kind,
          ...(fixture.group ? { group: fixture.group } : {}),
          spec: { ...fixture.spec, name: variableName },
        },
      },
    });
    assert.equal(response.statusCode, 422, `${version} ${fixture.kind}: ${response.body}`);
  }
});

test("filters folder-scoped resource lists before pagination and binds continuation tokens to the caller", async (context) => {
  const { app, users, resources, teams } = await createResourcesApp(context);
  const adminHeaders = { authorization: basic() };
  const reader = await users.createUser({
    login: "list-reader",
    email: "list-reader@example.test",
    password: "reader-password",
    organizationId: 1,
    role: "Viewer",
  });
  const foldersPath = "/apis/folder.grafana.app/v1/namespaces/default/folders";
  const dashboardsPath = "/apis/dashboard.grafana.app/v2/namespaces/default/dashboards";
  const variablesPath = "/apis/dashboard.grafana.app/v2beta1/namespaces/default/variables";
  const createFolder = async (name: string) => {
    const response = await app.inject({
      method: "POST",
      url: foldersPath,
      headers: adminHeaders,
      payload: { metadata: { name }, spec: { title: name } },
    });
    assert.equal(response.statusCode, 201, response.body);
  };
  await createFolder("aa-private");
  await createFolder("bb-shared");
  resources.replaceAccessGrants(folderDefinition, "default", "bb-shared", 1, [
    { subjectKind: "user", subjectId: reader.id, permission: 1 },
  ]);

  for (const [name, folder] of [
    ["a-hidden", "aa-private"],
    ["b-visible", "bb-shared"],
    ["c-visible", "bb-shared"],
  ]) {
    const created = await app.inject({
      method: "POST",
      url: dashboardsPath,
      headers: adminHeaders,
      payload: dashboard(name, name, { "grafana.app/folder": folder }),
    });
    assert.equal(created.statusCode, 201, created.body);
  }
  for (const [name, folder] of [["hidden-variable", "aa-private"], ["visible-variable", "bb-shared"]]) {
    const created = await app.inject({
      method: "POST",
      url: variablesPath,
      headers: adminHeaders,
      payload: {
        apiVersion: "dashboard.grafana.app/v2beta1",
        kind: "Variable",
        metadata: { annotations: { "grafana.app/folder": folder } },
        spec: { kind: "CustomVariable", spec: { name, current: { text: "", value: "" }, options: [] } },
      },
    });
    assert.equal(created.statusCode, 201, created.body);
  }

  const restrictedIdentity = {
    method: "basic",
    user: { ...reader, organizationRole: "None" },
  } as unknown as AuthenticatedIdentity;
  const canReadDashboard = (resource: { metadata: { name: string } }) => permissionAllows(
    effectiveResourcePermission(
      resources,
      teams,
      restrictedIdentity,
      dashboardDefinition,
      folderDefinition,
      "default",
      resource.metadata.name,
    ),
    "read",
  );
  const filteredPage = resources.list(dashboardDefinition, "default", {
    limit: 1,
    accessFilter: canReadDashboard,
    accessScope: `test:${reader.id}`,
  });
  assert.deepEqual(filteredPage.items.map((resource) => resource.metadata.name), ["b-visible"]);
  assert.ok(filteredPage.continue);
  const token = JSON.parse(Buffer.from(filteredPage.continue, "base64url").toString("utf8")) as { name: string; accessScope: string };
  assert.equal(token.name, "b-visible");
  assert.equal(token.accessScope, `test:${reader.id}`);
  const nextFilteredPage = resources.list(dashboardDefinition, "default", {
    limit: 1,
    continue: filteredPage.continue,
    accessFilter: canReadDashboard,
    accessScope: `test:${reader.id}`,
  });
  assert.deepEqual(nextFilteredPage.items.map((resource) => resource.metadata.name), ["c-visible"]);
  assert.equal(nextFilteredPage.continue, undefined);
  assert.throws(() => resources.list(dashboardDefinition, "default", {
    limit: 1,
    continue: filteredPage.continue,
    accessFilter: canReadDashboard,
    accessScope: "test:other",
  }));

  const readerHeaders = { authorization: basic("list-reader", "reader-password") };
  const firstRoutePage = await app.inject({ method: "GET", url: `${dashboardsPath}?limit=1`, headers: readerHeaders });
  assert.equal(firstRoutePage.statusCode, 200, firstRoutePage.body);
  assert.deepEqual(firstRoutePage.json().items.map((resource: { metadata: { name: string } }) => resource.metadata.name), ["a-hidden"]);
  const continuation = firstRoutePage.json().metadata.continue as string;
  const routeToken = JSON.parse(Buffer.from(continuation, "base64url").toString("utf8")) as { name: string; accessScope: string };
  assert.equal(routeToken.name, "a-hidden");
  assert.match(routeToken.accessScope, /^1:basic:/);
  const secondRoutePage = await app.inject({
    method: "GET",
    url: `${dashboardsPath}?limit=1&continue=${encodeURIComponent(continuation)}`,
    headers: readerHeaders,
  });
  assert.equal(secondRoutePage.statusCode, 200, secondRoutePage.body);
  assert.deepEqual(secondRoutePage.json().items.map((resource: { metadata: { name: string } }) => resource.metadata.name), ["b-visible"]);

  const variableList = await app.inject({ method: "GET", url: variablesPath, headers: readerHeaders });
  assert.equal(variableList.statusCode, 200, variableList.body);
  assert.deepEqual(variableList.json().items.map((resource: { spec: { spec: { name: string } } }) => resource.spec.spec.name), ["hidden-variable", "visible-variable"]);

  await users.createUser({
    login: "other-list-reader",
    email: "other-list-reader@example.test",
    password: "other-password",
    organizationId: 1,
    role: "Viewer",
  });
  const rejectedContinuation = await app.inject({
    method: "GET",
    url: `${dashboardsPath}?limit=1&continue=${encodeURIComponent(continuation)}`,
    headers: { authorization: basic("other-list-reader", "other-password") },
  });
  assert.equal(rejectedContinuation.statusCode, 400);
});

test("uses the provisioning file path as the folder authorization context", async (context) => {
  const { users, resources, teams } = await createResourcesApp(context);
  const reader = await users.createUser({
    login: "path-reader",
    email: "path-reader@example.test",
    password: "path-reader-password",
    organizationId: 1,
    role: "Viewer",
  });
  const restrictedIdentity = {
    method: "basic",
    user: { ...reader, organizationRole: "None" },
  } as unknown as AuthenticatedIdentity;

  resources.create(folderDefinition, "default", {
    apiVersion: "folder.grafana.app/v1",
    kind: "Folder",
    metadata: { name: "shared" },
    spec: { title: "Shared" },
  });
  resources.create(dashboardDefinition, "default", {
    apiVersion: "dashboard.grafana.app/v2",
    kind: "Dashboard",
    metadata: { name: "path-scoped-dashboard", annotations: { "grafana.app/folder": "shared" } },
    spec: { title: "Path scoped" },
  });
  resources.replaceAccessGrants(folderDefinition, "default", "shared", 1, [
    { subjectKind: "user", subjectId: reader.id, permission: 2 },
  ]);

  const permissionAtAnotherPath = effectiveResourcePermission(
    resources,
    teams,
    restrictedIdentity,
    dashboardDefinition,
    folderDefinition,
    "default",
    "path-scoped-dashboard",
    undefined,
    ["restricted"],
  );
  assert.equal(permissionAtAnotherPath, 0);

  const permissionFromParentPath = effectiveResourcePermission(
    resources,
    teams,
    restrictedIdentity,
    dashboardDefinition,
    folderDefinition,
    "default",
    "path-scoped-dashboard",
    undefined,
    ["nested", "shared"],
  );
  assert.equal(permissionFromParentPath, 2);
});
