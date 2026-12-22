import assert from "node:assert/strict";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { ServiceAccountStore } from "../src/identity/service-account-store.js";
import { UserStore } from "../src/identity/user-store.js";
import { ResourceStore } from "../src/resources/resource-store.js";

const root = "/apis/investigations.grafana.app/v0alpha1";
const investigations = `${root}/namespaces/default/investigations`;
const indexes = `${root}/namespaces/default/investigationindexes`;
const apiVersion = "investigations.grafana.app/v0alpha1";

function createConfig(): GrafanaConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "investigations-test" },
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

function person(uid = "user-1") {
  return { uid, name: "User One", gravatarUrl: "https://example.test/avatar.png" };
}

function viewMode() {
  return { mode: "investigation", showComments: true, showTooltips: false };
}

function collectable(id = "collectable-1") {
  return {
    id,
    createdAt: "2026-12-20T10:00:00Z",
    title: "Request latency",
    origin: "explore",
    type: "query",
    queries: ["rate(http_requests_total[5m])"],
    timeRange: {
      from: "now-1h",
      to: "now",
      raw: { from: "now-1h", to: "now" },
    },
    datasource: { uid: "prom-main" },
    url: "/explore?left=...",
    note: "Latency increased after deploy",
    noteUpdatedAt: "2026-12-20T10:05:00Z",
    fieldConfig: "{}",
    logoPath: "/public/plugins/prometheus/img/prometheus_logo.svg",
  };
}

function investigation(name: string) {
  return {
    apiVersion,
    kind: "Investigation",
    metadata: { name },
    spec: {
      title: "Request investigation",
      createdByProfile: person(),
      hasCustomName: false,
      isFavorite: true,
      overviewNote: "Review the latency increase",
      overviewNoteUpdatedAt: "2026-12-20T10:06:00Z",
      collectables: [collectable()],
      viewMode: viewMode(),
    },
    status: {
      operatorStates: {
        index: {
          lastEvaluation: "2026-12-20T10:07:00Z",
          state: "success",
          descriptiveState: "Indexed",
          details: { count: 1 },
        },
      },
    },
  };
}

function investigationIndex(name: string) {
  return {
    apiVersion,
    kind: "InvestigationIndex",
    metadata: { name },
    spec: {
      title: "My Investigations",
      owner: person(),
      investigationSummaries: [{
        title: "Request investigation",
        createdByProfile: person(),
        hasCustomName: false,
        isFavorite: true,
        overviewNote: "Review the latency increase",
        overviewNoteUpdatedAt: "2026-12-20T10:06:00Z",
        viewMode: viewMode(),
        collectableSummaries: [{
          id: "collectable-1",
          title: "Request latency",
          logoPath: "/public/plugins/prometheus/img/prometheus_logo.svg",
          origin: "explore",
        }],
      }],
    },
    status: {},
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

test("serves Investigation and InvestigationIndex CRUD with pinned discovery", async (context) => {
  const app = await createApp(context);
  const headers = { authorization: basic() };
  const discovery = await app.inject({ method: "GET", url: `${root}/`, headers });
  assert.equal(discovery.statusCode, 200, discovery.body);
  assert.deepEqual(discovery.json().resources, [
    {
      name: "investigations",
      singularName: "investigation",
      namespaced: true,
      kind: "Investigation",
      verbs: ["create", "delete", "deletecollection", "get", "list", "patch", "update"],
      shortNames: [],
    },
    {
      name: "investigationindexes",
      singularName: "investigationindex",
      namespaced: true,
      kind: "InvestigationIndex",
      verbs: ["create", "delete", "deletecollection", "get", "list", "patch", "update"],
      shortNames: [],
    },
  ]);

  const created = await app.inject({
    method: "POST",
    url: investigations,
    headers,
    payload: investigation("latency-investigation"),
  });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.json().spec.collectables[0].datasource.uid, "prom-main");
  assert.equal(created.json().status.operatorStates.index.state, "success");

  const current = await app.inject({
    method: "GET",
    url: `${investigations}/latency-investigation`,
    headers,
  });
  assert.equal(current.statusCode, 200, current.body);
  const replacement = current.json();
  replacement.metadata.resourceVersion = current.json().metadata.resourceVersion;
  replacement.spec.title = "Latency follow-up";
  replacement.status.operatorStates.index.state = "in_progress";
  const updated = await app.inject({
    method: "PUT",
    url: `${investigations}/latency-investigation`,
    headers,
    payload: replacement,
  });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.equal(updated.json().spec.title, "Latency follow-up");
  assert.equal(updated.json().status.operatorStates.index.state, "in_progress");

  const patched = await app.inject({
    method: "PATCH",
    url: `${investigations}/latency-investigation`,
    headers,
    payload: { spec: { overviewNote: "New note" } },
  });
  assert.equal(patched.statusCode, 200, patched.body);
  assert.equal(patched.json().spec.overviewNote, "New note");
  assert.equal(patched.json().spec.collectables[0].id, "collectable-1");
  assert.equal(patched.json().status.operatorStates.index.state, "in_progress");

  const listed = await app.inject({ method: "GET", url: investigations, headers });
  assert.deepEqual(listed.json().items.map((item: { metadata: { name: string } }) => item.metadata.name), ["latency-investigation"]);

  const index = await app.inject({
    method: "POST",
    url: indexes,
    headers,
    payload: investigationIndex("user-1"),
  });
  assert.equal(index.statusCode, 201, index.body);
  assert.equal(index.json().spec.investigationSummaries[0].collectableSummaries[0].id, "collectable-1");

  const deleted = await app.inject({
    method: "DELETE",
    url: `${investigations}?fieldSelector=${encodeURIComponent("metadata.name=latency-investigation")}`,
    headers,
  });
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.equal(deleted.json().details.deleted, 1);
});

test("validates Investigation fields against the pinned v0alpha1 schema", async (context) => {
  const app = await createApp(context);
  const headers = { authorization: basic() };
  const invalidCollectable = investigation("invalid-investigation");
  (invalidCollectable.spec.collectables[0]!.timeRange.raw as unknown as Record<string, unknown>).from = 7;
  const badNestedValue = await app.inject({ method: "POST", url: investigations, headers, payload: invalidCollectable });
  assert.equal(badNestedValue.statusCode, 422);
  assert.equal(badNestedValue.json().details.field, "spec.collectables[0].timeRange.raw.from");

  const missingStatus = investigation("missing-status") as Record<string, unknown>;
  delete missingStatus.status;
  const rejectedStatus = await app.inject({ method: "POST", url: investigations, headers, payload: missingStatus });
  assert.equal(rejectedStatus.statusCode, 422);
  assert.equal(rejectedStatus.json().details.field, "status");

  const invalidSummary = investigationIndex("invalid-index");
  invalidSummary.spec.investigationSummaries[0]!.collectableSummaries[0]!.logoPath = 4 as unknown as string;
  const badIndex = await app.inject({ method: "POST", url: indexes, headers, payload: invalidSummary });
  assert.equal(badIndex.statusCode, 422);
  assert.equal(badIndex.json().details.field, "spec.investigationSummaries[0].collectableSummaries[0].logoPath");
});
