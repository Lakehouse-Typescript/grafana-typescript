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
    build: { version: "13.4.0-pre", commit: "user-storage-test" },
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

async function createUserStorageApp(context: { after(callback: () => void | Promise<void>): void }) {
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

function userStorage(name: string, data: Record<string, unknown>) {
  return {
    apiVersion: "userstorage.grafana.app/v0alpha1",
    kind: "UserStorage",
    metadata: { name },
    spec: { data },
  };
}

test("stores per-user plugin data with owner-scoped access", async (context) => {
  const { app, owner, other, organizationAdmin, serviceAccounts } = await createUserStorageApp(context);
  const root = "/apis/userstorage.grafana.app/v0alpha1";
  const collection = `${root}/namespaces/default/user-storage`;
  const ownerHeaders = { authorization: basic("owner", "owner-password") };
  const otherHeaders = { authorization: basic("other", "other-password") };
  const organizationAdminHeaders = { authorization: basic("org-admin", "org-admin-password") };
  const adminHeaders = { authorization: basic() };
  const ownerName = `acme-dashboard:${owner.uid}`;
  const otherName = `acme-dashboard:${other.uid}`;

  const discovery = await app.inject({ method: "GET", url: `${root}/` });
  assert.equal(discovery.statusCode, 200, discovery.body);
  assert.deepEqual(discovery.json().resources.map((item: { name: string }) => item.name), ["user-storage"]);

  const created = await app.inject({
    method: "POST",
    url: collection,
    headers: ownerHeaders,
    payload: userStorage(ownerName, { theme: "dark", density: "compact" }),
  });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.json().metadata.name, ownerName);
  assert.deepEqual(created.json().spec.data, { theme: "dark", density: "compact" });

  const read = await app.inject({ method: "GET", url: `${collection}/${ownerName}`, headers: ownerHeaders });
  assert.equal(read.statusCode, 200, read.body);
  assert.deepEqual(read.json().spec.data, { theme: "dark", density: "compact" });

  const mismatchedCreate = await app.inject({
    method: "POST",
    url: collection,
    headers: ownerHeaders,
    payload: userStorage(otherName, { private: "value" }),
  });
  assert.equal(mismatchedCreate.statusCode, 422, mismatchedCreate.body);

  const otherRead = await app.inject({ method: "GET", url: `${collection}/${otherName}`, headers: ownerHeaders });
  assert.equal(otherRead.statusCode, 403);
  const missingOtherRead = await app.inject({ method: "GET", url: `${collection}/unknown:${other.uid}`, headers: ownerHeaders });
  assert.equal(missingOtherRead.statusCode, 403);
  const otherUpdate = await app.inject({
    method: "PUT",
    url: `${collection}/${ownerName}`,
    headers: otherHeaders,
    payload: { ...created.json(), spec: { data: { stolen: "value" } } },
  });
  assert.equal(otherUpdate.statusCode, 403);
  const orgAdminRead = await app.inject({ method: "GET", url: `${collection}/${ownerName}`, headers: organizationAdminHeaders });
  assert.equal(orgAdminRead.statusCode, 403);

  const deniedList = await app.inject({ method: "GET", url: collection, headers: ownerHeaders });
  assert.equal(deniedList.statusCode, 403);
  const adminList = await app.inject({ method: "GET", url: collection, headers: adminHeaders });
  assert.equal(adminList.statusCode, 200, adminList.body);
  assert.deepEqual(adminList.json().items.map((item: { metadata: { name: string } }) => item.metadata.name), [ownerName]);

  const updated = await app.inject({
    method: "PUT",
    url: `${collection}/${ownerName}`,
    headers: ownerHeaders,
    payload: {
      ...read.json(),
      spec: { data: { theme: "light", density: "comfortable" } },
    },
  });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.deepEqual(updated.json().spec.data, { theme: "light", density: "comfortable" });

  const patched = await app.inject({
    method: "PATCH",
    url: `${collection}/${ownerName}`,
    headers: ownerHeaders,
    payload: { spec: { data: { theme: "dark" } } },
  });
  assert.equal(patched.statusCode, 200, patched.body);
  assert.deepEqual(patched.json().spec.data, { theme: "dark", density: "comfortable" });

  const missingName = `missing-plugin:${owner.uid}`;
  const missingUpdate = await app.inject({
    method: "PUT",
    url: `${collection}/${missingName}`,
    headers: ownerHeaders,
    payload: userStorage(missingName, { key: "value" }),
  });
  assert.equal(missingUpdate.statusCode, 404, missingUpdate.body);

  const invalidData = await app.inject({
    method: "POST",
    url: collection,
    headers: ownerHeaders,
    payload: userStorage(`invalid-data:${owner.uid}`, { key: 1 }),
  });
  assert.equal(invalidData.statusCode, 422, invalidData.body);
  const unsupportedStatus = await app.inject({
    method: "POST",
    url: collection,
    headers: ownerHeaders,
    payload: { ...userStorage(`unsupported-status:${owner.uid}`, {}), status: {} },
  });
  assert.equal(unsupportedStatus.statusCode, 422, unsupportedStatus.body);

  const worker = serviceAccounts.create(1, "user-storage-worker", "None");
  const workerToken = serviceAccounts.createToken(worker.id, 1, "user-storage-token");
  const workerHeaders = { authorization: `Bearer ${workerToken.key}` };
  const workerName = `acme-dashboard:${worker.uid}`;
  const workerCreated = await app.inject({
    method: "POST",
    url: collection,
    headers: workerHeaders,
    payload: userStorage(workerName, { session: "owned" }),
  });
  assert.equal(workerCreated.statusCode, 201, workerCreated.body);
  const workerRead = await app.inject({ method: "GET", url: `${collection}/${workerName}`, headers: workerHeaders });
  assert.equal(workerRead.statusCode, 200, workerRead.body);

  const deleted = await app.inject({ method: "DELETE", url: `${collection}/${ownerName}`, headers: ownerHeaders });
  assert.equal(deleted.statusCode, 200, deleted.body);
  const afterDelete = await app.inject({ method: "GET", url: `${collection}/${ownerName}`, headers: ownerHeaders });
  assert.equal(afterDelete.statusCode, 404);
  const adminDeleted = await app.inject({ method: "DELETE", url: collection, headers: adminHeaders });
  assert.equal(adminDeleted.statusCode, 200, adminDeleted.body);
  assert.equal(adminDeleted.json().status, "Success");
});
