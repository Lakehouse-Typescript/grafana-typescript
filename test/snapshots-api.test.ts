import assert from "node:assert/strict";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { ServiceAccountStore } from "../src/identity/service-account-store.js";
import { TeamStore } from "../src/identity/team-store.js";
import { UserStore } from "../src/identity/user-store.js";
import { ResourceStore } from "../src/resources/resource-store.js";

function createConfig(options: { nativeApi?: boolean; publicMode?: boolean } = {}): GrafanaConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "snapshot-test" },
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
    snapshots: { enabled: true, publicMode: options.publicMode ?? false, kubernetesApiEnabled: options.nativeApi ?? false },
    healthCacheMs: 5_000,
  };
}

function basic(login: string, password: string): string {
  return `Basic ${Buffer.from(`${login}:${password}`).toString("base64")}`;
}

async function createApp(
  context: { after(callback: () => void | Promise<void>): void },
  options: { nativeApi?: boolean; publicMode?: boolean } = {},
) {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const serviceAccounts = new ServiceAccountStore(database);
  const teams = new TeamStore(database);
  const resources = new ResourceStore(database);
  const config = createConfig(options);
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({ config, database, userStore: users, serviceAccountStore: serviceAccounts, teamStore: teams, resourceStore: resources });
  context.after(() => app.close());
  return { app, users, resources };
}

const nativeCollection = "/apis/dashboard.grafana.app/v0alpha1/namespaces/default/snapshots";
const legacyDashboard = "/api/dashboard/snapshots";

async function createDashboard(app: Awaited<ReturnType<typeof createApp>>["app"], uid: string) {
  const response = await app.inject({
    method: "POST",
    url: "/apis/dashboard.grafana.app/v2/namespaces/default/dashboards",
    headers: { authorization: basic("admin", "admin") },
    payload: {
      apiVersion: "dashboard.grafana.app/v2",
      kind: "Dashboard",
      metadata: { name: uid },
      spec: {
        title: "Sales Overview",
        annotations: [],
        cursorSync: "Off",
        elements: {},
        layout: { kind: "GridLayout", spec: { items: [] } },
        links: [],
        preload: false,
        tags: [],
        timeSettings: { from: "now-6h", to: "now" },
        variables: [],
      },
    },
  });
  assert.equal(response.statusCode, 201, response.body);
}

