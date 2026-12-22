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
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "playlists-test" },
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

async function createPlaylistsApp(context: { after(callback: () => void | Promise<void>): void }) {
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
  return { app, database, users, resources };
}

test("serves native and legacy playlist APIs from shared storage", async (context) => {
  const { app, users, resources } = await createPlaylistsApp(context);
  const adminHeaders = { authorization: basic() };
  const alphaRoot = "/apis/playlist.grafana.app/v0alpha1";
  const v1Root = "/apis/playlist.grafana.app/v1";
  const alphaCollection = `${alphaRoot}/namespaces/default/playlists`;
  const v1Collection = `${v1Root}/namespaces/default/playlists`;

  for (const root of [alphaRoot, v1Root]) {
    const discovery = await app.inject({ method: "GET", url: `${root}/`, headers: adminHeaders });
    assert.equal(discovery.statusCode, 200, discovery.body);
    assert.deepEqual(discovery.json().resources.map((item: { name: string }) => item.name), ["playlists", "playlists/status"]);
  }

  const created = await app.inject({
    method: "POST",
    url: alphaCollection,
    headers: adminHeaders,
    payload: {
      apiVersion: "playlist.grafana.app/v0alpha1",
      kind: "Playlist",
      metadata: { name: "morning" },
      spec: {
        title: "Morning dashboards",
        interval: "5m",
        items: [
          { type: "dashboard_by_tag", value: "operations", interval: "30s" },
          { type: "dashboard_by_uid", value: "overview" },
        ],
      },
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.json().apiVersion, "playlist.grafana.app/v0alpha1");
  const legacyId = resources.getLegacyPlaylistId("default", "morning");
  assert.equal(resources.findLegacyPlaylistUidById("default", legacyId), "morning");

  const throughV1 = await app.inject({ method: "GET", url: `${v1Collection}/morning`, headers: adminHeaders });
  assert.equal(throughV1.statusCode, 200, throughV1.body);
  assert.equal(throughV1.json().apiVersion, "playlist.grafana.app/v1");
  assert.equal(throughV1.json().spec.title, "Morning dashboards");
  assert.equal(throughV1.json().spec.items[0].interval, "30s");

  const searched = await app.inject({
    method: "POST",
    url: `${v1Collection}/search`,
    headers: adminHeaders,
    payload: {
      where: { text: { value: "morning", fields: ["title"] } },
      fields: ["name", "title"],
      facets: ["title"],
    },
  });
  assert.equal(searched.statusCode, 200, searched.body);
  assert.equal(searched.json().metadata.totalHits, 1);
  assert.deepEqual(searched.json().items[0].fields, { name: "morning", title: "Morning dashboards" });

  const statusUpdated = await app.inject({
    method: "PUT",
    url: `${v1Collection}/morning/status`,
    headers: adminHeaders,
    payload: {
      apiVersion: "playlist.grafana.app/v1",
      kind: "Playlist",
      metadata: { name: "morning", resourceVersion: throughV1.json().metadata.resourceVersion },
      status: {
        operatorStates: {
          reconciler: { lastEvaluation: "7", state: "success", descriptiveState: "Ready" },
        },
      },
    },
  });
  assert.equal(statusUpdated.statusCode, 200, statusUpdated.body);
  assert.equal(statusUpdated.json().status.operatorStates.reconciler.state, "success");

  const nativeCurrent = await app.inject({ method: "GET", url: `${v1Collection}/morning`, headers: adminHeaders });
  const replaced = await app.inject({
    method: "PUT",
    url: `${v1Collection}/morning`,
    headers: adminHeaders,
    payload: {
      ...nativeCurrent.json(),
      spec: { ...nativeCurrent.json().spec, title: "Evening dashboards" },
    },
  });
  assert.equal(replaced.statusCode, 200, replaced.body);

  const legacySearch = await app.inject({ method: "GET", url: "/api/playlists?query=EVENING", headers: adminHeaders });
  assert.equal(legacySearch.statusCode, 200, legacySearch.body);
  assert.deepEqual(legacySearch.json(), [{ id: legacyId, uid: "morning", name: "Evening dashboards", interval: "5m" }]);
  const legacyRead = await app.inject({ method: "GET", url: "/api/playlists/morning", headers: adminHeaders });
  assert.equal(legacyRead.statusCode, 200, legacyRead.body);
  assert.equal(legacyRead.json().id, legacyId);
  assert.deepEqual(legacyRead.json().items, [
    { type: "dashboard_by_tag", value: "operations" },
    { type: "dashboard_by_uid", value: "overview" },
  ]);
  const legacyItems = await app.inject({ method: "GET", url: "/api/playlists/morning/items", headers: adminHeaders });
  assert.deepEqual(legacyItems.json(), legacyRead.json().items);

  const legacyUpdate = await app.inject({
    method: "PUT",
    url: "/api/playlists/morning",
    headers: adminHeaders,
    payload: {
      name: "Night dashboards",
      interval: "2m",
      items: [{ type: "dashboard_by_uid", value: "night" }],
    },
  });
  assert.equal(legacyUpdate.statusCode, 200, legacyUpdate.body);
  assert.equal(legacyUpdate.json().id, legacyId);
  assert.equal(legacyUpdate.json().name, "Night dashboards");
  const sharedNativeRead = await app.inject({ method: "GET", url: `${alphaCollection}/morning`, headers: adminHeaders });
  assert.equal(sharedNativeRead.json().spec.title, "Night dashboards");

  const legacyCreated = await app.inject({
    method: "POST",
    url: "/api/playlists",
    headers: adminHeaders,
    payload: {
      name: "Incident review",
      interval: "3m",
      items: [{ type: "dashboard_by_tag", value: "incident" }],
    },
  });
  assert.equal(legacyCreated.statusCode, 200, legacyCreated.body);
  assert.equal(legacyCreated.json().name, "Incident review");
  assert.ok(legacyCreated.json().id > 0);
  const legacyGeneratedUID = legacyCreated.json().uid as string;
  const nativeLegacyCreated = await app.inject({ method: "GET", url: `${v1Collection}/${legacyGeneratedUID}`, headers: adminHeaders });
  assert.equal(nativeLegacyCreated.statusCode, 200, nativeLegacyCreated.body);
  assert.equal(nativeLegacyCreated.json().spec.title, "Incident review");
  const legacyCreateDelete = await app.inject({ method: "DELETE", url: `/api/playlists/${legacyGeneratedUID}`, headers: adminHeaders });
  assert.equal(legacyCreateDelete.statusCode, 200, legacyCreateDelete.body);

  const invalidNativePlaylist = await app.inject({
    method: "POST",
    url: v1Collection,
    headers: adminHeaders,
    payload: {
      apiVersion: "playlist.grafana.app/v1",
      kind: "Playlist",
      metadata: { name: "invalid-playlist" },
      spec: { title: "Invalid playlist", interval: "5m", items: [{ type: "dashboard_by_folder", value: "ops" }] },
    },
  });
  assert.equal(invalidNativePlaylist.statusCode, 422);

  const viewer = await users.createUser({
    login: "playlist-viewer",
    email: "playlist-viewer@example.test",
    password: "viewer-password",
    organizationId: 1,
    role: "Viewer",
  });
  const viewerHeaders = { authorization: basic(viewer.login, "viewer-password") };
  const deniedNativeWrite = await app.inject({
    method: "POST",
    url: v1Collection,
    headers: viewerHeaders,
    payload: {
      apiVersion: "playlist.grafana.app/v1",
      kind: "Playlist",
      metadata: { name: "viewer-playlist" },
      spec: { title: "Viewer playlist", interval: "5m", items: [] },
    },
  });
  assert.equal(deniedNativeWrite.statusCode, 403);
  const deniedLegacyWrite = await app.inject({
    method: "POST",
    url: "/api/playlists",
    headers: viewerHeaders,
    payload: { name: "Viewer playlist", interval: "5m", items: [] },
  });
  assert.equal(deniedLegacyWrite.statusCode, 403);

  const legacyDelete = await app.inject({ method: "DELETE", url: "/api/playlists/morning", headers: adminHeaders });
  assert.equal(legacyDelete.statusCode, 200, legacyDelete.body);
  assert.equal(resources.findLegacyPlaylistUidById("default", legacyId), null);
  const afterLegacyDelete = await app.inject({ method: "GET", url: `${v1Collection}/morning`, headers: adminHeaders });
  assert.equal(afterLegacyDelete.statusCode, 404);

  const collectionPlaylist = await app.inject({
    method: "POST",
    url: v1Collection,
    headers: adminHeaders,
    payload: {
      apiVersion: "playlist.grafana.app/v1",
      kind: "Playlist",
      metadata: { name: "collection-playlist" },
      spec: { title: "Collection playlist", interval: "5m", items: [] },
    },
  });
  assert.equal(collectionPlaylist.statusCode, 201, collectionPlaylist.body);
  const collectionDelete = await app.inject({ method: "DELETE", url: v1Collection, headers: adminHeaders });
  assert.equal(collectionDelete.statusCode, 200, collectionDelete.body);
  assert.equal(collectionDelete.json().details.deleted, 1);
});

test("backfills legacy playlist IDs when the resource schema is upgraded", async (context) => {
  const { app, database, resources } = await createPlaylistsApp(context);
  const headers = { authorization: basic() };
  const created = await app.inject({
    method: "POST",
    url: "/apis/playlist.grafana.app/v1/namespaces/default/playlists",
    headers,
    payload: {
      apiVersion: "playlist.grafana.app/v1",
      kind: "Playlist",
      metadata: { name: "migrated-playlist" },
      spec: { title: "Migrated playlist", interval: "5m", items: [] },
    },
  });
  assert.equal(created.statusCode, 201, created.body);

  database.exec("DROP TABLE grafana_legacy_playlist_id; DELETE FROM grafana_resource_schema_migration WHERE version = 9;");
  const migratedStore = new ResourceStore(database);
  const legacyId = migratedStore.getLegacyPlaylistId("default", "migrated-playlist");
  assert.ok(legacyId > 0);
  assert.equal(migratedStore.findLegacyPlaylistUidById("default", legacyId), "migrated-playlist");
  assert.equal(resources.getLegacyPlaylistId("default", "migrated-playlist"), legacyId);
});
