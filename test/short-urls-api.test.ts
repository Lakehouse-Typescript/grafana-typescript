import assert from "node:assert/strict";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { ServiceAccountStore } from "../src/identity/service-account-store.js";
import { UserStore } from "../src/identity/user-store.js";
import { ResourceStore } from "../src/resources/resource-store.js";

function createConfig(): GrafanaConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    rootUrl: "https://grafana.example.test/grafana/",
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "short-urls-test" },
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

async function createShortURLsApp(context: { after(callback: () => void | Promise<void>): void }) {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const serviceAccounts = new ServiceAccountStore(database);
  const resources = new ResourceStore(database);
  const config = createConfig();
  await users.ensureInitialAdmin(config.security);
  await users.createUser({
    login: "viewer",
    email: "viewer@example.test",
    password: "viewer-password",
    organizationId: 1,
    role: "Viewer",
  });
  const app = createGrafanaApp({
    config,
    database,
    userStore: users,
    serviceAccountStore: serviceAccounts,
    resourceStore: resources,
  });
  context.after(() => app.close());
  return { app, serviceAccounts };
}

test("serves native and legacy short URL APIs with matching permissions and redirects", async (context) => {
  const { app, serviceAccounts } = await createShortURLsApp(context);
  const adminHeaders = { authorization: basic() };
  const viewerHeaders = { authorization: basic("viewer", "viewer-password") };
  const root = "/apis/shorturl.grafana.app/v1beta1";
  const collection = `${root}/namespaces/default/shorturls`;

  const discovery = await app.inject({ method: "GET", url: `${root}/`, headers: viewerHeaders });
  assert.equal(discovery.statusCode, 200, discovery.body);
  assert.deepEqual(discovery.json().resources.map((item: { name: string }) => item.name), ["shorturls", "shorturls/status"]);

  const created = await app.inject({
    method: "POST",
    url: collection,
    headers: viewerHeaders,
    payload: {
      apiVersion: "shorturl.grafana.app/v1beta1",
      kind: "ShortURL",
      metadata: { generateName: "viewer-link-" },
      spec: { path: "d/overview/overview?view=compact" },
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  const uid = created.json().metadata.name as string;
  assert.match(uid, /^viewer-link-/);
  assert.equal(created.json().status.lastSeenAt, 0);

  const namedRead = await app.inject({ method: "GET", url: `${collection}/${uid}`, headers: viewerHeaders });
  assert.equal(namedRead.statusCode, 200, namedRead.body);
  assert.equal(namedRead.json().spec.path, "d/overview/overview?view=compact");

  for (const operation of [
    { method: "GET", url: collection },
    { method: "POST", url: `${collection}/search`, payload: { where: { text: { value: "overview" } } } },
    { method: "PUT", url: `${collection}/${uid}`, payload: namedRead.json() },
    { method: "DELETE", url: `${collection}/${uid}` },
  ] as const) {
    const denied = await app.inject({ ...operation, headers: viewerHeaders });
    assert.equal(denied.statusCode, 403, `${operation.method} ${operation.url}: ${denied.body}`);
  }

  const searched = await app.inject({
    method: "POST",
    url: `${collection}/search`,
    headers: adminHeaders,
    payload: { where: { text: { value: "overview" } }, fields: ["name", "path"] },
  });
  assert.equal(searched.statusCode, 200, searched.body);
  assert.equal(searched.json().metadata.totalHits, 1);
  assert.equal(searched.json().items[0].fields.path, "d/overview/overview?view=compact");

  const statusRead = await app.inject({ method: "GET", url: `${collection}/${uid}/status`, headers: viewerHeaders });
  assert.equal(statusRead.statusCode, 200, statusRead.body);
  const viewerStatusUpdate = await app.inject({
    method: "PUT",
    url: `${collection}/${uid}/status`,
    headers: viewerHeaders,
    payload: {
      apiVersion: "shorturl.grafana.app/v1beta1",
      kind: "ShortURL",
      metadata: { name: uid },
      status: { lastSeenAt: 1 },
    },
  });
  assert.equal(viewerStatusUpdate.statusCode, 403);

  const fetchedURL = await app.inject({ method: "GET", url: `${collection}/${uid}/goto?redirect=false`, headers: viewerHeaders });
  assert.equal(fetchedURL.statusCode, 200, fetchedURL.body);
  assert.equal(fetchedURL.json().url, "https://grafana.example.test/grafana/d/overview/overview?view=compact");
  const statusAfterResolve = await app.inject({ method: "GET", url: `${collection}/${uid}/status`, headers: viewerHeaders });
  assert.ok(statusAfterResolve.json().status.lastSeenAt > 0);
  assert.equal(typeof statusAfterResolve.json().status.lastSeenAt, "number");

  const nativeRedirect = await app.inject({ method: "GET", url: `${collection}/${uid}/goto`, headers: viewerHeaders });
  assert.equal(nativeRedirect.statusCode, 302);
  assert.equal(nativeRedirect.headers.location, "https://grafana.example.test/grafana/d/overview/overview?view=compact");

  const beforeStatusUpdate = await app.inject({ method: "GET", url: `${collection}/${uid}`, headers: adminHeaders });
  const adminStatusUpdate = await app.inject({
    method: "PUT",
    url: `${collection}/${uid}/status`,
    headers: adminHeaders,
    payload: {
      apiVersion: "shorturl.grafana.app/v1beta1",
      kind: "ShortURL",
      metadata: { name: uid, resourceVersion: beforeStatusUpdate.json().metadata.resourceVersion },
      status: { lastSeenAt: 123, additionalFields: {} },
    },
  });
  assert.equal(adminStatusUpdate.statusCode, 200, adminStatusUpdate.body);

  const current = await app.inject({ method: "GET", url: `${collection}/${uid}`, headers: adminHeaders });
  const updated = await app.inject({
    method: "PUT",
    url: `${collection}/${uid}`,
    headers: adminHeaders,
    payload: { ...current.json(), spec: { path: "explore?orgId=1" } },
  });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.equal(updated.json().spec.path, "explore?orgId=1");
  assert.equal(updated.json().status.lastSeenAt, 123);

  const legacyCreated = await app.inject({
    method: "POST",
    url: "/api/short-urls",
    headers: viewerHeaders,
    payload: { path: "d/legacy/legacy-dashboard?view=table" },
  });
  assert.equal(legacyCreated.statusCode, 200, legacyCreated.body);
  assert.match(legacyCreated.headers.warning ?? "", /Deprecated API/);
  assert.equal(legacyCreated.headers["x-api-replacement"], "/apis/shorturl.grafana.app/v1beta1/namespaces/{namespace}/shorturls");
  const legacyUID = legacyCreated.json().uid as string;
  assert.equal(legacyCreated.json().url, `https://grafana.example.test/grafana/goto/${legacyUID}?orgId=1`);

  const legacyRead = await app.inject({ method: "GET", url: `/api/short-urls/${legacyUID}`, headers: viewerHeaders });
  assert.equal(legacyRead.statusCode, 200, legacyRead.body);
  assert.deepEqual(legacyRead.json(), { uid: legacyUID, path: "d/legacy/legacy-dashboard?view=table", lastSeenAt: 0 });
  assert.equal(legacyRead.headers["x-api-replacement"], `/apis/shorturl.grafana.app/v1beta1/namespaces/{namespace}/shorturls/${legacyUID}`);

  const legacyRedirect = await app.inject({ method: "GET", url: `/goto/${legacyUID}`, headers: viewerHeaders });
  assert.equal(legacyRedirect.statusCode, 302);
  assert.equal(legacyRedirect.headers.location, "https://grafana.example.test/grafana/d/legacy/legacy-dashboard?view=table");
  const missingLegacyRedirect = await app.inject({ method: "GET", url: "/goto/missing-short-url", headers: viewerHeaders });
  assert.equal(missingLegacyRedirect.statusCode, 308);
  assert.equal(missingLegacyRedirect.headers.location, "https://grafana.example.test/grafana/");

  const longUID = `native-${"x".repeat(40)}`;
  const longLegacyRead = await app.inject({ method: "GET", url: `/api/short-urls/${longUID}`, headers: viewerHeaders });
  assert.equal(longLegacyRead.statusCode, 404, longLegacyRead.body);

  for (const [index, path] of [
    "https://evil.example/path",
    "/absolute/path",
    "../outside",
    "folder/../outside",
    "..\\outside",
    "//evil.example/path",
    "\\\\evil.example\\path",
    "javascript:alert(1)",
  ].entries()) {
    const rejected = await app.inject({
      method: "POST",
      url: collection,
      headers: viewerHeaders,
      payload: {
        apiVersion: "shorturl.grafana.app/v1beta1",
        kind: "ShortURL",
        metadata: { name: `unsafe-${index}` },
        spec: { path },
      },
    });
    assert.equal(rejected.statusCode, 422, `${path}: ${rejected.body}`);
  }

  const noneAccount = serviceAccounts.create(1, "none-role-short-url", "None");
  const noneToken = serviceAccounts.createToken(noneAccount.id, 1, "short-url-token");
  const noneHeaders = { authorization: `Bearer ${noneToken.key}` };
  const noneCreated = await app.inject({
    method: "POST",
    url: collection,
    headers: noneHeaders,
    payload: {
      apiVersion: "shorturl.grafana.app/v1beta1",
      kind: "ShortURL",
      metadata: { name: "none-role-link" },
      spec: { path: "explore" },
    },
  });
  assert.equal(noneCreated.statusCode, 201, noneCreated.body);
  const noneRead = await app.inject({ method: "GET", url: `${collection}/none-role-link`, headers: noneHeaders });
  assert.equal(noneRead.statusCode, 200, noneRead.body);
  const noneGoto = await app.inject({ method: "GET", url: `${collection}/none-role-link/goto`, headers: noneHeaders });
  assert.equal(noneGoto.statusCode, 302);

  const adminDelete = await app.inject({ method: "DELETE", url: `${collection}/${uid}`, headers: adminHeaders });
  assert.equal(adminDelete.statusCode, 200, adminDelete.body);
  const deletedRead = await app.inject({ method: "GET", url: `${collection}/${uid}`, headers: viewerHeaders });
  assert.equal(deletedRead.statusCode, 404);
});

test("keeps short URL redirects inside Grafana", async (context) => {
  const { app } = await createShortURLsApp(context);
  const headers = { authorization: basic() };
  for (const path of ["d/../../admin", "%2e%2e/admin", "https://evil.example.test/", "\\\\evil.example.test", "http://["]) {
    const response = await app.inject({ method: "POST", url: "/api/short-urls", headers, payload: { path } });
    assert.ok(response.statusCode >= 400 && response.statusCode < 500, `${path}: ${response.statusCode} ${response.body}`);
  }

  const created = await app.inject({
    method: "POST",
    url: "/api/short-urls",
    headers,
    payload: { path: "d/übersicht/start?var-name=größe 1" },
  });
  assert.equal(created.statusCode, 200, created.body);
  const redirect = await app.inject({ method: "GET", url: `/goto/${created.json().uid}`, headers });
  assert.equal(redirect.statusCode, 302, redirect.body);
  assert.equal(
    redirect.headers.location,
    "https://grafana.example.test/grafana/d/%C3%BCbersicht/start?var-name=gr%C3%B6%C3%9Fe%201",
  );
});
