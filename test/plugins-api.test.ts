import assert from "node:assert/strict";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { ServiceAccountStore } from "../src/identity/service-account-store.js";
import { UserStore } from "../src/identity/user-store.js";
import { ResourceStore } from "../src/resources/resource-store.js";
import { PluginMetaRegistry } from "../src/resources/plugins.js";

function createConfig(): GrafanaConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "plugins-test" },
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

async function createApp(context: { after(callback: () => void | Promise<void>): void }) {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const serviceAccounts = new ServiceAccountStore(database);
  const resources = new ResourceStore(database);
  const config = createConfig();
  await users.ensureInitialAdmin(config.security);
  const editor = await users.createUser({
    login: "plugin-editor",
    email: "plugin-editor@example.test",
    password: "plugin-editor-password",
    organizationId: 1,
    role: "Editor",
  });
  const viewer = await users.createUser({
    login: "plugin-viewer",
    email: "plugin-viewer@example.test",
    password: "plugin-viewer-password",
    organizationId: 1,
    role: "Viewer",
  });
  const metadata = new PluginMetaRegistry().register(
    { id: "sample-panel", version: "1.2.0" },
    {
      pluginJson: { id: "sample-panel", type: "panel", name: "Sample panel" },
      class: "external",
      module: { path: "plugins/sample-panel/module.js", loadingStrategy: "fetch" },
      baseURL: "plugins/sample-panel",
      signature: { status: "valid", type: "community" },
    },
  ).register(
    { id: "embedded-source", version: "1.0.0", parentId: "sample-app" },
    {
      pluginJson: {
        id: "embedded-source",
        type: "datasource",
        name: "Embedded source",
        includedInAppId: "sample-app",
      },
      class: "external",
    },
  ).register(
    { id: "alpha-panel", version: "1.0.0" },
    {
      pluginJson: { id: "alpha-panel", type: "panel", name: "Alpha panel", state: "alpha" },
      class: "external",
      module: { path: "plugins/alpha-panel/module.js", loadingStrategy: "fetch" },
      baseURL: "plugins/alpha-panel",
      signature: { status: "valid", type: "community" },
    },
  );
  const metadataProvider = {
    async resolve(reference: { id: string; version: string; parentId?: string }) {
      if (reference.id === "unavailable-panel") {
        throw new Error("private upstream metadata detail");
      }
      return metadata.resolve(reference);
    },
  };
  const app = createGrafanaApp({
    config,
    database,
    userStore: users,
    serviceAccountStore: serviceAccounts,
    resourceStore: resources,
    pluginMetadataProvider: metadataProvider,
  });
  context.after(() => app.close());
  return { app, editor, viewer };
}

function plugin(name: string, version = "1.2.0") {
  return {
    apiVersion: "plugins.grafana.app/v0alpha1",
    kind: "Plugin",
    metadata: { name },
    spec: { version },
  };
}

