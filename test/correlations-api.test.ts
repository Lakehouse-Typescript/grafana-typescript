import assert from "node:assert/strict";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { ServiceAccountStore } from "../src/identity/service-account-store.js";
import { UserStore } from "../src/identity/user-store.js";
import { ResourceStore } from "../src/resources/resource-store.js";

const apiVersion = "correlations.grafana.app/v0alpha1";
const root = "/apis/correlations.grafana.app/v0alpha1";
const collection = `${root}/namespaces/default/correlations`;

interface CorrelationBody {
  apiVersion: string;
  kind: string;
  metadata: {
    name: string;
    labels: Record<string, string>;
    annotations: Record<string, string>;
    resourceVersion?: string;
  };
  spec: {
    type: string;
    source: { group: string; name: string };
    target?: { group: string; name: string } | null;
    label: string;
    config: {
      field: string;
      target: Record<string, unknown>;
      transformations: Array<Record<string, unknown>>;
    };
  };
}

function createConfig(): GrafanaConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "correlations-test" },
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

function basic(): string {
  return `Basic ${Buffer.from("admin:admin").toString("base64")}`;
}

function correlation(name: string, sourceName: string, target: unknown = { group: "loki", name: "logs" }): CorrelationBody {
  return {
    apiVersion,
    kind: "Correlation",
    metadata: {
      name,
      labels: { "correlations.grafana.app/sourceDS-ref": "submitted-value" },
      annotations: {},
    },
    spec: {
      type: "query",
      source: { group: "prometheus", name: sourceName },
      ...(target !== undefined ? { target } : {}),
      label: "Trace ID",
      config: {
        field: "trace_id",
        target: { query: { expr: "{trace_id=\"${__value.raw}\"}" } },
        transformations: [{ type: "regex", expression: "(?P<trace_id>.*)", field: "trace_id", mapValue: "traceId" }],
      },
    },
  };
}

async function createApp(context: { after(callback: () => void | Promise<void>): void }) {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const serviceAccounts = new ServiceAccountStore(database);
  const resources = new ResourceStore(database);
  const config = createConfig();
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({
    config,
    database,
    userStore: users,
    serviceAccountStore: serviceAccounts,
    resourceStore: resources,
  });
  context.after(() => app.close());
  return app;
}

test("serves Correlation CRUD, field selectors, and source-derived labels", async (context) => {
  const app = await createApp(context);
  const headers = { authorization: basic() };
  const discovery = await app.inject({ method: "GET", url: `${root}/` });
  assert.equal(discovery.statusCode, 200, discovery.body);
  assert.deepEqual(discovery.json().resources, [{
    name: "correlations",
    singularName: "correlation",
    namespaced: true,
    kind: "Correlation",
    verbs: ["create", "delete", "deletecollection", "get", "list", "patch", "update"],
    shortNames: [],
  }]);

  const first = correlation("correlation-a", "prom-main");
  first.metadata.annotations["grafana.app/managedBy"] = "provisioning";
  const created = await app.inject({ method: "POST", url: collection, headers, payload: first });
  assert.equal(created.statusCode, 201, created.body);
  assert.deepEqual(created.json().metadata.labels, {
    "correlations.grafana.app/sourceDS-ref": "prometheus.prom-main",
    "correlations.grafana.app/sourceDSProv-ref": "prometheus.prom-main.true",
  });

  const noTarget = correlation("correlation-b", "prom-secondary", null);
  noTarget.spec.type = "external";
  const noTargetCreated = await app.inject({ method: "POST", url: collection, headers, payload: noTarget });
  assert.equal(noTargetCreated.statusCode, 201, noTargetCreated.body);
  assert.equal(noTargetCreated.json().spec.type, "external");
  assert.equal(Object.hasOwn(noTargetCreated.json().spec, "target"), false);
  assert.equal(noTargetCreated.json().metadata.labels["correlations.grafana.app/sourceDSProv-ref"], "prometheus.prom-secondary.false");

  const sourceField = await app.inject({
    method: "GET",
    url: `${collection}?fieldSelector=${encodeURIComponent("spec.source.name=prom-main")}`,
    headers,
  });
  assert.deepEqual(sourceField.json().items.map((item: { metadata: { name: string } }) => item.metadata.name), ["correlation-a"]);
  const sourceLabel = await app.inject({
    method: "GET",
    url: `${collection}?labelSelector=${encodeURIComponent("correlations.grafana.app/sourceDS-ref=prometheus.prom-main")}`,
    headers,
  });
  assert.deepEqual(sourceLabel.json().items.map((item: { metadata: { name: string } }) => item.metadata.name), ["correlation-a"]);
  const noSearch = await app.inject({ method: "POST", url: `${collection}/search`, headers, payload: {} });
  assert.equal(noSearch.statusCode, 404);
  const targetField = await app.inject({
    method: "GET",
    url: `${collection}?fieldSelector=${encodeURIComponent("spec.target.name=logs")}`,
    headers,
  });
  assert.deepEqual(targetField.json().items.map((item: { metadata: { name: string } }) => item.metadata.name), ["correlation-a"]);
  const emptyTargetField = await app.inject({
    method: "GET",
    url: `${collection}?fieldSelector=${encodeURIComponent("spec.target.name=")}`,
    headers,
  });
  assert.deepEqual(emptyTargetField.json().items.map((item: { metadata: { name: string } }) => item.metadata.name), ["correlation-b"]);

  const invalid = correlation("invalid-correlation", "prom-main");
  invalid.spec.type = "unknown";
  const rejected = await app.inject({ method: "POST", url: collection, headers, payload: invalid });
  assert.equal(rejected.statusCode, 422);
  assert.equal(rejected.json().details.field, "spec.type");

  const current = await app.inject({ method: "GET", url: `${collection}/correlation-a`, headers });
  const resourceVersion = current.json().metadata.resourceVersion;
  const replacement = correlation("correlation-a", "prom-updated", { group: "loki", name: "updated-logs" });
  replacement.metadata.resourceVersion = resourceVersion;
  const updated = await app.inject({ method: "PUT", url: `${collection}/correlation-a`, headers, payload: replacement });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.equal(updated.json().metadata.labels["correlations.grafana.app/sourceDS-ref"], "prometheus.prom-updated");
  assert.equal(updated.json().metadata.labels["correlations.grafana.app/sourceDSProv-ref"], "prometheus.prom-updated.false");
  assert.equal(updated.json().spec.target.name, "updated-logs");

  replacement.spec.label = "stale update";
  const stale = await app.inject({ method: "PUT", url: `${collection}/correlation-a`, headers, payload: replacement });
  assert.equal(stale.statusCode, 409);

  const clearedTarget = await app.inject({
    method: "PATCH",
    url: `${collection}/correlation-a`,
    headers,
    payload: { spec: { target: null } },
  });
  assert.equal(clearedTarget.statusCode, 200, clearedTarget.body);
  assert.equal(Object.hasOwn(clearedTarget.json().spec, "target"), false);

  const deleted = await app.inject({
    method: "DELETE",
    url: `${collection}?fieldSelector=${encodeURIComponent("metadata.name=correlation-b")}`,
    headers,
  });
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.equal(deleted.json().details.deleted, 1);
  const missing = await app.inject({ method: "GET", url: `${collection}/correlation-b`, headers });
  assert.equal(missing.statusCode, 404);
});
