import assert from "node:assert/strict";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { ServiceAccountStore } from "../src/identity/service-account-store.js";
import { UserStore } from "../src/identity/user-store.js";
import { annotationResourceDefinitions } from "../src/resources/annotations.js";
import { ResourceStore } from "../src/resources/resource-store.js";

function createConfig(): GrafanaConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "annotations-test" },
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

async function createAnnotationsApp(context: { after(callback: () => void | Promise<void>): void }) {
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

function dashboard(uid: string) {
  return {
    apiVersion: "dashboard.grafana.app/v2",
    kind: "Dashboard",
    metadata: { name: uid },
    spec: {
      title: "Annotation access dashboard",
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
  };
}

test("serves versioned and legacy annotation APIs from shared storage", async (context) => {
  const { app, users, resources } = await createAnnotationsApp(context);
  const headers = { authorization: basic() };
  const alphaRoot = "/apis/annotation.grafana.app/v0alpha1";
  const betaRoot = "/apis/annotation.grafana.app/v1beta1";
  const alphaCollection = `${alphaRoot}/namespaces/default/annotations`;
  const betaCollection = `${betaRoot}/namespaces/default/annotations`;

  for (const root of [alphaRoot, betaRoot]) {
    const discovery = await app.inject({ method: "GET", url: `${root}/`, headers });
    assert.equal(discovery.statusCode, 200);
    assert.deepEqual(discovery.json().resources.map((item: { name: string }) => item.name), [
      "annotations",
      "annotations/status",
    ]);
  }

  const clientTombstone = await app.inject({
    method: "POST",
    url: alphaCollection,
    headers,
    payload: {
      apiVersion: "annotation.grafana.app/v0alpha1",
      kind: "Annotation",
      metadata: { name: "client-tombstone", deletionTimestamp: new Date().toISOString() },
      spec: { time: 1_700_000_000_000, text: "Client deletion timestamp" },
    },
  });
  assert.equal(clientTombstone.statusCode, 400);

  const nativeCreated = await app.inject({
    method: "POST",
    url: alphaCollection,
    headers,
    payload: {
      apiVersion: "annotation.grafana.app/v0alpha1",
      kind: "Annotation",
      metadata: { name: "native-annotation" },
      spec: { time: 1_700_000_000_000, text: "Native deployment", tags: ["deploy", "production"], scopes: ["team-a"] },
    },
  });
  assert.equal(nativeCreated.statusCode, 201, nativeCreated.body);
  assert.equal(nativeCreated.json().metadata.annotations["grafana.app/createdBy"], users.getByLogin("admin")?.uid);
  const nativeLegacyId = resources.getLegacyAnnotationId("default", "native-annotation");
  assert.ok(nativeLegacyId > 0);

  const throughBeta = await app.inject({
    method: "GET",
    url: `${betaCollection}/native-annotation`,
    headers,
  });
  assert.equal(throughBeta.statusCode, 200, throughBeta.body);
  assert.equal(throughBeta.json().apiVersion, "annotation.grafana.app/v1beta1");
  assert.equal(throughBeta.json().spec.text, "Native deployment");

  const tagSearch = await app.inject({
    method: "GET",
    url: `${betaRoot}/namespaces/default/search?tag=deploy&scope=team-a&createdBy=${users.getByLogin("admin")?.uid}`,
    headers,
  });
  assert.equal(tagSearch.statusCode, 200, tagSearch.body);
  assert.deepEqual(tagSearch.json().items.map((item: { metadata: { name: string } }) => item.metadata.name), ["native-annotation"]);

  const resourceSearch = await app.inject({
    method: "POST",
    url: `${betaCollection}/search`,
    headers,
    payload: {
      where: { filter: { field: "text", operator: "In", values: ["Native deployment"] } },
      fields: ["name", "text"],
      facets: ["text"],
    },
  });
  assert.equal(resourceSearch.statusCode, 200, resourceSearch.body);
  assert.equal(resourceSearch.json().metadata.totalHits, 1);
  assert.deepEqual(resourceSearch.json().items[0].fields, { name: "native-annotation", text: "Native deployment" });

  const nativeStatus = await app.inject({
    method: "PUT",
    url: `${betaCollection}/native-annotation/status`,
    headers,
    payload: {
      apiVersion: "annotation.grafana.app/v1beta1",
      kind: "Annotation",
      metadata: { name: "native-annotation", resourceVersion: throughBeta.json().metadata.resourceVersion },
      status: {
        operatorStates: {
          persistence: { lastEvaluation: "9", state: "success", descriptiveState: "Stored" },
        },
      },
    },
  });
  assert.equal(nativeStatus.statusCode, 200, nativeStatus.body);
  assert.equal(nativeStatus.json().status.operatorStates.persistence.state, "success");

  const immutableUpdate = await app.inject({
    method: "PUT",
    url: `${betaCollection}/native-annotation`,
    headers,
    payload: {
      ...throughBeta.json(),
      spec: { ...throughBeta.json().spec, timeEnd: 1_700_000_000_001 },
    },
  });
  assert.equal(immutableUpdate.statusCode, 400);
  assert.match(immutableUpdate.json().message, /spec.timeEnd is immutable/);

  const legacyCreated = await app.inject({
    method: "POST",
    url: "/api/annotations",
    headers,
    payload: {
      time: 1_700_000_100_000,
      text: "Legacy deployment",
      tags: ["deploy", "legacy"],
      data: { source: "release-pipeline" },
    },
  });
  assert.equal(legacyCreated.statusCode, 200, legacyCreated.body);
  const legacyId = legacyCreated.json().id as number;
  const legacyUid = resources.findLegacyAnnotationUidById("default", legacyId);
  assert.ok(legacyUid);
  assert.equal(resources.getLegacyAnnotationId("default", legacyUid!), legacyId);

  const legacyRead = await app.inject({ method: "GET", url: `/api/annotations/${legacyId}`, headers });
  assert.equal(legacyRead.statusCode, 200);
  assert.deepEqual(legacyRead.json().data, { source: "release-pipeline" });
  assert.equal(legacyRead.json().text, "Legacy deployment");

  const legacyUpdate = await app.inject({
    method: "PATCH",
    url: `/api/annotations/${legacyId}`,
    headers,
    payload: { text: "Updated deployment", tags: ["deploy", "updated"] },
  });
  assert.equal(legacyUpdate.statusCode, 200, legacyUpdate.body);
  const sharedRead = await app.inject({ method: "GET", url: `${betaCollection}/${legacyUid}`, headers });
  assert.equal(sharedRead.statusCode, 200);
  assert.equal(sharedRead.json().spec.text, "Updated deployment");
  assert.deepEqual(sharedRead.json().spec.tags, ["deploy", "updated"]);

  const graphiteCreated = await app.inject({
    method: "POST",
    url: "/api/annotations/graphite",
    headers,
    payload: { what: "Deploy marker", when: 1_700_000_200, tags: "deploy graphite", data: "main" },
  });
  assert.equal(graphiteCreated.statusCode, 200, graphiteCreated.body);
  const graphiteRead = await app.inject({ method: "GET", url: `/api/annotations/${graphiteCreated.json().id}`, headers });
  assert.equal(graphiteRead.statusCode, 200);
  assert.equal(graphiteRead.json().time, 1_700_000_200_000);
  assert.equal(graphiteRead.json().text, "Deploy marker\nmain");
  assert.deepEqual(graphiteRead.json().tags, ["deploy", "graphite"]);

  const tags = await app.inject({ method: "GET", url: "/api/annotations/tags?tag=deploy", headers });
  assert.equal(tags.statusCode, 200);
  assert.deepEqual(tags.json().result.tags.map((tag: { tag: string }) => tag.tag), ["deploy"]);

  const listed = await app.inject({ method: "GET", url: "/api/annotations?tags=updated", headers });
  assert.equal(listed.statusCode, 200);
  assert.deepEqual(listed.json().map((annotation: { id: number }) => annotation.id), [legacyId]);

  const legacyDelete = await app.inject({
    method: "POST",
    url: "/api/annotations/mass-delete",
    headers,
    payload: { annotationId: legacyId },
  });
  assert.equal(legacyDelete.statusCode, 200, legacyDelete.body);
  assert.equal(resources.findLegacyAnnotationUidById("default", legacyId), null);
  const nativeDelete = await app.inject({ method: "DELETE", url: `${betaCollection}/native-annotation`, headers });
  assert.equal(nativeDelete.statusCode, 200, nativeDelete.body);
  assert.equal(resources.findLegacyAnnotationUidById("default", nativeLegacyId), "native-annotation");
  const annotationDefinition = annotationResourceDefinitions[1];
  const tombstone = resources.get(annotationDefinition, "default", "native-annotation");
  assert.ok(tombstone?.metadata.deletionTimestamp);

  const goneRead = await app.inject({ method: "GET", url: `${betaCollection}/native-annotation`, headers });
  assert.equal(goneRead.statusCode, 410);
  assert.equal(goneRead.json().reason, "Gone");
  const goneStatusRead = await app.inject({ method: "GET", url: `${betaCollection}/native-annotation/status`, headers });
  assert.equal(goneStatusRead.statusCode, 410);
  const goneUpdate = await app.inject({
    method: "PUT",
    url: `${betaCollection}/native-annotation`,
    headers,
    payload: throughBeta.json(),
  });
  assert.equal(goneUpdate.statusCode, 410);
  const goneStatusUpdate = await app.inject({
    method: "PUT",
    url: `${betaCollection}/native-annotation/status`,
    headers,
    payload: {
      apiVersion: "annotation.grafana.app/v1beta1",
      kind: "Annotation",
      metadata: { name: "native-annotation", resourceVersion: tombstone!.metadata.resourceVersion },
      status: {},
    },
  });
  assert.equal(goneStatusUpdate.statusCode, 410);

  const repeatedDelete = await app.inject({ method: "DELETE", url: `${betaCollection}/native-annotation`, headers });
  assert.equal(repeatedDelete.statusCode, 200, repeatedDelete.body);
  assert.equal(resources.get(annotationDefinition, "default", "native-annotation")?.metadata.resourceVersion, tombstone!.metadata.resourceVersion);

  const hiddenFromLegacyRead = await app.inject({ method: "GET", url: `/api/annotations/${nativeLegacyId}`, headers });
  assert.equal(hiddenFromLegacyRead.statusCode, 404);
  const hiddenFromLegacyList = await app.inject({ method: "GET", url: "/api/annotations?tags=production", headers });
  assert.deepEqual(hiddenFromLegacyList.json(), []);
  const hiddenFromLegacyTags = await app.inject({ method: "GET", url: "/api/annotations/tags?tag=production", headers });
  assert.deepEqual(hiddenFromLegacyTags.json().result.tags, []);
  const deletedSearch = await app.inject({ method: "GET", url: `${betaRoot}/namespaces/default/search?tag=production`, headers });
  assert.equal(deletedSearch.statusCode, 200, deletedSearch.body);
  assert.deepEqual(deletedSearch.json().items, []);
  const includedDeletedSearch = await app.inject({
    method: "GET",
    url: `${betaRoot}/namespaces/default/search?tag=production&deleted=include`,
    headers,
  });
  assert.deepEqual(includedDeletedSearch.json().items.map((item: { metadata: { name: string } }) => item.metadata.name), ["native-annotation"]);
  const onlyDeletedSearch = await app.inject({
    method: "GET",
    url: `${betaRoot}/namespaces/default/search?deleted=only`,
    headers,
  });
  assert.ok(onlyDeletedSearch.json().items.some((item: { metadata: { name: string } }) => item.metadata.name === "native-annotation"));

  const nativeCollection = await app.inject({ method: "GET", url: betaCollection, headers });
  assert.equal(nativeCollection.statusCode, 200, nativeCollection.body);
  assert.ok(nativeCollection.json().items.every((item: { metadata: { name: string } }) => item.metadata.name !== "native-annotation"));
  const searchQuery = await app.inject({
    method: "POST",
    url: `${betaCollection}/search`,
    headers,
    payload: { where: { text: { value: "Native deployment", fields: ["text"] } }, fields: ["name"] },
  });
  assert.equal(searchQuery.statusCode, 200, searchQuery.body);
  assert.equal(searchQuery.json().metadata.totalHits, 0);
  const hiddenTags = await app.inject({ method: "GET", url: `${betaRoot}/namespaces/default/tags?prefix=production`, headers });
  assert.deepEqual(hiddenTags.json().tags, []);

  const collectionAnnotation = await app.inject({
    method: "POST",
    url: betaCollection,
    headers,
    payload: {
      apiVersion: "annotation.grafana.app/v1beta1",
      kind: "Annotation",
      metadata: { name: "collection-annotation" },
      spec: { time: 1_700_000_300_000, text: "Collection marker", tags: ["collection"] },
    },
  });
  assert.equal(collectionAnnotation.statusCode, 201, collectionAnnotation.body);
  const collectionDelete = await app.inject({ method: "DELETE", url: betaCollection, headers });
  assert.equal(collectionDelete.statusCode, 200, collectionDelete.body);
  assert.equal(collectionDelete.json().details.deleted, 2);
  const emptyCollection = await app.inject({ method: "GET", url: betaCollection, headers });
  assert.deepEqual(emptyCollection.json().items, []);
  const repeatedCollectionDelete = await app.inject({ method: "DELETE", url: betaCollection, headers });
  assert.equal(repeatedCollectionDelete.statusCode, 200, repeatedCollectionDelete.body);
  assert.equal(repeatedCollectionDelete.json().details.deleted, 0);

  const legacyHardDelete = await app.inject({ method: "DELETE", url: `/api/annotations/${nativeLegacyId}`, headers });
  assert.equal(legacyHardDelete.statusCode, 200, legacyHardDelete.body);
  assert.equal(resources.findLegacyAnnotationUidById("default", nativeLegacyId), null);
});

test("backfills legacy annotation IDs when the resource schema is upgraded", async (context) => {
  const { app, database, resources } = await createAnnotationsApp(context);
  const headers = { authorization: basic() };
  const created = await app.inject({
    method: "POST",
    url: "/api/annotations",
    headers,
    payload: { time: 1_700_000_000_000, text: "Backfill marker" },
  });
  assert.equal(created.statusCode, 200, created.body);
  const legacyId = created.json().id as number;
  const uid = resources.findLegacyAnnotationUidById("default", legacyId);
  assert.ok(uid);

  database.exec("DROP TABLE grafana_legacy_annotation_id; ALTER TABLE grafana_resource DROP COLUMN deletion_timestamp; DELETE FROM grafana_resource_schema_migration WHERE version IN (7, 8);");
  const migratedStore = new ResourceStore(database);
  const migratedLegacyId = migratedStore.getLegacyAnnotationId("default", uid!);
  assert.ok(migratedLegacyId > 0);
  assert.equal(migratedStore.findLegacyAnnotationUidById("default", migratedLegacyId), uid);
});

test("applies dashboard permissions to dashboard annotations", async (context) => {
  const { app, users } = await createAnnotationsApp(context);
  const adminHeaders = { authorization: basic() };
  const viewer = await users.createUser({
    login: "annotation-viewer",
    email: "annotation-viewer@example.test",
    password: "viewer-password",
    organizationId: 1,
    role: "Viewer",
  });
  const viewerHeaders = { authorization: basic(viewer.login, "viewer-password") };
  const dashboardUid = "annotations-dashboard";
  const dashboardCreated = await app.inject({
    method: "POST",
    url: "/apis/dashboard.grafana.app/v2/namespaces/default/dashboards",
    headers: adminHeaders,
    payload: dashboard(dashboardUid),
  });
  assert.equal(dashboardCreated.statusCode, 201, dashboardCreated.body);

  const annotation = await app.inject({
    method: "POST",
    url: "/api/annotations",
    headers: adminHeaders,
    payload: { dashboardUID: dashboardUid, panelId: 7, time: 1_700_000_000_000, text: "Panel deployment" },
  });
  assert.equal(annotation.statusCode, 200, annotation.body);

  const read = await app.inject({ method: "GET", url: "/api/annotations?dashboardUID=annotations-dashboard", headers: viewerHeaders });
  assert.equal(read.statusCode, 200);
  assert.equal(read.json().length, 1);

  const deniedCreate = await app.inject({
    method: "POST",
    url: "/api/annotations",
    headers: viewerHeaders,
    payload: { dashboardUID: dashboardUid, panelId: 8, time: 1_700_000_000_000, text: "Viewer marker" },
  });
  assert.equal(deniedCreate.statusCode, 403);

  const deniedNativeWrite = await app.inject({
    method: "POST",
    url: "/apis/annotation.grafana.app/v1beta1/namespaces/default/annotations",
    headers: viewerHeaders,
    payload: {
      apiVersion: "annotation.grafana.app/v1beta1",
      kind: "Annotation",
      metadata: { name: "viewer-marker" },
      spec: { dashboardUID: dashboardUid, time: 1_700_000_000_000, text: "Viewer marker" },
    },
  });
  assert.equal(deniedNativeWrite.statusCode, 403);
});

test("matches annotation tags as key and value pairs", async (context) => {
  const { app } = await createAnnotationsApp(context);
  const headers = { authorization: basic() };
  for (const [text, tags] of [
    ["to staging", ["env:staging", "deploy"]],
    ["to production", ["env:production", "deploy", "formula=a"]],
  ] as const) {
    const created = await app.inject({ method: "POST", url: "/api/annotations", headers, payload: { text, tags } });
    assert.equal(created.statusCode, 200, created.body);
  }
  const texts = async (query: string) => {
    const response = await app.inject({ method: "GET", url: `/api/annotations?${query}`, headers });
    assert.equal(response.statusCode, 200, response.body);
    return (response.json() as Array<{ text: string }>).map((annotation) => annotation.text).sort();
  };
  assert.deepEqual(await texts("tags=env:staging"), ["to staging"]);
  assert.deepEqual(await texts("tags=env"), ["to production", "to staging"]);
  assert.deepEqual(await texts("tags=env:missing"), []);
  assert.deepEqual(await texts("tags=formula"), []);

  const found = await app.inject({ method: "GET", url: "/api/annotations/tags?tag=PROD", headers });
  assert.deepEqual(found.json().result.tags, [{ tag: "env:production", count: 1 }]);
});