test("serves plugin installation resources and computed metadata", async (context) => {
  const { app, viewer } = await createApp(context);
  const root = "/apis/plugins.grafana.app/v0alpha1";
  const collection = `${root}/namespaces/default/plugins`;
  const adminHeaders = { authorization: basic("admin", "admin") };
  const viewerHeaders = { authorization: basic(viewer.login, "plugin-viewer-password") };

  const discovery = await app.inject({ method: "GET", url: `${root}/` });
  assert.equal(discovery.statusCode, 200, discovery.body);
  assert.deepEqual(discovery.json().resources, [
    {
      name: "metas",
      singularName: "meta",
      namespaced: true,
      kind: "Meta",
      verbs: ["get", "list"],
      shortNames: [],
    },
    {
      name: "plugins",
      singularName: "plugin",
      namespaced: true,
      kind: "Plugin",
      verbs: ["create", "delete", "deletecollection", "get", "list", "patch", "update", "watch"],
      shortNames: [],
    },
    {
      name: "plugins/status",
      singularName: "",
      namespaced: true,
      kind: "Plugin",
      verbs: ["get", "patch", "update"],
      shortNames: [],
    },
  ]);

  const created = await app.inject({
    method: "POST",
    url: collection,
    headers: adminHeaders,
    payload: plugin("sample-panel"),
  });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.json().spec.id, "sample-panel");

  const read = await app.inject({ method: "GET", url: `${collection}/sample-panel`, headers: viewerHeaders });
  assert.equal(read.statusCode, 200, read.body);

  const legacyPluginList = await app.inject({ method: "GET", url: "/api/plugins", headers: viewerHeaders });
  assert.equal(legacyPluginList.statusCode, 200, legacyPluginList.body);
  assert.deepEqual(legacyPluginList.json(), [{
    id: "sample-panel",
    name: "Sample panel",
    type: "panel",
    enabled: true,
    info: {},
    dependencies: {},
    latestVersion: "",
    hasUpdate: false,
    defaultNavUrl: "/plugins/sample-panel/",
    category: "",
    state: "stable",
    signature: "valid",
    signatureType: "community",
    signatureOrg: "",
    angularDetected: false,
  }]);
  const filteredPluginList = await app.inject({
    method: "GET",
    url: "/api/plugins?type=datasource",
    headers: viewerHeaders,
  });
  assert.deepEqual(filteredPluginList.json(), []);
  const anonymousPluginList = await app.inject({ method: "GET", url: "/api/plugins" });
  assert.equal(anonymousPluginList.statusCode, 401);
  const embeddedCreate = await app.inject({
    method: "POST",
    url: collection,
    headers: adminHeaders,
    payload: {
      apiVersion: "plugins.grafana.app/v0alpha1",
      kind: "Plugin",
      metadata: { name: "embedded-source" },
      spec: { id: "embedded-source", version: "1.0.0", parentId: "sample-app" },
    },
  });
  assert.equal(embeddedCreate.statusCode, 201, embeddedCreate.body);
  const nonEmbeddedPlugins = await app.inject({
    method: "GET",
    url: "/api/plugins?embedded=0",
    headers: viewerHeaders,
  });
  assert.deepEqual(nonEmbeddedPlugins.json().map((plugin: { id: string }) => plugin.id), ["sample-panel"]);
  const corePlugins = await app.inject({
    method: "GET",
    url: "/api/plugins?core=1",
    headers: viewerHeaders,
  });
  assert.deepEqual(corePlugins.json(), []);

  const metadata = await app.inject({
    method: "GET",
    url: `${root}/namespaces/default/metas/sample-panel`,
    headers: viewerHeaders,
  });
  assert.equal(metadata.statusCode, 200, metadata.body);
  assert.equal(metadata.json().kind, "Meta");
  assert.deepEqual(metadata.json().spec.pluginJson, { id: "sample-panel", type: "panel", name: "Sample panel" });

  const unresolvedCreate = await app.inject({
    method: "POST",
    url: collection,
    headers: adminHeaders,
    payload: plugin("unresolved-panel", "9.0.0"),
  });
  assert.equal(unresolvedCreate.statusCode, 201, unresolvedCreate.body);
  const hiddenCreate = await app.inject({
    method: "POST",
    url: collection,
    headers: adminHeaders,
    payload: plugin("alpha-panel", "1.0.0"),
  });
  assert.equal(hiddenCreate.statusCode, 201, hiddenCreate.body);
  const unavailableCreate = await app.inject({
    method: "POST",
    url: collection,
    headers: adminHeaders,
    payload: plugin("unavailable-panel", "1.0.0"),
  });
  assert.equal(unavailableCreate.statusCode, 201, unavailableCreate.body);
  const generatedCreate = await app.inject({
    method: "POST",
    url: collection,
    headers: adminHeaders,
    payload: {
      apiVersion: "plugins.grafana.app/v0alpha1",
      kind: "Plugin",
      metadata: { generateName: "generated-plugin-" },
      spec: { version: "1.0.0" },
    },
  });
  assert.equal(generatedCreate.statusCode, 201, generatedCreate.body);
  assert.match(generatedCreate.json().metadata.name, /^generated-plugin-[a-f0-9]{8}$/);
  assert.equal(generatedCreate.json().spec.id, generatedCreate.json().metadata.name);
  const metadataList = await app.inject({
    method: "GET",
    url: `${root}/namespaces/default/metas`,
    headers: viewerHeaders,
  });
  assert.equal(metadataList.statusCode, 200, metadataList.body);
  const unresolved = metadataList.json().items.find((item: { metadata: { name: string } }) => item.metadata.name === "unresolved-panel");
  assert.deepEqual(unresolved.status.resolution, {
    reason: "NotFound",
    message: "plugin metadata was not found by any provider",
    retryable: false,
  });
  assert.deepEqual(unresolved.spec, {});
  assert.equal(metadataList.json().items.some((item: { metadata: { name: string } }) => item.metadata.name === "alpha-panel"), false);
  const unavailable = metadataList.json().items.find((item: { metadata: { name: string } }) => item.metadata.name === "unavailable-panel");
  assert.deepEqual(unavailable.status.resolution, {
    reason: "Unavailable",
    message: "plugin metadata could not be retrieved from a provider",
    retryable: true,
  });
  assert.doesNotMatch(JSON.stringify(unavailable), /private upstream metadata detail/);
  const unavailableMetadata = await app.inject({
    method: "GET",
    url: `${root}/namespaces/default/metas/unavailable-panel`,
    headers: viewerHeaders,
  });
  assert.equal(unavailableMetadata.statusCode, 503, unavailableMetadata.body);
  assert.doesNotMatch(unavailableMetadata.body, /private upstream metadata detail/);
  const hiddenMetadata = await app.inject({
    method: "GET",
    url: `${root}/namespaces/default/metas/alpha-panel`,
    headers: viewerHeaders,
  });
  assert.equal(hiddenMetadata.statusCode, 404, hiddenMetadata.body);

  const updated = await app.inject({
    method: "PUT",
    url: `${collection}/sample-panel`,
    headers: adminHeaders,
    payload: { ...created.json(), metadata: { name: "sample-panel", resourceVersion: created.json().metadata.resourceVersion }, spec: { id: "sample-panel", version: "1.2.1" } },
  });
  assert.equal(updated.statusCode, 200, updated.body);

  const status = await app.inject({
    method: "PUT",
    url: `${collection}/sample-panel/status`,
    headers: adminHeaders,
    payload: {
      apiVersion: "plugins.grafana.app/v0alpha1",
      kind: "Plugin",
      metadata: { name: "sample-panel", resourceVersion: updated.json().metadata.resourceVersion },
      status: { operatorStates: { installer: { state: "success", lastEvaluation: "2" } } },
    },
  });
  assert.equal(status.statusCode, 200, status.body);
  assert.equal(status.json().status.operatorStates.installer.state, "success");

  const deleted = await app.inject({
    method: "DELETE",
    url: `${collection}/unresolved-panel`,
    headers: adminHeaders,
  });
  assert.equal(deleted.statusCode, 200, deleted.body);
});

