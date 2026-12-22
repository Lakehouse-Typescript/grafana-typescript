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
    build: { version: "13.4.0-pre", commit: "collections-test" },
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

async function createCollectionsApp(context: { after(callback: () => void | Promise<void>): void }) {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const serviceAccounts = new ServiceAccountStore(database);
  const resources = new ResourceStore(database);
  const config = createConfig();
  await users.ensureInitialAdmin(config.security);
  const owner = await users.createUser({
    login: "owner",
    email: "owner@example.test",
    password: "owner-password",
    organizationId: 1,
    role: "Viewer",
  });
  const other = await users.createUser({
    login: "other",
    email: "other@example.test",
    password: "other-password",
    organizationId: 1,
    role: "Viewer",
  });
  const organizationAdmin = await users.createUser({
    login: "org-admin",
    email: "org-admin@example.test",
    password: "org-admin-password",
    organizationId: 1,
    role: "Admin",
  });
  const app = createGrafanaApp({
    config,
    database,
    userStore: users,
    serviceAccountStore: serviceAccounts,
    resourceStore: resources,
  });
  context.after(() => app.close());
  return { app, owner, other, organizationAdmin, serviceAccounts };
}

function stars(name: string, resource: Array<{ group: string; kind: string; names: string[] }>) {
  return {
    apiVersion: "collections.grafana.app/v1alpha1",
    kind: "Stars",
    metadata: { name },
    spec: { resource },
  };
}

