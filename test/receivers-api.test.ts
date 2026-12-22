import assert from "node:assert/strict";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { ServiceAccountStore } from "../src/identity/service-account-store.js";
import { UserStore } from "../src/identity/user-store.js";
import { ResourceStore } from "../src/resources/resource-store.js";
import {
  ReceiverIntegrationTestRegistry,
  type ReceiverIntegrationTestContext,
} from "../src/resources/receiver-testing.js";

const apiRoot = "/apis/notifications.alerting.grafana.app/v1beta1";
const receiverCollection = `${apiRoot}/namespaces/default/receivers`;
const schemaCollection = `${apiRoot}/namespaces/default/integrationtypeschemas`;
const secretKey = "receiver-test-secret-key-with-32-bytes-minimum";

function createConfig(encryptionKey?: string): GrafanaConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "receivers-test" },
    anonymous: { hideVersion: false },
    security: {
      disableInitialAdminCreation: false,
      allowOrganizationCreation: true,
      adminUser: "admin",
      adminPassword: "admin",
      adminEmail: "admin@localhost",
      ...(encryptionKey ? { encryptionKey } : {}),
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

function basic(): string {
  return `Basic ${Buffer.from("admin:admin").toString("base64")}`;
}

async function createApp(
  context: { after(callback: () => void | Promise<void>): void },
  encryptionKey?: string,
  receiverIntegrationTestRegistry?: ReceiverIntegrationTestRegistry,
) {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const serviceAccounts = new ServiceAccountStore(database);
  const resourceStore = new ResourceStore(database);
  const config = createConfig(encryptionKey);
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({
    config,
    database,
    userStore: users,
    serviceAccountStore: serviceAccounts,
    resourceStore,
    ...(receiverIntegrationTestRegistry ? { receiverIntegrationTestRegistry } : {}),
  });
  context.after(() => app.close());
  return { app, database };
}

function webhookReceiver(name: string, settings: Record<string, unknown>) {
  return {
    apiVersion: "notifications.alerting.grafana.app/v1beta1",
    kind: "Receiver",
    metadata: { name },
    spec: {
      title: "Primary webhook",
      integrations: [{ type: "webhook", version: "v1", settings }],
    },
  };
}

test("serves the pinned integration schemas and receiver discovery", async (context) => {
  const { app } = await createApp(context);
  const authorization = basic();
  const unauthorized = await app.inject({ method: "GET", url: schemaCollection });
  assert.equal(unauthorized.statusCode, 401);
  const schemas = await app.inject({ method: "GET", url: schemaCollection, headers: { authorization } });
  assert.equal(schemas.statusCode, 200);
  assert.equal(schemas.json().kind, "IntegrationTypeSchemaList");
  assert.equal(schemas.json().items.length, 24);
  assert.equal(schemas.json().items[0].metadata.name, "LINE");
  assert.equal(schemas.json().items.find((item: { metadata: { name: string } }) => item.metadata.name === "webhook").spec.type, "webhook");

  const discovery = await app.inject({ method: "GET", url: `${apiRoot}/`, headers: { authorization } });
  const receiver = discovery.json().resources.find((resource: { name: string }) => resource.name === "receivers");
  const schema = discovery.json().resources.find((resource: { name: string }) => resource.name === "integrationtypeschemas");
  assert.deepEqual(receiver.verbs, ["create", "delete", "get", "list", "patch", "update", "connect"]);
  assert.deepEqual(schema.verbs, ["get", "list"]);
});

test("tests new receiver integrations through registered adapters and redacts adapter errors", async (context) => {
  let received: ReceiverIntegrationTestContext | undefined;
  const registry = new ReceiverIntegrationTestRegistry().register("webhook", {
    test(testContext) {
      received = testContext;
      return { error: `Remote endpoint rejected ${testContext.integration.secureSettings.password}` };
    },
  });
  const { app } = await createApp(context, undefined, registry);
  const response = await app.inject({
    method: "POST",
    url: `${receiverCollection}/-/test`,
    headers: { authorization: basic() },
    payload: {
      integration: {
        type: "webhook",
        settings: { url: "https://example.test/alerts", password: "test-request-secret" },
        providerHint: "ignored by the pinned request model",
      },
      alert: {
        labels: { alertname: "receiver-test" },
        annotations: { summary: "Receiver test run" },
        preview: true,
      },
      requestMetadata: { source: "test" },
    },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().apiVersion, "notifications.alerting.grafana.app/v1beta1");
  assert.equal(response.json().status, "failure");
  assert.match(response.json().duration, /^\d+\.\d{3}s$/);
  assert.equal(response.json().error, "Remote endpoint rejected [REDACTED]");
  assert.equal(JSON.stringify(response.json()).includes("test-request-secret"), false);
  assert.ok(received);
  assert.equal(received.receiverName, "test-receiver");
  assert.equal(received.integration.settings.password, undefined);
  assert.equal(received.integration.secureSettings.password, "test-request-secret");
  assert.equal(received.alert.labels.alertname, "receiver-test");
  assert.equal(received.signal.aborted, false);
});

test("tests stored receiver integrations with preserved encrypted secrets", async (context) => {
  let received: ReceiverIntegrationTestContext | undefined;
  const registry = new ReceiverIntegrationTestRegistry().register("webhook", {
    test(testContext) {
      received = testContext;
    },
  });
  const { app } = await createApp(context, secretKey, registry);
  const authorization = basic();
  const created = await app.inject({
    method: "POST",
    url: receiverCollection,
    headers: { authorization },
    payload: webhookReceiver("test-existing", {
      url: "https://example.test/alerts",
      password: "saved-receiver-secret",
      tlsConfig: { clientKey: "saved-client-key" },
    }),
  });
  assert.equal(created.statusCode, 201);
  const receiver = created.json();
  const response = await app.inject({
    method: "POST",
    url: `${receiverCollection}/test-existing/test`,
    headers: { authorization },
    payload: {
      integration: receiver.spec.integrations[0],
      alert: { labels: { alertname: "receiver-test" }, annotations: {} },
    },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().status, "success");
  assert.ok(received);
  assert.equal(received.receiver?.metadata.name, "test-existing");
  assert.equal(received.integration.secureSettings.password, "saved-receiver-secret");
  assert.equal(received.integration.secureSettings["tlsConfig.clientKey"], "saved-client-key");
  assert.equal(received.integration.settings.password, undefined);

  const missingIntegration = await app.inject({
    method: "POST",
    url: `${receiverCollection}/test-existing/test`,
    headers: { authorization },
    payload: {
      integration: { uid: "missing-integration", type: "webhook", version: "v1", settings: { url: "https://example.test" } },
      alert: { labels: {}, annotations: {} },
    },
  });
  assert.equal(missingIntegration.statusCode, 404);

  const secureFieldsWithoutUid = await app.inject({
    method: "POST",
    url: `${receiverCollection}/test-existing/test`,
    headers: { authorization },
    payload: {
      integration: {
        type: "webhook",
        version: "v1",
        settings: { url: "https://example.test" },
        secureFields: { password: true },
      },
      alert: { labels: {}, annotations: {} },
    },
  });
  assert.equal(secureFieldsWithoutUid.statusCode, 400);

  const nonexistentReceiver = await app.inject({
    method: "POST",
    url: `${receiverCollection}/missing-receiver/test`,
    headers: { authorization },
    payload: {
      integration: { type: "webhook", version: "v1", settings: { url: "https://example.test" } },
      alert: { labels: {}, annotations: {} },
    },
  });
  assert.equal(nonexistentReceiver.statusCode, 404);
});

test("returns a failure result when no receiver test adapter is registered", async (context) => {
  const { app } = await createApp(context);
  const response = await app.inject({
    method: "POST",
    url: `${receiverCollection}/-/test`,
    headers: { authorization: basic() },
    payload: {
      integration: { type: "webhook", settings: { url: "https://example.test/alerts" } },
      alert: { labels: {}, annotations: {} },
    },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().status, "failure");
  assert.match(response.json().error, /No receiver test adapter is registered/);

  const secretResponse = await app.inject({
    method: "POST",
    url: `${receiverCollection}/-/test`,
    headers: { authorization: basic() },
    payload: {
      integration: {
        type: "webhook",
        settings: { url: "https://example.test/alerts", password: "unresolved-test-secret" },
      },
      alert: { labels: {}, annotations: {} },
    },
  });
  assert.equal(secretResponse.statusCode, 200);
  assert.equal(secretResponse.json().status, "failure");
  assert.equal(JSON.stringify(secretResponse.json()).includes("unresolved-test-secret"), false);
});

test("aborts receiver test adapters that exceed their registered timeout", async (context) => {
  let aborted = false;
  const registry = new ReceiverIntegrationTestRegistry(10).register("webhook", {
    test({ signal }) {
      return new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          resolve();
        }, { once: true });
      });
    },
  });
  const { app } = await createApp(context, undefined, registry);
  const response = await app.inject({
    method: "POST",
    url: `${receiverCollection}/-/test`,
    headers: { authorization: basic() },
    payload: {
      integration: { type: "webhook", settings: { url: "https://example.test/alerts" } },
      alert: { labels: {}, annotations: {} },
    },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().status, "failure");
  assert.match(response.json().error, /timed out after 10ms/);
  assert.equal(aborted, true);
});

test("encrypts receiver secrets, redacts reads, and preserves secure fields on update", async (context) => {
  const { app, database } = await createApp(context, secretKey);
  const authorization = basic();
  const created = await app.inject({
    method: "POST",
    url: receiverCollection,
    headers: { authorization },
    payload: webhookReceiver("primary-webhook", {
      url: "https://example.test/alerts",
      password: "sensitive-token-value",
      tlsConfig: { clientKey: "private-client-key" },
    }),
  });
  assert.equal(created.statusCode, 201);
  const resource = created.json();
  const integration = resource.spec.integrations[0];
  assert.equal(integration.settings.password, undefined);
  assert.equal(integration.settings.tlsConfig.clientKey, undefined);
  assert.deepEqual(integration.secureFields, { password: true, "tlsConfig.clientKey": true });
  assert.equal(typeof integration.uid, "string");
  assert.ok(integration.uid.length > 0);

  const rawRow = database.get<{ spec_json: string }>(
    "SELECT spec_json FROM grafana_resource WHERE group_name = ? AND resource_name = ? AND namespace = ? AND name = ?",
    "notifications.alerting.grafana.app",
    "receivers",
    "default",
    "primary-webhook",
  );
  assert.ok(rawRow);
  assert.equal(rawRow.spec_json.includes("sensitive-token-value"), false);
  const storedSpec = JSON.parse(rawRow.spec_json) as { integrations: Array<Record<string, unknown>> };
  const encryptedSecret = ((storedSpec.integrations[0]?.secureSettings as Record<string, string>).password);
  assert.match(encryptedSecret, /^v1:/);
  assert.match((storedSpec.integrations[0]?.secureSettings as Record<string, string>)["tlsConfig.clientKey"]!, /^v1:/);

  const listed = await app.inject({ method: "GET", url: receiverCollection, headers: { authorization } });
  assert.equal(listed.statusCode, 200);
  assert.equal(listed.json().items[0].spec.integrations[0].settings.password, undefined);

  const replaced = await app.inject({
    method: "PUT",
    url: `${receiverCollection}/primary-webhook`,
    headers: { authorization },
    payload: {
      ...resource,
      metadata: { ...resource.metadata, resourceVersion: resource.metadata.resourceVersion },
      spec: {
        ...resource.spec,
        title: "Primary webhook updated",
        integrations: [{
          ...integration,
          settings: { url: "https://example.test/next" },
        }],
      },
    },
  });
  assert.equal(replaced.statusCode, 200);
  assert.equal(replaced.json().spec.integrations[0].settings.url, "https://example.test/next");
  assert.deepEqual(replaced.json().spec.integrations[0].secureFields, { password: true, "tlsConfig.clientKey": true });
  const afterPreservation = database.get<{ spec_json: string }>(
    "SELECT spec_json FROM grafana_resource WHERE group_name = ? AND resource_name = ? AND namespace = ? AND name = ?",
    "notifications.alerting.grafana.app",
    "receivers",
    "default",
    "primary-webhook",
  );
  assert.ok(afterPreservation);
  const preservedSpec = JSON.parse(afterPreservation.spec_json) as { integrations: Array<Record<string, unknown>> };
  assert.equal(((preservedSpec.integrations[0]?.secureSettings as Record<string, string>).password), encryptedSecret);

  const updatedSecret = await app.inject({
    method: "PUT",
    url: `${receiverCollection}/primary-webhook`,
    headers: { authorization },
    payload: {
      ...replaced.json(),
      spec: {
        ...replaced.json().spec,
        integrations: [{
          ...replaced.json().spec.integrations[0],
          settings: { url: "https://example.test/next", password: "new-secret-value" },
        }],
      },
    },
  });
  assert.equal(updatedSecret.statusCode, 200);
  assert.equal(updatedSecret.json().spec.integrations[0].settings.password, undefined);
  const updatedRow = database.get<{ spec_json: string }>(
    "SELECT spec_json FROM grafana_resource WHERE group_name = ? AND resource_name = ? AND namespace = ? AND name = ?",
    "notifications.alerting.grafana.app",
    "receivers",
    "default",
    "primary-webhook",
  );
  assert.ok(updatedRow);
  assert.equal(updatedRow.spec_json.includes("new-secret-value"), false);
  const updatedSpec = JSON.parse(updatedRow.spec_json) as { integrations: Array<Record<string, unknown>> };
  const reencryptedSecret = (updatedSpec.integrations[0]?.secureSettings as Record<string, string>).password;
  assert.match(reencryptedSecret, /^v1:/);
  assert.notEqual(reencryptedSecret, encryptedSecret);

  const search = await app.inject({
    method: "POST",
    url: `${receiverCollection}/search`,
    headers: { authorization },
    payload: { where: { text: { value: "webhook" } }, fields: ["name", "title"] },
  });
  assert.equal(search.statusCode, 200);
  assert.equal(search.json().metadata.totalHits, 1);

  const collectionDelete = await app.inject({ method: "DELETE", url: receiverCollection, headers: { authorization } });
  assert.equal(collectionDelete.statusCode, 405);
});

test("requires an encryption key for secure receiver settings", async (context) => {
  const { app } = await createApp(context);
  const response = await app.inject({
    method: "POST",
    url: receiverCollection,
    headers: { authorization: basic() },
    payload: webhookReceiver("no-encryption-key", { url: "https://example.test/alerts", password: "private-value" }),
  });
  assert.equal(response.statusCode, 503);
  assert.match(response.json().message, /GRAFANA_TYPESCRIPT_SECRET_KEY/);
});

test("rejects unsupported receiver versions and schemas that cannot create integrations", async (context) => {
  const { app } = await createApp(context, secretKey);
  const unsupportedType = await app.inject({
    method: "POST",
    url: receiverCollection,
    headers: { authorization: basic() },
    payload: {
      ...webhookReceiver("unsupported-type", {}),
      spec: { title: "Unsupported", integrations: [{ type: "missing-provider", version: "v1", settings: {} }] },
    },
  });
  assert.equal(unsupportedType.statusCode, 400);

  const nonCreatableVersion = await app.inject({
    method: "POST",
    url: receiverCollection,
    headers: { authorization: basic() },
    payload: {
      ...webhookReceiver("legacy-version", {}),
      spec: { title: "Legacy", integrations: [{ type: "slack", version: "v0mimir1", settings: {} }] },
    },
  });
  assert.equal(nonCreatableVersion.statusCode, 400);

  const missingRequiredSetting = await app.inject({
    method: "POST",
    url: receiverCollection,
    headers: { authorization: basic() },
    payload: webhookReceiver("missing-required", { password: "present" }),
  });
  assert.equal(missingRequiredSetting.statusCode, 422);

  const conflictingSecureAliases = await app.inject({
    method: "POST",
    url: receiverCollection,
    headers: { authorization: basic() },
    payload: webhookReceiver("conflicting-secrets", {
      url: "https://example.test/alerts",
      password: "first-secret",
      Password: "different-secret",
    }),
  });
  assert.equal(conflictingSecureAliases.statusCode, 422);

  const unknownField = await app.inject({
    method: "POST",
    url: receiverCollection,
    headers: { authorization: basic() },
    payload: {
      ...webhookReceiver("unknown-field", {}),
      spec: { title: "Unknown", integrations: [{ type: "webhook", version: "v1", settings: {}, secureSettings: {} }] },
    },
  });
  assert.equal(unknownField.statusCode, 422);
});