test("restricts plugin installation writes to organization administrators", async (context) => {
  const { app, editor } = await createApp(context);
  const collection = "/apis/plugins.grafana.app/v0alpha1/namespaces/default/plugins";
  const editorHeaders = { authorization: basic(editor.login, "plugin-editor-password") };
  const adminHeaders = { authorization: basic("admin", "admin") };

  const editorCreate = await app.inject({
    method: "POST",
    url: collection,
    headers: editorHeaders,
    payload: plugin("blocked-plugin"),
  });
  assert.equal(editorCreate.statusCode, 403, editorCreate.body);

  const created = await app.inject({ method: "POST", url: collection, headers: adminHeaders, payload: plugin("managed-plugin") });
  assert.equal(created.statusCode, 201, created.body);
  const editorUpdate = await app.inject({
    method: "PATCH",
    url: `${collection}/managed-plugin`,
    headers: editorHeaders,
    payload: { spec: { version: "2.0.0" } },
  });
  assert.equal(editorUpdate.statusCode, 403, editorUpdate.body);
});

test("validates plugin resource and status fields", async (context) => {
  const { app } = await createApp(context);
  const collection = "/apis/plugins.grafana.app/v0alpha1/namespaces/default/plugins";
  const adminHeaders = { authorization: basic("admin", "admin") };

  const invalidPlugin = await app.inject({
    method: "POST",
    url: collection,
    headers: adminHeaders,
    payload: { ...plugin("invalid-plugin"), spec: { version: "1.0.0", unexpected: true } },
  });
  assert.equal(invalidPlugin.statusCode, 422, invalidPlugin.body);

  const created = await app.inject({ method: "POST", url: collection, headers: adminHeaders, payload: plugin("status-plugin") });
  assert.equal(created.statusCode, 201, created.body);
  const invalidStatus = await app.inject({
    method: "PUT",
    url: `${collection}/status-plugin/status`,
    headers: adminHeaders,
    payload: {
      apiVersion: "plugins.grafana.app/v0alpha1",
      kind: "Plugin",
      metadata: { name: "status-plugin" },
      status: { operatorStates: { test: { state: "ready", lastEvaluation: "1" } } },
    },
  });
  assert.equal(invalidStatus.statusCode, 422, invalidStatus.body);
});