test("serves owner-scoped Stars and conflict-safe add/remove routes", async (context) => {
  const { app, owner, other, organizationAdmin, serviceAccounts } = await createCollectionsApp(context);
  const root = "/apis/collections.grafana.app/v1alpha1";
  const collection = `${root}/namespaces/default/stars`;
  const ownerHeaders = { authorization: basic("owner", "owner-password") };
  const otherHeaders = { authorization: basic("other", "other-password") };
  const organizationAdminHeaders = { authorization: basic("org-admin", "org-admin-password") };
  const adminHeaders = { authorization: basic() };
  const ownerName = `user-${owner.uid}`;
  const otherName = `user-${other.uid}`;

  const discovery = await app.inject({ method: "GET", url: `${root}/` });
  assert.equal(discovery.statusCode, 200, discovery.body);
  assert.deepEqual(discovery.json().resources.map((item: { name: string }) => item.name), ["stars"]);

  const created = await app.inject({
    method: "POST",
    url: collection,
    headers: ownerHeaders,
    payload: stars(ownerName, [
      { group: "folder.grafana.app", kind: "Folder", names: ["folder-a"] },
      { group: "dashboard.grafana.app", kind: "Dashboard", names: ["dash-b", "dash-a", "dash-b"] },
      { group: "dashboard.grafana.app", kind: "Empty", names: [] },
    ]),
  });
  assert.equal(created.statusCode, 201, created.body);
  assert.deepEqual(created.json().spec.resource, [
    { group: "dashboard.grafana.app", kind: "Dashboard", names: ["dash-b", "dash-a"] },
    { group: "folder.grafana.app", kind: "Folder", names: ["folder-a"] },
  ]);

  const otherCreated = await app.inject({
    method: "POST",
    url: collection,
    headers: otherHeaders,
    payload: stars(otherName, [{ group: "dashboard.grafana.app", kind: "Dashboard", names: ["private-dash"] }]),
  });
  assert.equal(otherCreated.statusCode, 201, otherCreated.body);

  const ownerRead = await app.inject({ method: "GET", url: `${collection}/${ownerName}`, headers: ownerHeaders });
  assert.equal(ownerRead.statusCode, 200, ownerRead.body);
  const otherRead = await app.inject({ method: "GET", url: `${collection}/${otherName}`, headers: ownerHeaders });
  assert.equal(otherRead.statusCode, 403);
  const missingOtherRead = await app.inject({ method: "GET", url: `${collection}/user-${other.uid}-missing`, headers: ownerHeaders });
  assert.equal(missingOtherRead.statusCode, 403);
  const adminRead = await app.inject({ method: "GET", url: `${collection}/${ownerName}`, headers: organizationAdminHeaders });
  assert.equal(adminRead.statusCode, 200, adminRead.body);

  const ownerList = await app.inject({ method: "GET", url: `${collection}?limit=1`, headers: ownerHeaders });
  assert.equal(ownerList.statusCode, 200, ownerList.body);
  assert.deepEqual(ownerList.json().items.map((item: { metadata: { name: string } }) => item.metadata.name), [ownerName]);
  const ownerSelectedList = await app.inject({
    method: "GET",
    url: `${collection}?fieldSelector=metadata.name%3D${encodeURIComponent(ownerName)}`,
    headers: ownerHeaders,
  });
  assert.equal(ownerSelectedList.statusCode, 200, ownerSelectedList.body);
  assert.equal(ownerSelectedList.json().items.length, 1);
  const ownerLabelSelector = await app.inject({ method: "GET", url: `${collection}?labelSelector=team%3Dops`, headers: ownerHeaders });
  assert.equal(ownerLabelSelector.statusCode, 400);
  const ownerContinue = await app.inject({ method: "GET", url: `${collection}?continue=opaque`, headers: ownerHeaders });
  assert.equal(ownerContinue.statusCode, 400);
  const adminList = await app.inject({ method: "GET", url: collection, headers: organizationAdminHeaders });
  assert.equal(adminList.statusCode, 200, adminList.body);
  assert.equal(adminList.json().items.length, 2);
  const noSearchRoute = await app.inject({ method: "POST", url: `${collection}/search`, headers: ownerHeaders, payload: {} });
  assert.equal(noSearchRoute.statusCode, 404);

  const mismatchedCreate = await app.inject({
    method: "POST",
    url: collection,
    headers: ownerHeaders,
    payload: stars(otherName, []),
  });
  assert.equal(mismatchedCreate.statusCode, 422, mismatchedCreate.body);

  const updatePath = `${collection}/${ownerName}/update/dashboard.grafana.app/Dashboard/new-dashboard`;
  const added = await app.inject({ method: "PUT", url: updatePath, headers: ownerHeaders });
  assert.equal(added.statusCode, 200, added.body);
  assert.equal(added.json().status, "Success");
  const addedAgain = await app.inject({ method: "PUT", url: updatePath, headers: ownerHeaders });
  assert.equal(addedAgain.statusCode, 200, addedAgain.body);
  const afterAdd = await app.inject({ method: "GET", url: `${collection}/${ownerName}`, headers: ownerHeaders });
  assert.deepEqual(afterAdd.json().spec.resource[0].names, ["dash-b", "dash-a", "new-dashboard"]);

  const removeOtherOwner = await app.inject({ method: "DELETE", url: `${collection}/${ownerName}/update/dashboard.grafana.app/Dashboard/new-dashboard`, headers: otherHeaders });
  assert.equal(removeOtherOwner.statusCode, 403);
  const invalidOwnerRoute = await app.inject({ method: "PUT", url: `${collection}/team-${owner.uid}/update/dashboard.grafana.app/Dashboard/abc`, headers: ownerHeaders });
  assert.equal(invalidOwnerRoute.statusCode, 400);

  const removed = await app.inject({ method: "DELETE", url: updatePath, headers: ownerHeaders });
  assert.equal(removed.statusCode, 200, removed.body);
  const removedFromEmpty = await app.inject({
    method: "DELETE",
    url: `${collection}/${ownerName}/update/dashboard.grafana.app/Dashboard/new-dashboard`,
    headers: ownerHeaders,
  });
  assert.equal(removedFromEmpty.statusCode, 200, removedFromEmpty.body);

  const patchedMissingName = `user-${owner.uid}-new`;
  const invalidPatchName = await app.inject({
    method: "PATCH",
    url: `${collection}/${patchedMissingName}`,
    headers: ownerHeaders,
    payload: { spec: { resource: [] } },
  });
  assert.equal(invalidPatchName.statusCode, 403);
  const patchCreateName = `user-${owner.uid}`;
  const patchCreated = await app.inject({
    method: "PATCH",
    url: `${collection}/${patchCreateName}`,
    headers: ownerHeaders,
    payload: {
      apiVersion: "collections.grafana.app/v1alpha1",
      kind: "Stars",
      spec: { resource: [{ group: "dashboard.grafana.app", kind: "Dashboard", names: ["patched-dashboard"] }] },
    },
  });
  assert.equal(patchCreated.statusCode, 200, patchCreated.body);
  assert.equal(patchCreated.json().metadata.name, ownerName);

  const worker = serviceAccounts.create(1, "stars-worker", "None");
  const token = serviceAccounts.createToken(worker.id, 1, "stars-token");
  const workerHeaders = { authorization: `Bearer ${token.key}` };
  const workerName = `user-${worker.uid}`;
  const workerStar = await app.inject({ method: "PUT", url: `${collection}/${workerName}/update/dashboard.grafana.app/Dashboard/worker-dashboard`, headers: workerHeaders });
  assert.equal(workerStar.statusCode, 200, workerStar.body);

  const adminStar = await app.inject({
    method: "PUT",
    url: `${collection}/${otherName}/update/dashboard.grafana.app/Dashboard/admin-dashboard`,
    headers: organizationAdminHeaders,
  });
  assert.equal(adminStar.statusCode, 200, adminStar.body);
  const deletedAll = await app.inject({ method: "DELETE", url: collection, headers: organizationAdminHeaders });
  assert.equal(deletedAll.statusCode, 200, deletedAll.body);
  assert.equal(deletedAll.json().status, "Success");
  const afterDelete = await app.inject({ method: "GET", url: `${collection}/${ownerName}`, headers: adminHeaders });
  assert.equal(afterDelete.statusCode, 404);
});

