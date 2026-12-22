import assert from "node:assert/strict";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { UserStore } from "../src/identity/user-store.js";
import { ResourceStore } from "../src/resources/resource-store.js";
import type { AdvisorCheckProvider } from "../src/resources/advisor.js";

function createConfig(): GrafanaConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "advisor-test" },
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

function authorization(): string {
  return `Basic ${Buffer.from("admin:admin").toString("base64")}`;
}

async function createApp(
  context: { after(callback: () => void | Promise<void>): void },
  advisorCheckProvider?: AdvisorCheckProvider,
) {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const resources = new ResourceStore(database);
  const config = createConfig();
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({
    config,
    database,
    userStore: users,
    resourceStore: resources,
    ...(advisorCheckProvider ? { advisorCheckProvider } : {}),
  });
  context.after(() => app.close());
  return app;
}

test("serves Advisor discovery and translations", async (context) => {
  const app = await createApp(context);
  const headers = { authorization: authorization() };
  const group = await app.inject({ method: "GET", url: "/apis/advisor.grafana.app/v0alpha1/", headers });
  assert.equal(group.statusCode, 200, group.body);
  assert.deepEqual(group.json().resources.map((resource: { name: string }) => resource.name), [
    "checks", "checks/status", "checktypes", "checktypes/status",
  ]);

  const english = await app.inject({
    method: "GET",
    url: "/apis/advisor.grafana.app/v0alpha1/namespaces/default/translations",
    headers,
  });
  assert.equal(english.statusCode, 200, english.body);
  assert.equal(english.json().translations["advisor.datasource.name"], "data source");

  const german = await app.inject({
    method: "GET",
    url: "/apis/advisor.grafana.app/v0alpha1/namespaces/default/translations?lang=de-DE",
    headers,
  });
  assert.equal(german.statusCode, 200, german.body);
  assert.ok(german.json().translations["advisor.datasource.name"]);

  const validMissingLocale = await app.inject({
    method: "GET",
    url: "/apis/advisor.grafana.app/v0alpha1/namespaces/default/translations?lang=pt",
    headers,
  });
  assert.deepEqual(validMissingLocale.json().translations, {});

  const invalidLocale = await app.inject({
    method: "GET",
    url: "/apis/advisor.grafana.app/v0alpha1/namespaces/default/translations?lang=bad_locale",
    headers,
  });
  assert.equal(invalidLocale.statusCode, 400);

  const registration = await app.inject({
    method: "POST",
    url: "/apis/advisor.grafana.app/v0alpha1/namespaces/default/register",
    headers,
  });
  assert.equal(registration.statusCode, 503);
});

test("registers check types and stores provider check reports", async (context) => {
  const runInputs: Array<{ retryItemID?: string }> = [];
  const provider: AdvisorCheckProvider = {
    getCheckTypes: () => [{
      id: "datasource",
      name: "data source",
      steps: [{
        title: "Health check",
        description: "Checks if a data source is healthy.",
        stepID: "health-check",
        resolution: "Go to the data source configuration page and address the issues reported.",
      }],
    }],
    runCheck: ({ retryItemID }) => {
      runInputs.push(retryItemID === undefined ? {} : { retryItemID });
      return {
        count: runInputs.length,
        failures: [{
          severity: "low",
          stepID: "health-check",
          item: "Prometheus",
          itemID: "prometheus",
          links: [{ url: "/datasources/edit/prometheus", message: "View data source" }],
        }],
      };
    },
  };
  const app = await createApp(context, provider);
  const headers = { authorization: authorization() };
  const register = await app.inject({
    method: "POST",
    url: "/apis/advisor.grafana.app/v0alpha1/namespaces/default/register",
    headers,
  });
  assert.equal(register.statusCode, 200, register.body);
  assert.equal(register.json().message, "Check types registered successfully");

  const checkTypes = await app.inject({
    method: "GET",
    url: "/apis/advisor.grafana.app/v0alpha1/namespaces/default/checktypes",
    headers,
  });
  assert.equal(checkTypes.statusCode, 200, checkTypes.body);
  assert.equal(checkTypes.json().items[0].metadata.name, "datasource");
  assert.equal(checkTypes.json().items[0].metadata.annotations["advisor.grafana.app/checktype-name"], "data source");

  const created = await app.inject({
    method: "POST",
    url: "/apis/advisor.grafana.app/v0alpha1/namespaces/default/checks",
    headers,
    payload: {
      apiVersion: "advisor.grafana.app/v0alpha1",
      kind: "Check",
      metadata: { name: "datasource-check", labels: { "advisor.grafana.app/type": "datasource" } },
      spec: { data: { source: "test" } },
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.json().status.report.count, 1);
  assert.equal(created.json().metadata.annotations["advisor.grafana.app/status"], "processed");

  const retry = await app.inject({
    method: "PATCH",
    url: "/apis/advisor.grafana.app/v0alpha1/namespaces/default/checks/datasource-check",
    headers,
    payload: {
      metadata: { annotations: { "advisor.grafana.app/retry": "prometheus" } },
    },
  });
  assert.equal(retry.statusCode, 200, retry.body);
  assert.equal(retry.json().status.report.count, 2);
  assert.deepEqual(runInputs, [{}, { retryItemID: "prometheus" }]);

  const missingType = await app.inject({
    method: "POST",
    url: "/apis/advisor.grafana.app/v0alpha1/namespaces/default/checks",
    headers,
    payload: {
      apiVersion: "advisor.grafana.app/v0alpha1",
      kind: "Check",
      metadata: { name: "missing-type" },
      spec: {},
    },
  });
  assert.equal(missingType.statusCode, 422);
});
