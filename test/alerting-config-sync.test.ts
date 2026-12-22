import assert from "node:assert/strict";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { UserStore } from "../src/identity/user-store.js";
import { ResourceStore } from "../src/resources/resource-store.js";
import type { ExternalRulerSyncProvider } from "../src/resources/alerting-config-sync.js";

function createConfig(externalRulerUid?: string): GrafanaConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "config-sync-test" },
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
    ...(externalRulerUid ? { alerting: { externalRulerUid } } : {}),
    healthCacheMs: 5_000,
  };
}

function authorization(): string {
  return `Basic ${Buffer.from("admin:admin").toString("base64")}`;
}

async function createApp(
  context: { after(callback: () => void | Promise<void>): void },
  provider: ExternalRulerSyncProvider,
  externalRulerUid?: string,
) {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const resources = new ResourceStore(database);
  const config = createConfig(externalRulerUid);
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({
    config,
    database,
    userStore: users,
    resourceStore: resources,
    alertingConfigSyncProvider: provider,
  });
  context.after(() => app.close());
  return app;
}

async function waitForConfigStatus(
  app: Awaited<ReturnType<typeof createApp>>,
  authorizationHeader: string,
  expectedDatasourceUid: string,
  expectedStatus: "True" | "False" = "True",
): Promise<Record<string, unknown>> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await app.inject({
      method: "GET",
      url: "/apis/rules.alerting.grafana.app/v0alpha1/namespaces/default/configs/default",
      headers: { authorization: authorizationHeader },
    });
    if (response.statusCode === 200) {
      const resource = response.json() as Record<string, any>;
      if (resource.status?.externalRulerSync?.datasourceUid === expectedDatasourceUid &&
          resource.status?.conditions?.some((condition: Record<string, unknown>) =>
            condition.type === "ExternalRulerSynced" && condition.status === expectedStatus)) {
        return resource;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`Config sync status for ${expectedDatasourceUid} was not written`);
}

test("validates, runs, and records external ruler synchronization", async (context) => {
  const validationCalls: string[] = [];
  const syncCalls: string[] = [];
  const provider: ExternalRulerSyncProvider = {
    validateDatasourceUid: ({ uid }) => {
      validationCalls.push(uid);
      if (uid === "unavailable") {
        throw new Error("datasource not found");
      }
    },
    sync: ({ datasourceUid, origin }) => {
      syncCalls.push(`${datasourceUid}:${origin}`);
      if (datasourceUid === "failed") {
        throw new Error("ruler configuration could not be read");
      }
      return { lastAppliedHash: `hash-${syncCalls.length}`, rootFolderUid: "external-rules" };
    },
  };
  const app = await createApp(context, provider);
  const headers = { authorization: authorization() };
  const configCollection = "/apis/rules.alerting.grafana.app/v0alpha1/namespaces/default/configs";
  const create = await app.inject({
    method: "POST",
    url: configCollection,
    headers,
    payload: {
      apiVersion: "rules.alerting.grafana.app/v0alpha1",
      kind: "Config",
      metadata: { name: "default" },
      spec: { externalRulerSync: { datasourceUid: "mimir", pollInterval: "1m" } },
    },
  });
  assert.equal(create.statusCode, 201, create.body);
  const synced = await waitForConfigStatus(app, headers.authorization, "mimir");
  assert.equal((synced.status as Record<string, any>).externalRulerSync.origin, "api");
  assert.equal((synced.status as Record<string, any>).externalRulerSync.lastAppliedHash, "hash-1");
  assert.equal((synced.status as Record<string, any>).externalRulerSync.rootFolderUid, "external-rules");
  assert.equal((synced.status as Record<string, any>).conditions[0].status, "True");

  const rejected = await app.inject({
    method: "PUT",
    url: `${configCollection}/default`,
    headers,
    payload: {
      apiVersion: "rules.alerting.grafana.app/v0alpha1",
      kind: "Config",
      metadata: { name: "default", resourceVersion: synced.metadata.resourceVersion },
      spec: { externalRulerSync: { datasourceUid: "unavailable", pollInterval: "1m" } },
    },
  });
  assert.equal(rejected.statusCode, 400, rejected.body);
  assert.match(rejected.json().message, /datasource not found/);
  assert.deepEqual(validationCalls, ["mimir", "unavailable"]);

  const updated = await app.inject({
    method: "PUT",
    url: `${configCollection}/default`,
    headers,
    payload: {
      apiVersion: "rules.alerting.grafana.app/v0alpha1",
      kind: "Config",
      metadata: { name: "default", resourceVersion: synced.metadata.resourceVersion },
      spec: { externalRulerSync: { datasourceUid: "mimir-next", pollInterval: "2m" } },
    },
  });
  assert.equal(updated.statusCode, 200, updated.body);
  const resynced = await waitForConfigStatus(app, headers.authorization, "mimir-next");
  assert.equal((resynced.status as Record<string, any>).externalRulerSync.lastAppliedHash, "hash-2");

  const failed = await app.inject({
    method: "PUT",
    url: `${configCollection}/default`,
    headers,
    payload: {
      apiVersion: "rules.alerting.grafana.app/v0alpha1",
      kind: "Config",
      metadata: { name: "default", resourceVersion: resynced.metadata.resourceVersion },
      spec: { externalRulerSync: { datasourceUid: "failed", pollInterval: "2m" } },
    },
  });
  assert.equal(failed.statusCode, 200, failed.body);
  const failureStatus = await waitForConfigStatus(app, headers.authorization, "failed", "False");
  assert.equal((failureStatus.status as Record<string, any>).conditions[0].reason, "SyncFailed");
  assert.match((failureStatus.status as Record<string, any>).conditions[0].message, /could not be read/);
  assert.equal((failureStatus.status as Record<string, any>).externalRulerSync.lastAppliedHash, "hash-2");
  assert.deepEqual(syncCalls, ["mimir:api", "mimir-next:api", "failed:api"]);
});

test("applies the server ruler UID and records its source", async (context) => {
  const syncCalls: string[] = [];
  const provider: ExternalRulerSyncProvider = {
    sync: ({ datasourceUid, origin }) => {
      syncCalls.push(`${datasourceUid}:${origin}`);
      return { lastAppliedHash: "operator-hash" };
    },
  };
  const app = await createApp(context, provider, "operator-mimir");
  const headers = { authorization: authorization() };
  const resource = await waitForConfigStatus(app, headers.authorization, "operator-mimir");
  assert.equal((resource.status as Record<string, any>).externalRulerSync.origin, "ini");
  assert.deepEqual(syncCalls, ["operator-mimir:ini"]);

  const rejected = await app.inject({
    method: "POST",
    url: "/apis/rules.alerting.grafana.app/v0alpha1/namespaces/default/configs",
    headers,
    payload: {
      apiVersion: "rules.alerting.grafana.app/v0alpha1",
      kind: "Config",
      metadata: { name: "default" },
      spec: { externalRulerSync: { datasourceUid: "api-mimir" } },
    },
  });
  assert.equal(rejected.statusCode, 400, rejected.body);
});