test("serves legacy dashboard-star routes over the shared Stars resource", async (context) => {
  const { app, owner } = await createCollectionsApp(context);
  const ownerHeaders = { authorization: basic("owner", "owner-password") };
  const collection = "/apis/collections.grafana.app/v1alpha1/namespaces/default/stars";
  const ownerName = `user-${owner.uid}`;

  const anonymous = await app.inject({ method: "GET", url: "/api/user/stars" });
  assert.equal(anonymous.statusCode, 401);
  const initiallyEmpty = await app.inject({ method: "GET", url: "/api/user/stars", headers: ownerHeaders });
  assert.equal(initiallyEmpty.statusCode, 200);
  assert.deepEqual(initiallyEmpty.json(), []);

  const starred = await app.inject({
    method: "POST",
    url: "/api/user/stars/dashboard/uid/legacy-dashboard",
    headers: ownerHeaders,
  });
  assert.equal(starred.statusCode, 200, starred.body);
  assert.deepEqual(starred.json(), { message: "Dashboard starred!" });
  const legacyRead = await app.inject({ method: "GET", url: "/api/user/stars", headers: ownerHeaders });
  assert.deepEqual(legacyRead.json(), ["legacy-dashboard"]);
  const nativeRead = await app.inject({ method: "GET", url: `${collection}/${ownerName}`, headers: ownerHeaders });
  assert.deepEqual(nativeRead.json().spec.resource, [{
    group: "dashboard.grafana.app",
    kind: "Dashboard",
    names: ["legacy-dashboard"],
  }]);

  const unstarred = await app.inject({
    method: "DELETE",
    url: "/api/user/stars/dashboard/uid/legacy-dashboard",
    headers: ownerHeaders,
  });
  assert.equal(unstarred.statusCode, 200, unstarred.body);
  assert.deepEqual(unstarred.json(), { message: "Dashboard unstarred" });
  const emptyAfterUnstar = await app.inject({ method: "GET", url: "/api/user/stars", headers: ownerHeaders });
  assert.deepEqual(emptyAfterUnstar.json(), []);
  const removedNativeResource = await app.inject({ method: "GET", url: `${collection}/${ownerName}`, headers: ownerHeaders });
  assert.equal(removedNativeResource.statusCode, 404);
});