test("serves local snapshot lifecycle through native and legacy APIs", async (context) => {
  const { app, users } = await createApp(context, { nativeApi: true });
  await createDashboard(app, "sales-overview");
  const viewer = await users.createUser({
    login: "viewer",
    email: "viewer@example.test",
    password: "viewer-password",
    organizationId: 1,
    role: "Viewer",
  });
  const adminHeaders = { authorization: basic("admin", "admin") };
  const viewerHeaders = { authorization: basic("viewer", "viewer-password") };

  const discovery = await app.inject({ method: "GET", url: "/apis/dashboard.grafana.app/v0alpha1/" });
  assert.equal(discovery.statusCode, 200, discovery.body);
  assert.ok(discovery.json().resources.some((item: { name: string }) => item.name === "snapshots"));
  assert.ok(discovery.json().resources.some((item: { name: string }) => item.name === "snapshots/dashboard"));
  assert.ok(discovery.json().resources.some((item: { name: string }) => item.name === "snapshots/deletekey"));

  const created = await app.inject({
    method: "POST",
    url: "/api/snapshots/",
    headers: adminHeaders,
    payload: {
      name: "Sales weekly",
      expires: 3_600,
      dashboard: { uid: "sales-overview", title: "Sales Overview", panels: [{ id: 1 }] },
    },
  });
  assert.equal(created.statusCode, 200, created.body);
  const creation = created.json() as { key: string; deleteKey: string; url: string; deleteUrl: string };
  assert.equal(creation.key.length, 32);
  assert.equal(creation.deleteKey.length, 32);
  assert.match(creation.url, /\/dashboard\/snapshot\//);
  assert.match(creation.deleteUrl, /\/api\/snapshots-delete\//);

  const publicRead = await app.inject({ method: "GET", url: `/api/snapshots/${creation.key}` });
  assert.equal(publicRead.statusCode, 200, publicRead.body);
  assert.equal(publicRead.headers["cache-control"], "public, max-age=3600");
  assert.equal(publicRead.json().meta.isSnapshot, true);
  assert.equal(publicRead.json().dashboard.uid, "sales-overview");
  assert.equal(publicRead.json().dashboard.snapshot.originalUrl, "/d/sales-overview");

  const nativeRead = await app.inject({ method: "GET", url: `${nativeCollection}/${creation.key}` });
  assert.equal(nativeRead.statusCode, 200, nativeRead.body);
  assert.equal(nativeRead.json().spec.title, "Sales weekly");
  assert.equal(nativeRead.json().spec.deleteKey, undefined);
  assert.equal(nativeRead.json().spec.dashboard, undefined);
  assert.ok(nativeRead.json().blobs.dashboard.uid);

  const dashboardRead = await app.inject({ method: "GET", url: `${nativeCollection}/${creation.key}/dashboard` });
  assert.equal(dashboardRead.statusCode, 200, dashboardRead.body);
  assert.equal(dashboardRead.json().kind, "Dashboard");
  assert.equal(dashboardRead.json().spec.panels.length, 1);

  const deleteKeyRead = await app.inject({
    method: "GET",
    url: `${nativeCollection}/${creation.key}/deletekey`,
    headers: adminHeaders,
  });
  assert.equal(deleteKeyRead.statusCode, 200, deleteKeyRead.body);
  assert.equal(deleteKeyRead.json().deleteKey, creation.deleteKey);
  assert.equal(deleteKeyRead.json().spec.deleteKey, undefined);

  const listed = await app.inject({ method: "GET", url: nativeCollection, headers: adminHeaders });
  assert.equal(listed.statusCode, 200, listed.body);
  assert.deepEqual(listed.json().items.map((item: { metadata: { name: string } }) => item.metadata.name), [creation.key]);
  const hiddenFromViewer = await app.inject({ method: "GET", url: nativeCollection, headers: viewerHeaders });
  assert.equal(hiddenFromViewer.statusCode, 200, hiddenFromViewer.body);
  assert.deepEqual(hiddenFromViewer.json().items, []);

  const legacyList = await app.inject({ method: "GET", url: `${legacyDashboard}?query=weekly`, headers: adminHeaders });
  assert.equal(legacyList.statusCode, 200, legacyList.body);
  assert.equal(legacyList.json()[0].key, creation.key);
  assert.equal(legacyList.json()[0].name, "Sales weekly");

  const deleted = await app.inject({
    method: "DELETE",
    url: `${nativeCollection}/delete/${creation.deleteKey}`,
    headers: adminHeaders,
  });
  assert.equal(deleted.statusCode, 200, deleted.body);
  const missing = await app.inject({ method: "GET", url: `/api/snapshots/${creation.key}` });
  assert.equal(missing.statusCode, 404);
});

test("gates the native snapshot API and supports public-mode legacy sharing", async (context) => {
  const { app, users } = await createApp(context, { publicMode: true });
  const nativeDenied = await app.inject({ method: "GET", url: `${nativeCollection}/missing` });
  assert.equal(nativeDenied.statusCode, 403);
  await users.createUser({
    login: "viewer",
    email: "viewer@example.test",
    password: "viewer-password",
    organizationId: 1,
    role: "Viewer",
  });

  const created = await app.inject({
    method: "POST",
    url: "/api/snapshots",
    headers: { authorization: basic("viewer", "viewer-password") },
    payload: { dashboard: { title: "External data" } },
  });
  assert.equal(created.statusCode, 200, created.body);
  const creation = created.json() as { key: string; deleteKey: string };
  const viewerDelete = await app.inject({
    method: "DELETE",
    url: `/api/snapshots/${creation.key}`,
    headers: { authorization: basic("viewer", "viewer-password") },
  });
  assert.equal(viewerDelete.statusCode, 403);
  const deleted = await app.inject({ method: "GET", url: `/api/snapshots-delete/${creation.deleteKey}` });
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.match(deleted.json().message, /Snapshot deleted/);
  const missing = await app.inject({ method: "GET", url: `/api/snapshots/${creation.key}` });
  assert.equal(missing.statusCode, 404);
});

test("requires source dashboard visibility and reports snapshot settings", async (context) => {
  const { app } = await createApp(context, { nativeApi: true });
  await createDashboard(app, "sales-overview");
  const settings = await app.inject({
    method: "GET",
    url: `${nativeCollection}/settings`,
    headers: { authorization: basic("admin", "admin") },
  });
  assert.equal(settings.statusCode, 200, settings.body);
  assert.equal(settings.json().snapshotEnabled, true);
  assert.equal(settings.json().externalEnabled, false);

  const external = await app.inject({
    method: "POST",
    url: `${nativeCollection}/create`,
    headers: { authorization: basic("admin", "admin") },
    payload: { external: true, dashboard: { uid: "sales-overview" } },
  });
  assert.equal(external.statusCode, 403);
  const missingDashboard = await app.inject({
    method: "POST",
    url: `${nativeCollection}/create`,
    headers: { authorization: basic("admin", "admin") },
    payload: { dashboard: { uid: "missing-dashboard" } },
  });
  assert.equal(missingDashboard.statusCode, 400);
});

test("requires a signed-in user to delete a snapshot by its public key", async (context) => {
  const { app } = await createApp(context, { publicMode: true });
  const created = await app.inject({
    method: "POST",
    url: "/api/snapshots",
    headers: { authorization: basic("admin", "admin") },
    payload: { dashboard: { title: "Shared" } },
  });
  const { key } = created.json() as { key: string };
  assert.equal((await app.inject({ method: "DELETE", url: `/api/snapshots/${key}` })).statusCode, 401);
  assert.equal((await app.inject({ method: "GET", url: `/api/snapshots/${key}` })).statusCode, 200);
});

test("opens a snapshot link for a user of another organization", async (context) => {
  const { app, users } = await createApp(context);
  await createDashboard(app, "sales-overview");
  const admin = users.getProfileByLoginOrEmail("admin");
  assert.ok(admin);
  const other = users.createOrganization("Other organization", admin.id);
  await users.createUser({
    login: "other-viewer",
    email: "other-viewer@example.test",
    password: "viewer-password",
    organizationId: other.id,
    role: "Viewer",
  });
  const created = await app.inject({
    method: "POST",
    url: "/api/snapshots",
    headers: { authorization: basic("admin", "admin") },
    payload: { dashboard: { uid: "sales-overview", title: "Shared" } },
  });
  assert.equal(created.statusCode, 200, created.body);
  const read = await app.inject({
    method: "GET",
    url: `/api/snapshots/${created.json().key}`,
    headers: { authorization: basic("other-viewer", "viewer-password") },
  });
  assert.equal(read.statusCode, 200, read.body);
  assert.equal(read.json().dashboard.title, "Shared");
});

test("matches snapshot titles with wildcards in linear time", async (context) => {
  const { app } = await createApp(context);
  await createDashboard(app, "sales-overview");
  const headers = { authorization: basic("admin", "admin") };
  for (const name of ["Sales weekly", "a".repeat(200), "100% done"]) {
    const created = await app.inject({
      method: "POST",
      url: "/api/snapshots",
      headers,
      payload: { name, dashboard: { uid: "sales-overview", title: name } },
    });
    assert.equal(created.statusCode, 200, created.body);
  }
  const search = async (query: string) => {
    const response = await app.inject({ method: "GET", url: legacyDashboard, query: { query }, headers });
    assert.equal(response.statusCode, 200, response.body);
    return (response.json() as Array<{ name: string }>).map((snapshot) => snapshot.name).sort();
  };
  assert.deepEqual(await search("WEEK"), ["Sales weekly"]);
  assert.deepEqual(await search("sal%kly"), ["Sales weekly"]);
  assert.deepEqual(await search("s_les"), ["Sales weekly"]);
  assert.deepEqual(await search("kly%sal"), []);
  assert.deepEqual(await search("(week"), []);

  const startedAt = performance.now();
  assert.deepEqual(await search(`${"a%".repeat(40)}b`), []);
  assert.ok(performance.now() - startedAt < 2_000);
});

test("rejects a snapshot expiry that no date can hold", async (context) => {
  const { app } = await createApp(context);
  await createDashboard(app, "sales-overview");
  const headers = { authorization: basic("admin", "admin") };
  const tooLate = await app.inject({
    method: "POST",
    url: "/api/snapshots",
    headers,
    payload: { expires: 9_000_000_000_000, dashboard: { uid: "sales-overview", title: "Too late" } },
  });
  assert.equal(tooLate.statusCode, 400, tooLate.body);
  assert.match(tooLate.json().message, /expires/);
  assert.equal((await app.inject({ method: "GET", url: legacyDashboard, headers })).statusCode, 200);
});
