import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { DataSourceHealthRegistry } from "../src/datasources/health.js";
import { DataSourceResourceRegistry } from "../src/datasources/plugin-resources.js";
import { createDefaultDataSourceProxyRegistry, DataSourceProxyRegistry } from "../src/datasources/proxy.js";
import { DataSourceQueryRegistry } from "../src/datasources/query.js";
import { DataSourceStore } from "../src/datasources/store.js";
import { TeamStore } from "../src/identity/team-store.js";
import { ServiceAccountStore } from "../src/identity/service-account-store.js";
import { UserStore } from "../src/identity/user-store.js";

function createConfig(encryptionKey?: string): GrafanaConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "datasource-test" },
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

function basic(login = "admin", password = "admin"): string {
  return `Basic ${Buffer.from(`${login}:${password}`).toString("base64")}`;
}

async function createApp(
  context: { after(callback: () => void | Promise<void>): void },
  encryptionKey?: string,
  dataSourceQueryRegistry?: DataSourceQueryRegistry,
  dataSourceHealthRegistry?: DataSourceHealthRegistry,
  dataSourceResourceRegistry?: DataSourceResourceRegistry,
  dataSourceProxyRegistry?: DataSourceProxyRegistry,
  withTeamStore = false,
  withServiceAccountStore = false,
) {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const dataSources = new DataSourceStore(database, encryptionKey);
  const teams = withTeamStore ? new TeamStore(database) : undefined;
  const serviceAccounts = withServiceAccountStore ? new ServiceAccountStore(database) : undefined;
  const config = createConfig(encryptionKey);
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({
    config,
    database,
    userStore: users,
    dataSourceStore: dataSources,
    ...(dataSourceQueryRegistry ? { dataSourceQueryRegistry } : {}),
    ...(dataSourceHealthRegistry ? { dataSourceHealthRegistry } : {}),
    ...(dataSourceResourceRegistry ? { dataSourceResourceRegistry } : {}),
    ...(dataSourceProxyRegistry ? { dataSourceProxyRegistry } : {}),
    ...(teams ? { teamStore: teams } : {}),
    ...(serviceAccounts ? { serviceAccountStore: serviceAccounts } : {}),
  });
  context.after(() => app.close());
  return { app, database, users, dataSources, teams, serviceAccounts };
}

test("manages data sources through the Grafana HTTP API and encrypts secure fields", async (context) => {
  const { app, database, dataSources } = await createApp(context, "local-test-secret-key-with-at-least-32-characters");
  const headers = { authorization: basic() };
  const created = await app.inject({
    method: "POST",
    url: "/api/datasources",
    headers,
    payload: {
      name: "Prometheus",
      type: "prometheus",
      url: "http://prometheus:9090",
      access: "proxy",
      isDefault: true,
      basicAuth: true,
      basicAuthUser: "scraper",
      jsonData: { timeInterval: "15s" },
      secureJsonData: { basicAuthPassword: "top-secret", token: "another-secret" },
    },
  });
  assert.equal(created.statusCode, 200, created.body);
  assert.equal(created.json().message, "Datasource added");
  const dataSource = created.json().datasource;
  assert.equal(dataSource.name, "Prometheus");
  assert.equal(dataSource.orgId, 1);
  assert.equal(dataSource.isDefault, true);
  assert.deepEqual(dataSource.secureJsonFields, { basicAuthPassword: true, token: true });
  assert.equal("secureJsonData" in dataSource, false);
  assert.equal(dataSource.basicAuthPassword, "");

  const stored = database.get<{ secure_json_data: string }>(
    "SELECT secure_json_data FROM grafana_data_source WHERE uid = ?",
    dataSource.uid,
  );
  assert.ok(stored);
  assert.equal(stored.secure_json_data.includes("top-secret"), false);
  assert.equal(stored.secure_json_data.includes("another-secret"), false);
  assert.deepEqual(dataSources.decryptedSecureJsonData(dataSource.uid, 1), {
    basicAuthPassword: "top-secret",
    token: "another-secret",
  });

  const list = await app.inject({ method: "GET", url: "/api/datasources", headers });
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().length, 1);
  assert.equal(list.json()[0].uid, dataSource.uid);
  const byUid = await app.inject({ method: "GET", url: `/api/datasources/uid/${dataSource.uid}`, headers });
  assert.equal(byUid.statusCode, 200);
  assert.deepEqual(byUid.json().jsonData, { timeInterval: "15s" });
  const byName = await app.inject({ method: "GET", url: "/api/datasources/name/Prometheus", headers });
  assert.equal(byName.statusCode, 200);
  const byId = await app.inject({ method: "GET", url: "/api/datasources/id/Prometheus", headers });
  assert.deepEqual(byId.json(), { id: dataSource.id });

  const second = await app.inject({
    method: "POST",
    url: "/api/datasources",
    headers,
    payload: { name: "Loki", type: "loki", isDefault: true },
  });
  assert.equal(second.statusCode, 200, second.body);
  assert.equal(second.json().datasource.isDefault, true);
  assert.equal((await app.inject({ method: "GET", url: `/api/datasources/uid/${dataSource.uid}`, headers })).json().isDefault, false);

  const duplicate = await app.inject({
    method: "POST",
    url: "/api/datasources",
    headers,
    payload: { name: "prometheus", type: "prometheus" },
  });
  assert.equal(duplicate.statusCode, 409);

  const updated = await app.inject({
    method: "PUT",
    url: `/api/datasources/uid/${dataSource.uid}`,
    headers,
    payload: {
      uid: dataSource.uid,
      name: "Prometheus Metrics",
      type: "prometheus",
      url: "http://prometheus:9090",
      access: "proxy",
      isDefault: true,
      basicAuth: true,
      basicAuthUser: "scraper",
      jsonData: { timeInterval: "30s" },
      secureJsonData: { token: "updated-secret" },
      version: 1,
    },
  });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.equal(updated.json().datasource.version, 2);
  assert.deepEqual(dataSources.decryptedSecureJsonData(dataSource.uid, 1), {
    basicAuthPassword: "top-secret",
    token: "updated-secret",
  });
  assert.equal("secureJsonData" in updated.json().datasource, false);
  const staleUpdate = await app.inject({
    method: "PUT",
    url: `/api/datasources/uid/${dataSource.uid}`,
    headers,
    payload: { name: "Stale", type: "prometheus", version: 1 },
  });
  assert.equal(staleUpdate.statusCode, 409);

  const deleted = await app.inject({ method: "DELETE", url: "/api/datasources/name/Loki", headers });
  assert.equal(deleted.statusCode, 200);
  assert.equal(deleted.json().message, "Data source deleted");
  const deletedByUid = await app.inject({ method: "DELETE", url: `/api/datasources/uid/${dataSource.uid}`, headers });
  assert.deepEqual(deletedByUid.json(), { message: "Data source deleted", id: dataSource.id });
  assert.equal((await app.inject({ method: "GET", url: "/api/datasources", headers })).json().length, 0);
});

test("protects data-source management by organization role and encryption configuration", async (context) => {
  const { app, database, users, dataSources } = await createApp(context);
  const viewer = await users.createUser({
    login: "datasource-viewer",
    email: "datasource-viewer@example.test",
    password: "viewer-password",
    organizationId: 1,
    role: "Viewer",
  });
  const viewHeaders = { authorization: basic(viewer.login, "viewer-password") };
  assert.equal((await app.inject({ method: "GET", url: "/api/datasources", headers: viewHeaders })).statusCode, 200);
  const denied = await app.inject({
    method: "POST",
    url: "/api/datasources",
    headers: viewHeaders,
    payload: { name: "Viewer Source", type: "prometheus" },
  });
  assert.equal(denied.statusCode, 403);
  const organizationCreatedAt = new Date().toISOString();
  database.run(
    "INSERT INTO grafana_org (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
    2,
    "Second Organization",
    organizationCreatedAt,
    organizationCreatedAt,
  );
  const crossOrganizationRead = await app.inject({
    method: "GET",
    url: "/api/datasources",
    headers: { ...viewHeaders, "x-grafana-org-id": "2" },
  });
  assert.equal(crossOrganizationRead.statusCode, 403);

  const secondOrganizationDataSource = await app.inject({
    method: "POST",
    url: "/api/datasources",
    headers: { authorization: basic(), "x-grafana-org-id": "2" },
    payload: { name: "Second Prometheus", type: "prometheus" },
  });
  assert.equal(secondOrganizationDataSource.statusCode, 200);
  assert.equal(secondOrganizationDataSource.json().datasource.orgId, 2);

  const organizationAdmin = await users.createUser({
    login: "datasource-org-admin",
    email: "datasource-org-admin@example.test",
    password: "organization-admin-password",
    organizationId: 2,
    role: "Admin",
  });
  const organizationAdminHeaders = { authorization: basic(organizationAdmin.login, "organization-admin-password") };
  const revokeBuiltInAdmin = await app.inject({
    method: "POST",
    url: `/api/access-control/datasources/${secondOrganizationDataSource.json().datasource.uid}/builtInRoles/Admin`,
    headers: { authorization: basic(), "x-grafana-org-id": "2" },
    payload: { permission: "" },
  });
  assert.equal(revokeBuiltInAdmin.statusCode, 200, revokeBuiltInAdmin.body);
  assert.equal((await app.inject({
    method: "GET",
    url: `/api/datasources/uid/${secondOrganizationDataSource.json().datasource.uid}`,
    headers: organizationAdminHeaders,
  })).statusCode, 200);

  const secretWithoutKey = await app.inject({
    method: "POST",
    url: "/api/datasources",
    headers: { authorization: basic() },
    payload: { name: "Secret Source", type: "prometheus", secureJsonData: { token: "secret" } },
  });
  assert.equal(secretWithoutKey.statusCode, 503);
  assert.equal(dataSources.list(1).length, 0);

  const invalidBody = await app.inject({
    method: "POST",
    url: "/api/datasources",
    headers: { authorization: basic() },
    payload: { name: "Invalid", type: "prometheus", jsonData: [] },
  });
  assert.equal(invalidBody.statusCode, 400);
});

test("stores data-source grants and enforces read, query, and edit access", async (context) => {
  const { app, dataSources, users } = await createApp(context);
  const source = dataSources.create(1, { name: "Scoped TestData", type: "testdata" });
  const viewer = await users.createUser({
    login: "scoped-datasource-viewer",
    email: "scoped-datasource-viewer@example.test",
    password: "viewer-password",
    organizationId: 1,
    role: "Viewer",
  });
  const adminHeaders = { authorization: basic() };
  const viewerHeaders = { authorization: basic(viewer.login, "viewer-password") };
  const roleRevoked = await app.inject({
    method: "POST",
    url: `/api/access-control/datasources/${source.uid}/builtInRoles/Viewer`,
    headers: adminHeaders,
    payload: { permission: "" },
  });
  assert.equal(roleRevoked.statusCode, 200, roleRevoked.body);

  assert.deepEqual((await app.inject({ method: "GET", url: "/api/datasources", headers: viewerHeaders })).json(), []);
  assert.equal((await app.inject({ method: "GET", url: `/api/datasources/uid/${source.uid}`, headers: viewerHeaders })).statusCode, 403);
  const deniedQuery = await app.inject({
    method: "POST",
    url: "/api/ds/query",
    headers: viewerHeaders,
    payload: {
      from: "0",
      to: "1000",
      queries: [{ refId: "A", datasource: { uid: source.uid }, scenarioId: "csv_metric_values" }],
    },
  });
  assert.equal(deniedQuery.statusCode, 403, deniedQuery.body);
  const deniedNativeQuery = await app.inject({
    method: "POST",
    url: "/apis/datasource.grafana.app/v0alpha1/namespaces/default/query",
    headers: viewerHeaders,
    payload: {
      from: "0",
      to: "1000",
      queries: [{ refId: "A", datasource: { uid: source.uid }, scenarioId: "csv_metric_values" }],
    },
  });
  assert.equal(deniedNativeQuery.statusCode, 403, deniedNativeQuery.body);
  assert.equal((await app.inject({
    method: "GET",
    url: `/api/datasources/proxy/uid/${source.uid}/api/v1/labels`,
    headers: viewerHeaders,
  })).statusCode, 403);
  assert.equal((await app.inject({
    method: "GET",
    url: `/api/datasources/uid/${source.uid}/resources/metadata`,
    headers: viewerHeaders,
  })).statusCode, 403);

  const userGrant = await app.inject({
    method: "POST",
    url: `/api/access-control/datasources/${source.uid}/users/${viewer.id}`,
    headers: adminHeaders,
    payload: { permission: "Query" },
  });
  assert.equal(userGrant.statusCode, 200, userGrant.body);
  assert.equal((await app.inject({ method: "GET", url: `/api/datasources/uid/${source.uid}`, headers: viewerHeaders })).statusCode, 200);
  assert.equal((await app.inject({
    method: "POST",
    url: "/api/ds/query",
    headers: viewerHeaders,
    payload: {
      from: "0",
      to: "1000",
      queries: [{ refId: "A", datasource: { uid: source.uid }, scenarioId: "csv_metric_values" }],
    },
  })).statusCode, 200);
  assert.equal((await app.inject({
    method: "POST",
    url: "/apis/datasource.grafana.app/v0alpha1/namespaces/default/query",
    headers: viewerHeaders,
    payload: {
      from: "0",
      to: "1000",
      queries: [{ refId: "A", datasource: { uid: source.uid }, scenarioId: "csv_metric_values" }],
    },
  })).statusCode, 200);

  const permissionRows = await app.inject({
    method: "GET",
    url: `/api/access-control/datasources/${source.uid}`,
    headers: adminHeaders,
  });
  assert.equal(permissionRows.statusCode, 200, permissionRows.body);
  const userPermissionRow = (permissionRows.json() as Record<string, unknown>[])
    .find((row) => row.userId === viewer.id && row.permission === "Query");
  assert.deepEqual(userPermissionRow, {
    id: dataSources.listAccessGrants(source.uid, 1).find((grant) => grant.subjectKind === "user" && grant.subjectId === viewer.id)?.id,
    roleName: `managed:users:${viewer.id}:permissions`,
    isManaged: true,
    isInherited: false,
    isServiceAccount: false,
    actions: ["datasources:read", "datasources:query"],
    permission: "Query",
    userId: viewer.id,
    userUid: viewer.uid,
    userLogin: viewer.login,
    userAvatarUrl: `/avatar/${createHash("md5").update(viewer.email.toLowerCase()).digest("hex")}`,
  });
  assert.equal((permissionRows.json() as Record<string, unknown>[]).some((row) => row.builtInRole === "Viewer"), false);

  const builtInRoleGrant = await app.inject({
    method: "POST",
    url: `/api/access-control/datasources/${source.uid}/builtInRoles/Viewer`,
    headers: adminHeaders,
    payload: { permission: "Edit" },
  });
  assert.equal(builtInRoleGrant.statusCode, 200, builtInRoleGrant.body);
  const updatedPermissionRows = await app.inject({
    method: "GET",
    url: `/api/access-control/datasources/${source.uid}`,
    headers: adminHeaders,
  });
  const viewerRoleRow = (updatedPermissionRows.json() as Record<string, unknown>[])
    .find((row) => row.builtInRole === "Viewer");
  assert.deepEqual(viewerRoleRow, {
    id: dataSources.listAccessGrants(source.uid, 1).find((grant) => grant.subjectKind === "role" && grant.subjectId === "Viewer")?.id,
    roleName: "managed:builtins:viewer:permissions",
    isManaged: true,
    isInherited: false,
    isServiceAccount: false,
    actions: ["datasources:read", "datasources:query", "datasources:write", "datasources:delete"],
    permission: "Edit",
    builtInRole: "Viewer",
  });

  const editGrant = await app.inject({
    method: "POST",
    url: `/api/access-control/datasources/${source.uid}/users/${viewer.id}`,
    headers: adminHeaders,
    payload: { permission: "Edit" },
  });
  assert.equal(editGrant.statusCode, 200, editGrant.body);
  const updated = await app.inject({
    method: "PUT",
    url: `/api/datasources/uid/${source.uid}`,
    headers: viewerHeaders,
    payload: { name: "Scoped TestData Updated", type: "testdata" },
  });
  assert.equal(updated.statusCode, 200, updated.body);
});

test("applies team data-source grants to team members", async (context) => {
  const { app, dataSources, users, teams } = await createApp(context, undefined, undefined, undefined, undefined, undefined, true);
  const source = dataSources.create(1, { name: "Team TestData", type: "testdata" });
  const member = await users.createUser({
    login: "datasource-team-member",
    email: "datasource-team-member@example.test",
    password: "member-password",
    organizationId: 1,
    role: "Viewer",
  });
  const other = await users.createUser({
    login: "datasource-team-outsider",
    email: "datasource-team-outsider@example.test",
    password: "outsider-password",
    organizationId: 1,
    role: "Viewer",
  });
  const team = teams!.createTeam(1, { title: "Datasource Readers" });
  teams!.addMember(1, team.uid, member.id);
  const adminHeaders = { authorization: basic() };
  const memberHeaders = { authorization: basic(member.login, "member-password") };
  const outsiderHeaders = { authorization: basic(other.login, "outsider-password") };

  await app.inject({
    method: "POST",
    url: `/api/access-control/datasources/${source.uid}/builtInRoles/Viewer`,
    headers: adminHeaders,
    payload: { permission: "" },
  });
  const teamGrant = await app.inject({
    method: "POST",
    url: `/api/access-control/datasources/${source.uid}/teams/${team.id}`,
    headers: adminHeaders,
    payload: { permission: "Query" },
  });
  assert.equal(teamGrant.statusCode, 200, teamGrant.body);
  const teamPermissionRows = await app.inject({
    method: "GET",
    url: `/api/access-control/datasources/${source.uid}`,
    headers: adminHeaders,
  });
  const teamPermissionRow = (teamPermissionRows.json() as Record<string, unknown>[])
    .find((row) => row.teamId === team.id);
  assert.equal(teamPermissionRow?.roleName, `managed:teams:${team.id}:permissions`);
  assert.equal(teamPermissionRow?.isManaged, true);
  assert.equal(teamPermissionRow?.permission, "Query");
  assert.equal("userId" in (teamPermissionRow ?? {}), false);

  assert.equal((await app.inject({ method: "GET", url: `/api/datasources/uid/${source.uid}`, headers: memberHeaders })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: `/api/datasources/uid/${source.uid}`, headers: outsiderHeaders })).statusCode, 403);
  assert.equal((await app.inject({ method: "GET", url: `/api/datasources/uid/${source.uid}/health`, headers: memberHeaders })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: `/api/datasources/uid/${source.uid}/health`, headers: outsiderHeaders })).statusCode, 403);
});

test("grants data-source access to service accounts with distinct IDs", async (context) => {
  const { app, dataSources, serviceAccounts } = await createApp(
    context,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    false,
    true,
  );
  const source = dataSources.create(1, { name: "Service Account TestData", type: "testdata" });
  const serviceAccount = serviceAccounts!.create(1, "Datasource Service Account", "None");
  const token = serviceAccounts!.createToken(serviceAccount.id, 1, "datasource-access").key;
  const serviceAccountHeaders = { authorization: `Bearer ${token}` };
  assert.equal((await app.inject({
    method: "GET",
    url: `/api/datasources/uid/${source.uid}`,
    headers: serviceAccountHeaders,
  })).statusCode, 403);

  const grant = await app.inject({
    method: "POST",
    url: `/api/access-control/datasources/${source.uid}/serviceAccounts/${serviceAccount.id}`,
    headers: { authorization: basic() },
    payload: { permission: "Query" },
  });
  assert.equal(grant.statusCode, 200, grant.body);
  assert.equal((await app.inject({
    method: "GET",
    url: `/api/datasources/uid/${source.uid}`,
    headers: serviceAccountHeaders,
  })).statusCode, 200);
  const query = await app.inject({
    method: "POST",
    url: "/api/ds/query",
    headers: serviceAccountHeaders,
    payload: {
      from: "0",
      to: "1000",
      queries: [{ refId: "A", datasource: { uid: source.uid }, scenarioId: "csv_metric_values" }],
    },
  });
  assert.equal(query.statusCode, 200, query.body);

  const permissionRows = await app.inject({
    method: "GET",
    url: `/api/access-control/datasources/${source.uid}`,
    headers: { authorization: basic() },
  });
  const serviceAccountRow = (permissionRows.json() as Record<string, unknown>[])
    .find((row) => row.userId === serviceAccount.id && row.isServiceAccount === true);
  assert.equal(serviceAccountRow?.roleName, `managed:users:${serviceAccount.id}:permissions`);
  assert.equal(serviceAccountRow?.userUid, serviceAccount.uid);
  assert.equal(serviceAccountRow?.userLogin, serviceAccount.login);
  assert.deepEqual(serviceAccountRow?.actions, ["datasources:read", "datasources:query"]);

  const revoke = await app.inject({
    method: "POST",
    url: `/api/access-control/datasources/${source.uid}/serviceAccounts/${serviceAccount.id}`,
    headers: { authorization: basic() },
    payload: { permission: "" },
  });
  assert.equal(revoke.statusCode, 200, revoke.body);
  assert.equal((await app.inject({
    method: "GET",
    url: `/api/datasources/uid/${source.uid}`,
    headers: serviceAccountHeaders,
  })).statusCode, 403);

  const nonCollidingAccount = serviceAccounts!.create(1, "Datasource Service Account Without Collision", "None");
  const nonCollidingToken = serviceAccounts!.createToken(nonCollidingAccount.id, 1, "datasource-access").key;
  const upstreamPathGrant = await app.inject({
    method: "POST",
    url: `/api/access-control/datasources/${source.uid}/users/${nonCollidingAccount.id}`,
    headers: { authorization: basic() },
    payload: { permission: "Query" },
  });
  assert.equal(upstreamPathGrant.statusCode, 200, upstreamPathGrant.body);
  assert.equal((await app.inject({
    method: "GET",
    url: `/api/datasources/uid/${source.uid}`,
    headers: { authorization: `Bearer ${nonCollidingToken}` },
  })).statusCode, 200);
});

test("disambiguates data-source permissions, reads, and queries by plugin type", async (context) => {
  const { app, dataSources, users } = await createApp(context);
  const testData = dataSources.create(1, {
    uid: "shared-source-uid",
    name: "Shared TestData Source",
    type: "grafana-testdata-datasource",
  });
  const prometheus = dataSources.create(1, {
    uid: "shared-source-uid",
    name: "Shared Prometheus Source",
    type: "prometheus",
  });
  assert.notEqual(testData.id, prometheus.id);
  assert.equal(dataSources.getByUid("shared-source-uid", 1), null);
  assert.equal(dataSources.getByUidAndType("shared-source-uid", 1, testData.type)?.id, testData.id);
  assert.equal(dataSources.getByUidAndType("shared-source-uid", 1, prometheus.type)?.id, prometheus.id);

  const viewer = await users.createUser({
    login: "shared-datasource-viewer",
    email: "shared-datasource-viewer@example.test",
    password: "viewer-password",
    organizationId: 1,
    role: "Viewer",
  });
  const adminHeaders = { authorization: basic() };
  const viewerHeaders = { authorization: basic(viewer.login, "viewer-password") };
  const typeRequired = await app.inject({
    method: "GET",
    url: "/api/access-control/datasources/shared-source-uid",
    headers: adminHeaders,
  });
  assert.equal(typeRequired.statusCode, 400, typeRequired.body);

  for (const type of [testData.type, prometheus.type]) {
    const revoked = await app.inject({
      method: "POST",
      url: `/api/access-control/datasources/shared-source-uid/builtInRoles/Viewer?ds_type=${encodeURIComponent(type)}`,
      headers: adminHeaders,
      payload: { permission: "" },
    });
    assert.equal(revoked.statusCode, 200, revoked.body);
  }
  const grant = await app.inject({
    method: "POST",
    url: `/api/access-control/datasources/shared-source-uid/users/${viewer.id}?ds_type=${encodeURIComponent(testData.type)}`,
    headers: adminHeaders,
    payload: { permission: "Query" },
  });
  assert.equal(grant.statusCode, 200, grant.body);

  const testDataPermissions = await app.inject({
    method: "GET",
    url: `/api/access-control/datasources/shared-source-uid?ds_type=${encodeURIComponent(testData.type)}`,
    headers: adminHeaders,
  });
  const prometheusPermissions = await app.inject({
    method: "GET",
    url: `/api/access-control/datasources/shared-source-uid?ds_type=${encodeURIComponent(prometheus.type)}`,
    headers: adminHeaders,
  });
  assert.equal(testDataPermissions.statusCode, 200, testDataPermissions.body);
  assert.equal(prometheusPermissions.statusCode, 200, prometheusPermissions.body);
  assert.equal((testDataPermissions.json() as Record<string, unknown>[]).some((row) => row.userId === viewer.id), true);
  assert.equal((prometheusPermissions.json() as Record<string, unknown>[]).some((row) => row.userId === viewer.id), false);

  assert.equal((await app.inject({
    method: "GET",
    url: `/api/datasources/uid/shared-source-uid?ds_type=${encodeURIComponent(testData.type)}`,
    headers: viewerHeaders,
  })).statusCode, 200);
  assert.equal((await app.inject({
    method: "GET",
    url: `/api/datasources/uid/shared-source-uid?ds_type=${encodeURIComponent(prometheus.type)}`,
    headers: viewerHeaders,
  })).statusCode, 403);
  const query = await app.inject({
    method: "POST",
    url: "/api/ds/query",
    headers: viewerHeaders,
    payload: {
      from: "0",
      to: "1000",
      queries: [{
        refId: "A",
        datasource: { uid: "shared-source-uid", type: testData.type },
        scenarioId: "csv_metric_values",
      }],
    },
  });
  assert.equal(query.statusCode, 200, query.body);

  const nativeRead = await app.inject({
    method: "GET",
    url: `/apis/${testData.type}.datasource.grafana.app/v0alpha1/namespaces/default/datasources/shared-source-uid`,
    headers: adminHeaders,
  });
  assert.equal(nativeRead.statusCode, 200, nativeRead.body);
  assert.equal(nativeRead.json().spec.title, testData.name);

  const updated = await app.inject({
    method: "PUT",
    url: `/api/datasources/uid/shared-source-uid?ds_type=${encodeURIComponent(prometheus.type)}`,
    headers: adminHeaders,
    payload: { name: "Shared Prometheus Updated", type: prometheus.type },
  });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.equal(dataSources.getByUidAndType("shared-source-uid", 1, prometheus.type)?.name, "Shared Prometheus Updated");
  assert.equal(dataSources.getByUidAndType("shared-source-uid", 1, testData.type)?.name, testData.name);

  const deleted = await app.inject({
    method: "DELETE",
    url: `/api/datasources/uid/shared-source-uid?ds_type=${encodeURIComponent(prometheus.type)}`,
    headers: adminHeaders,
  });
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.equal(dataSources.getById(testData.id, 1)?.type, testData.type);
  assert.equal(dataSources.getByUidAndType("shared-source-uid", 1, prometheus.type), null);
});

test("migrates existing data-source grants to managed permission rows", async (context) => {
  const { database, dataSources, users } = await createApp(context);
  const source = dataSources.create(1, { name: "Permission Migration", type: "testdata" });
  const user = await users.createUser({
    login: "datasource-migration-user",
    email: "datasource-migration-user@example.test",
    password: "migration-password",
    organizationId: 1,
    role: "Viewer",
  });
  dataSources.setAccessGrant(source.uid, 1, { subjectKind: "user", subjectId: user.id, permission: "Query" });

  const previousGrants = dataSources.listAccessGrants(source.uid, 1);
  database.exec(`
    DROP TABLE grafana_data_source_permission;
    CREATE TABLE grafana_data_source_permission (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      organization_id INTEGER NOT NULL,
      data_source_uid TEXT NOT NULL,
      subject_kind TEXT NOT NULL CHECK (subject_kind IN ('user', 'team', 'role')),
      subject_id TEXT NOT NULL,
      permission TEXT NOT NULL CHECK (permission IN ('', 'Query', 'Edit', 'Admin')),
      is_managed INTEGER NOT NULL DEFAULT 0 CHECK (is_managed IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (organization_id, data_source_uid, subject_kind, subject_id)
    );
  `);
  for (const grant of previousGrants) {
    database.run(
      `INSERT INTO grafana_data_source_permission
        (id, organization_id, data_source_uid, subject_kind, subject_id, permission, is_managed, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      grant.id,
      grant.organizationId,
      grant.dataSourceUid,
      grant.subjectKind,
      String(grant.subjectId),
      grant.permission,
      grant.isManaged ? 1 : 0,
      grant.createdAt,
      grant.updatedAt,
    );
  }
  database.exec(
    "CREATE INDEX grafana_data_source_permission_subject_idx ON grafana_data_source_permission(organization_id, subject_kind, subject_id)",
  );
  database.run(
    `UPDATE grafana_data_source_permission SET permission = 'Edit', updated_at = ?
     WHERE organization_id = 1 AND data_source_uid = ? AND subject_kind = 'role' AND subject_id = 'Viewer'`,
    new Date(Date.now() + 1_000).toISOString(),
    source.uid,
  );

  const migrated = new DataSourceStore(database);
  const grants = migrated.listAccessGrants(source.uid, 1);
  assert.equal(grants.find((grant) => grant.subjectKind === "user" && grant.subjectId === user.id)?.isManaged, true);
  assert.equal(grants.find((grant) => grant.subjectKind === "role" && grant.subjectId === "Viewer")?.isManaged, true);
  assert.equal(grants.find((grant) => grant.subjectKind === "role" && grant.subjectId === "Editor")?.isManaged, false);
});

test("queries TestData sources with Grafana data-frame responses", async (context) => {
  const { app, dataSources } = await createApp(context);
  const source = dataSources.create(1, { name: "TestData", type: "testdata" });
  const headers = { authorization: basic() };
  const csv = await app.inject({
    method: "POST",
    url: "/api/ds/query",
    headers,
    payload: {
      from: "1644488152084",
      to: "1644488452084",
      queries: [{
        refId: "A",
        scenarioId: "csv_metric_values",
        stringInput: "1,20,90,30,5,0",
        datasource: { uid: source.uid, type: "testdata" },
        intervalMs: 200,
      }],
    },
  });
  assert.equal(csv.statusCode, 200, csv.body);
  assert.deepEqual(csv.json().results.A.frames[0].schema, {
    refId: "A",
    fields: [
      {
        name: "time",
        type: "time",
        typeInfo: { frame: "time.Time" },
        config: { interval: 200 },
      },
      {
        name: "A-series",
        type: "number",
        typeInfo: { frame: "int64", nullable: true },
      },
    ],
  });
  assert.deepEqual(csv.json().results.A.frames[0].data.values, [
    [1644488152084, 1644488212084, 1644488272084, 1644488332084, 1644488392084, 1644488452084],
    [1, 20, 90, 30, 5, 0],
  ]);

  const randomWalkRequest = {
    from: "1000",
    to: "9000",
    queries: [{
      refId: "B",
      scenarioId: "random_walk",
      datasource: { uid: source.uid },
      intervalMs: 2_000,
      startValue: 12,
      spread: 3,
      noise: 0,
      min: 0,
      max: 20,
      seriesCount: 2,
    }],
  };
  const first = await app.inject({ method: "POST", url: "/api/ds/query", headers, payload: randomWalkRequest });
  const second = await app.inject({ method: "POST", url: "/api/ds/query", headers, payload: randomWalkRequest });
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(second.statusCode, 200, second.body);
  assert.deepEqual(first.json(), second.json());
  assert.deepEqual(first.json().results.B.frames[0].data.values[0], [1_000, 3_000, 5_000, 7_000]);
  const randomValues = first.json().results.B.frames[0].data.values[1] as number[];
  assert.equal(randomValues.length, 4);
  assert.ok(randomValues.every((value) => value >= 0 && value <= 20));
  assert.equal(first.json().results.B.frames[1].schema.fields[1].name, "B-series1");

  const nullableValues = await app.inject({
    method: "POST",
    url: "/api/ds/query",
    headers,
    payload: {
      from: "0",
      to: "3000",
      queries: [{ refId: "C", datasource: { uid: source.uid }, scenarioId: "csv_metric_values", stringInput: "1,,null,2" }],
    },
  });
  assert.equal(nullableValues.statusCode, 200, nullableValues.body);
  assert.deepEqual(nullableValues.json().results.C.frames[0].data.values[1], [1, null, null, 2]);
  assert.equal(nullableValues.json().results.C.frames[0].schema.fields[1].typeInfo.nullable, true);
});

test("runs registered data-source executors with decrypted credentials and reports per-query failures", async (context) => {
  const observed: Array<{ token: string; query: unknown }> = [];
  const registry = new DataSourceQueryRegistry().register("custom", {
    execute: ({ query, secureJsonData }) => {
      observed.push({ token: secureJsonData.token ?? "", query: query.model.expr });
      if (query.model.fail === true) {
        return { frames: [], error: `Query rejected: ${secureJsonData.token}`, errorSource: "plugin", status: 400 };
      }
      return {
        frames: [{
          schema: {
            refId: "executor-ref-id-is-replaced",
            fields: [{ name: "value", type: "number", typeInfo: { frame: "float64" } }],
          },
          data: { values: [[12.5]] },
        }],
      };
    },
  });
  const { app, dataSources } = await createApp(context, "custom-source-key-with-more-than-32-bytes", registry);
  const source = dataSources.create(1, {
    name: "Custom Source",
    type: "custom",
    secureJsonData: { token: "executor-secret" },
  });
  const response = await app.inject({
    method: "POST",
    url: "/api/ds/query",
    headers: { authorization: basic() },
    payload: {
      from: "now-5m",
      to: "now",
      queries: [
        { refId: "A", datasource: { uid: source.uid }, expr: "up" },
        { refId: "B", datasource: { uid: source.uid }, expr: "bad", fail: true },
      ],
    },
  });
  assert.equal(response.statusCode, 400);
  assert.equal(response.json().results.A.frames[0].schema.refId, "A");
  assert.equal(response.json().results.A.frames[0].data.values[0][0], 12.5);
  assert.equal(response.json().results.B.error, "Query rejected: [redacted]");
  assert.deepEqual(observed, [
    { token: "executor-secret", query: "up" },
    { token: "executor-secret", query: "bad" },
  ]);
});

test("validates data-source query access, identifiers, ranges, and reference IDs", async (context) => {
  const { app, dataSources, users } = await createApp(context);
  const source = dataSources.create(1, { name: "TestData", type: "testdata" });
  const headers = { authorization: basic() };
  assert.equal((await app.inject({ method: "POST", url: "/api/ds/query", payload: { queries: [] } })).statusCode, 401);
  assert.equal((await app.inject({
    method: "POST",
    url: "/api/ds/query",
    headers,
    payload: { queries: [] },
  })).statusCode, 400);
  assert.equal((await app.inject({
    method: "POST",
    url: "/api/ds/query",
    headers,
    payload: { from: "0", to: "1000", queries: [{ refId: "A", datasourceId: 999 }] },
  })).statusCode, 404);
  assert.equal((await app.inject({
    method: "POST",
    url: "/api/ds/query",
    headers,
    payload: {
      from: "0",
      to: "1000",
      queries: [
        { refId: "A", datasource: { uid: source.uid } },
        { refId: "A", datasource: { uid: source.uid } },
      ],
    },
  })).statusCode, 400);
  assert.equal((await app.inject({
    method: "POST",
    url: "/api/ds/query",
    headers,
    payload: { from: "yesterdayish", to: "now", queries: [{ datasource: { uid: source.uid } }] },
  })).statusCode, 400);

  const viewer = await users.createUser({
    login: "datasource-query-viewer",
    email: "datasource-query-viewer@example.test",
    password: "viewer-password",
    organizationId: 1,
    role: "Viewer",
  });
  const viewerResponse = await app.inject({
    method: "POST",
    url: "/api/ds/query",
    headers: { authorization: basic(viewer.login, "viewer-password") },
    payload: {
      from: "0",
      to: "5000",
      queries: [{ refId: "A", datasource: { uid: source.uid }, scenarioId: "csv_metric_values" }],
    },
  });
  assert.equal(viewerResponse.statusCode, 200, viewerResponse.body);
});

test("queries through the namespaced datasource API and enforces organization namespaces", async (context) => {
  const { app, dataSources, database, users } = await createApp(context);
  const source = dataSources.create(1, { name: "Namespaced TestData", type: "grafana-testdata-datasource" });
  const headers = { authorization: basic() };
  const response = await app.inject({
    method: "POST",
    url: "/apis/datasource.grafana.app/v0alpha1/namespaces/default/query",
    headers,
    payload: {
      from: "0",
      to: "10000",
      queries: [{
        refId: "A",
        scenarioId: "csv_metric_values",
        stringInput: "3,4,5",
        datasource: { uid: source.uid, type: "grafana-testdata-datasource" },
        timeRange: { from: "1000", to: "3000" },
      }],
    },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().apiVersion, "datasource.grafana.app/v0alpha1");
  assert.equal(response.json().kind, "QueryDataResponse");
  assert.deepEqual(response.json().results.A.frames[0].data.values, [[1_000, 2_000, 3_000], [3, 4, 5]]);
  const table = await app.inject({
    method: "POST",
    url: "/apis/datasource.grafana.app/v0alpha1/namespaces/default/query",
    headers,
    payload: {
      from: "0",
      to: "3000",
      queries: [{
        refId: "B",
        scenarioId: "random_walk_table",
        datasource: { uid: source.uid },
        intervalMs: 1_000,
        maxDataPoints: 20,
      }],
    },
  });
  assert.equal(table.statusCode, 200, table.body);
  assert.deepEqual(table.json().results.B.frames[0].schema.fields.map((field: { name: string }) => field.name), [
    "Time", "Value", "Min", "Max", "Info", "State",
  ]);
  assert.deepEqual(table.json().results.B.frames[0].data.values[0], [0, 1_000, 2_000]);
  const sqlSchemas = await app.inject({
    method: "POST",
    url: "/apis/datasource.grafana.app/v0alpha1/namespaces/default/query/sqlschemas",
    headers,
    payload: {
      from: "0",
      to: "2000",
      queries: [
        {
          refId: "A",
          scenarioId: "csv_metric_values",
          stringInput: "10,20,30",
          datasource: { uid: source.uid },
          intervalMs: 1_000,
        },
        {
          refId: "B",
          scenarioId: "scenario_that_does_not_exist",
          datasource: { uid: source.uid },
        },
      ],
    },
  });
  assert.equal(sqlSchemas.statusCode, 200, sqlSchemas.body);
  assert.equal(sqlSchemas.json().kind, "QueryResponseSQLSchemas");
  assert.deepEqual(sqlSchemas.json().sqlSchemas.A.columns, [
    { name: "time", mysqlType: "TIMESTAMP", nullable: false, dataFrameFieldType: "time.Time" },
    { name: "A-series", mysqlType: "BIGINT", nullable: true, dataFrameFieldType: "*int64" },
  ]);
  assert.deepEqual(sqlSchemas.json().sqlSchemas.A.sampleRows, [
    ["1970-01-01T00:00:00.000Z", 10],
    ["1970-01-01T00:00:01.000Z", 20],
    ["1970-01-01T00:00:02.000Z", 30],
  ]);
  assert.equal(sqlSchemas.json().sqlSchemas.B.error, "TestData scenario scenario_that_does_not_exist is not available");

  const createdAt = new Date().toISOString();
  database.run(
    "INSERT INTO grafana_org (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
    2,
    "Second Organization",
    createdAt,
    createdAt,
  );
  const secondSource = dataSources.create(2, { name: "Second TestData", type: "grafana-testdata-datasource" });
  const secondOrganizationResponse = await app.inject({
    method: "POST",
    url: "/apis/datasource.grafana.app/v0alpha1/namespaces/org-2/query",
    headers,
    payload: {
      from: "0",
      to: "1000",
      queries: [{ refId: "A", scenarioId: "csv_metric_values", datasource: { uid: secondSource.uid } }],
    },
  });
  assert.equal(secondOrganizationResponse.statusCode, 403);

  const viewer = await users.createUser({
    login: "namespaced-datasource-viewer",
    email: "namespaced-datasource-viewer@example.test",
    password: "viewer-password",
    organizationId: 1,
    role: "Viewer",
  });
  const crossOrganizationResponse = await app.inject({
    method: "POST",
    url: "/apis/datasource.grafana.app/v0alpha1/namespaces/org-2/query",
    headers: { authorization: basic(viewer.login, "viewer-password") },
    payload: { from: "0", to: "1000", queries: [{ datasource: { uid: secondSource.uid } }] },
  });
  assert.equal(crossOrganizationResponse.statusCode, 403);
  const invalidNamespace = await app.inject({
    method: "POST",
    url: "/apis/datasource.grafana.app/v0alpha1/namespaces/not-an-organization/query",
    headers,
    payload: { from: "0", to: "1000", queries: [] },
  });
  assert.equal(invalidNamespace.statusCode, 404);
  const unknownRequestField = await app.inject({
    method: "POST",
    url: "/apis/datasource.grafana.app/v0alpha1/namespaces/default/query",
    headers,
    payload: { from: "0", to: "1000", debug: false, unexpected: true, queries: [{ datasource: { uid: source.uid } }] },
  });
  assert.equal(unknownRequestField.statusCode, 400);
});

test("passes datasource query-conversion requests through after validating the datasource", async (context) => {
  const { app, dataSources } = await createApp(context);
  const source = dataSources.create(1, { name: "Query Conversion Source", type: "grafana-testdata-datasource" });
  const apiVersion = "grafana-testdata-datasource.datasource.grafana.app/v0alpha1";
  const url = `/apis/${apiVersion}/namespaces/default/queryconvert/name`;
  const headers = { authorization: basic() };
  const queries = [{
    refId: "A",
    datasource: { uid: source.uid, type: source.type, apiVersion: "v0alpha1" },
    model: { scenarioId: "csv_metric_values", stringInput: "1,2,3" },
  }];

  const response = await app.inject({
    method: "POST",
    url,
    headers,
    payload: { apiVersion, kind: "QueryDataRequest", from: "0", to: "3000", queries },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json(), { apiVersion, kind: "QueryDataRequest", queries });

  const missingQueries = await app.inject({ method: "POST", url, headers, payload: { queries: [] } });
  assert.equal(missingQueries.statusCode, 400);
  assert.match(missingQueries.json().message, /at least one query/);

  const missingDataSource = await app.inject({
    method: "POST",
    url,
    headers,
    payload: { queries: [{ datasource: { uid: "missing-source", type: source.type } }] },
  });
  assert.equal(missingDataSource.statusCode, 404);

  const unregisteredSource = dataSources.create(1, { name: "Unregistered Source", type: "prometheus" });
  const unregisteredDataSource = await app.inject({
    method: "POST",
    url,
    headers,
    payload: { queries: [{ datasource: { uid: unregisteredSource.uid, type: unregisteredSource.type } }] },
  });
  assert.equal(unregisteredDataSource.statusCode, 404);
});

test("maps SQL schemas with Grafana enum samples and unique column names", async (context) => {
  const registry = new DataSourceQueryRegistry().register("schema-test", {
    execute: ({ query }) => ({
      frames: [{
        schema: {
          refId: query.refId,
          fields: [
            { name: "value", type: "number", typeInfo: { frame: "float64" } },
            {
              name: "VALUE",
              type: "enum",
              typeInfo: { frame: "enum" },
              config: { typeConfig: { enum: { text: ["Zero"] } } },
            },
            { name: "value_2", type: "string", typeInfo: { frame: "string" } },
            { name: "Value", type: "enum", typeInfo: { frame: "enum" } },
          ],
        },
        data: { values: [[1], [0], ["sample"], [9]] },
      }],
    }),
  });
  const { app, dataSources } = await createApp(context, undefined, registry);
  const source = dataSources.create(1, { name: "Schema Source", type: "schema-test" });
  const response = await app.inject({
    method: "POST",
    url: "/apis/datasource.grafana.app/v0alpha1/namespaces/default/query/sqlschemas",
    headers: { authorization: basic() },
    payload: {
      from: "0",
      to: "1000",
      queries: [{ refId: "A", datasource: { uid: source.uid } }],
    },
  });

  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json().sqlSchemas.A.columns.map((column: { name: string }) => column.name), [
    "value", "VALUE_3", "value_2", "Value_4",
  ]);
  assert.deepEqual(response.json().sqlSchemas.A.sampleRows, [[1, "Zero", "sample", "9"]]);
});

test("checks data-source health through registered plugin checkers", async (context) => {
  const registry = new DataSourceHealthRegistry()
    .register("health-test", {
      check: ({ dataSource, secureJsonData }) => dataSource.name === "Broken Health Source"
        ? { status: "ERROR", message: "The service is unavailable", details: { retryable: true } }
        : { status: "OK", message: `Connected with ${secureJsonData.token}`, details: { plugin: "health-test" } },
    })
    .register("failing-health", {
      check: ({ secureJsonData }) => {
        throw new Error(`Unable to use ${secureJsonData.token}`);
      },
    });
  const { app, dataSources } = await createApp(context, "health-check-secret-key-with-at-least-32-bytes", undefined, registry);
  const healthy = dataSources.create(1, {
    name: "Health Source",
    type: "health-test",
    secureJsonData: { token: "health-secret" },
  });
  const unhealthy = dataSources.create(1, { name: "Broken Health Source", type: "health-test" });
  const unsupported = dataSources.create(1, { name: "No Health Plugin", type: "no-health" });
  const failing = dataSources.create(1, {
    name: "Failing Health Plugin",
    type: "failing-health",
    secureJsonData: { token: "private-health-token" },
  });
  const headers = { authorization: basic() };

  const ok = await app.inject({
    method: "GET",
    url: `/api/datasources/uid/${healthy.uid}/health`,
    headers,
  });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.deepEqual(ok.json(), {
    status: "OK",
    message: "Connected with health-secret",
    details: { plugin: "health-test" },
  });

  const notOk = await app.inject({
    method: "POST",
    url: `/api/datasources/uid/${unhealthy.uid}/health`,
    headers,
  });
  assert.equal(notOk.statusCode, 400, notOk.body);
  assert.deepEqual(notOk.json(), {
    status: "ERROR",
    message: "The service is unavailable",
    details: { retryable: true },
  });

  const noChecker = await app.inject({
    method: "GET",
    url: `/api/datasources/uid/${unsupported.uid}/health`,
    headers,
  });
  assert.equal(noChecker.statusCode, 500);
  assert.match(noChecker.json().message, /Health checks are not implemented/);

  const invalidUid = await app.inject({
    method: "GET",
    url: "/api/datasources/uid/invalid.uid/health",
    headers,
  });
  assert.equal(invalidUid.statusCode, 400);
  assert.equal(invalidUid.json().message, "UID is invalid");

  const checkerError = await app.inject({
    method: "GET",
    url: `/api/datasources/uid/${failing.uid}/health`,
    headers,
  });
  assert.equal(checkerError.statusCode, 500);
  assert.equal(checkerError.json().message, "Unable to use [redacted]");

  const unauthorized = await app.inject({ method: "GET", url: `/api/datasources/uid/${healthy.uid}/health` });
  assert.equal(unauthorized.statusCode, 401);
});

test("checks bundled TestData datasource health by default", async (context) => {
  const { app, dataSources } = await createApp(context);
  const headers = { authorization: basic() };

  for (const type of ["testdata", "grafana-testdata-datasource"]) {
    const source = dataSources.create(1, { name: `Healthy ${type}`, type });
    const response = await app.inject({
      method: "GET",
      url: `/api/datasources/uid/${source.uid}/health`,
      headers,
    });

    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json(), { status: "OK", message: "Data source is working" });
  }

  const prometheus = dataSources.create(1, { name: "Prometheus", type: "prometheus" });
  const noBuiltInChecker = await app.inject({
    method: "GET",
    url: `/api/datasources/uid/${prometheus.uid}/health`,
    headers,
  });
  assert.equal(noBuiltInChecker.statusCode, 500);
  assert.match(noBuiltInChecker.json().message, /Health checks are not implemented/);
});

test("dispatches datasource resource calls to registered plugin handlers", async (context) => {
  const observed: Array<{
    method: string;
    path: string;
    query: Record<string, unknown>;
    headers: Record<string, string | string[] | undefined>;
    body: unknown;
    token: string;
  }> = [];
  const registry = new DataSourceResourceRegistry()
    .register("resource-test", {
      call: ({ method, path, query, headers, body, secureJsonData }) => {
        observed.push({ method, path, query, headers, body, token: secureJsonData.token ?? "" });
        return {
          status: 201,
          headers: { "x-plugin-response": "created" },
          body: { method, path, query, body, token: secureJsonData.token },
        };
      },
    })
    .register("failing-resource", {
      call: ({ secureJsonData }) => {
        throw new Error(`Unable to fetch ${secureJsonData.token}`);
      },
    });
  const { app, dataSources } = await createApp(context, "resource-secret-key-with-at-least-32-bytes", undefined, undefined, registry);
  const source = dataSources.create(1, {
    name: "Resource Source",
    type: "resource-test",
    secureJsonData: { token: "resource-secret" },
  });
  const failing = dataSources.create(1, {
    name: "Failing Resource Source",
    type: "failing-resource",
    secureJsonData: { token: "private-resource-token" },
  });
  const unsupported = dataSources.create(1, { name: "No Resource Plugin", type: "no-resource" });
  const headers = { authorization: basic(), "x-plugin-input": "present", cookie: "session=private" };

  const response = await app.inject({
    method: "POST",
    url: `/api/datasources/uid/${source.uid}/resources/dimension-keys?region=us-west-2`,
    headers,
    payload: { metricName: "CPUUtilization" },
  });
  assert.equal(response.statusCode, 201, response.body);
  assert.equal(response.headers["x-plugin-response"], "created");
  assert.deepEqual(response.json(), {
    method: "POST",
    path: "dimension-keys",
    query: { region: "us-west-2" },
    body: { metricName: "CPUUtilization" },
    token: "resource-secret",
  });
  assert.equal(observed.length, 1);
  assert.equal(observed[0]?.headers["x-plugin-input"], "present");
  assert.equal("authorization" in (observed[0]?.headers ?? {}), false);
  assert.equal("cookie" in (observed[0]?.headers ?? {}), false);

  const emptyPath = await app.inject({
    method: "GET",
    url: `/api/datasources/uid/${source.uid}/resources`,
    headers: { authorization: basic() },
  });
  assert.equal(emptyPath.statusCode, 201, emptyPath.body);
  assert.equal(emptyPath.json().path, "");

  const checkerError = await app.inject({
    method: "GET",
    url: `/api/datasources/uid/${failing.uid}/resources/metadata`,
    headers: { authorization: basic() },
  });
  assert.equal(checkerError.statusCode, 500);
  assert.equal(checkerError.json().message, "Unable to fetch [redacted]");

  const noHandler = await app.inject({
    method: "GET",
    url: `/api/datasources/uid/${unsupported.uid}/resources/metadata`,
    headers: { authorization: basic() },
  });
  assert.equal(noHandler.statusCode, 500);
  assert.match(noHandler.json().message, /Resource calls are not implemented/);

  const invalidUid = await app.inject({
    method: "GET",
    url: "/api/datasources/uid/invalid.uid/resources/metadata",
    headers: { authorization: basic() },
  });
  assert.equal(invalidUid.statusCode, 400);
  assert.equal(invalidUid.json().message, "UID is invalid");

  const unauthorized = await app.inject({ method: "GET", url: `/api/datasources/uid/${source.uid}/resources/metadata` });
  assert.equal(unauthorized.statusCode, 401);
});

test("proxies datasource requests to configured URLs with route and credential controls", async (context) => {
  const upstreamRequests: Array<{
    method: string;
    url: string;
    authorization?: string;
    cookie?: string;
    xTestHeader?: string;
    body: string;
  }> = [];
  const upstream = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    request.on("end", () => {
      upstreamRequests.push({
        method: request.method ?? "",
        url: request.url ?? "",
        ...(request.headers.authorization ? { authorization: request.headers.authorization } : {}),
        ...(request.headers.cookie ? { cookie: request.headers.cookie } : {}),
        ...(request.headers["x-test-header"] ? { xTestHeader: request.headers["x-test-header"] as string } : {}),
        body: Buffer.concat(chunks).toString("utf8"),
      });
      if (request.url === "/gateway/redirect") {
        response.statusCode = 302;
        response.setHeader("location", "http://127.0.0.1:1/external");
        response.end();
        return;
      }
      response.statusCode = 201;
      response.setHeader("content-type", "application/json");
      response.setHeader("x-upstream", "configured-source");
      response.end(JSON.stringify(upstreamRequests.at(-1)));
    });
  });
  await new Promise<void>((resolve, reject) => {
    upstream.once("error", reject);
    upstream.listen(0, "127.0.0.1", resolve);
  });
  context.after(() => new Promise<void>((resolve, reject) => {
    upstream.close((error) => error ? reject(error) : resolve());
  }));

  const proxyRegistry = createDefaultDataSourceProxyRegistry().register("custom-proxy", [
    { method: "POST", path: "safe/lookup", exact: true },
  ]);
  const { app, dataSources } = await createApp(
    context,
    "datasource-proxy-secret-key-with-more-than-32-bytes",
    undefined,
    undefined,
    undefined,
    proxyRegistry,
  );
  const port = (upstream.address() as AddressInfo).port;
  const source = dataSources.create(1, {
    name: "Proxy Prometheus",
    type: "prometheus",
    url: `http://127.0.0.1:${port}/gateway/`,
    basicAuth: true,
    basicAuthUser: "proxy-user",
    secureJsonData: { basicAuthPassword: "proxy-password" },
  });
  const headers = { authorization: basic(), cookie: "grafana_session=private", "x-test-header": "forwarded" };
  const post = await app.inject({
    method: "POST",
    url: `/api/datasources/proxy/uid/${source.uid}/api/v1/query?query=up`,
    headers,
    payload: { query: "up" },
  });
  assert.equal(post.statusCode, 201, post.body);
  assert.equal(post.headers["x-upstream"], "configured-source");
  assert.deepEqual(post.json(), {
    method: "POST",
    url: "/gateway/api/v1/query?query=up",
    authorization: `Basic ${Buffer.from("proxy-user:proxy-password").toString("base64")}`,
    xTestHeader: "forwarded",
    body: JSON.stringify({ query: "up" }),
  });
  assert.equal("cookie" in (upstreamRequests[0] ?? {}), false);

  const overrideAuthorization = await app.inject({
    method: "GET",
    url: `/api/datasources/proxy/uid/${source.uid}/api/v1/labels`,
    headers: { ...headers, "x-ds-authorization": "Bearer request-token" },
  });
  assert.equal(overrideAuthorization.statusCode, 201, overrideAuthorization.body);
  assert.equal(overrideAuthorization.json().authorization, "Bearer request-token");

  const customSource = dataSources.create(1, {
    name: "Custom Proxy Source",
    type: "custom-proxy",
    url: `http://127.0.0.1:${port}/gateway`,
  });
  const customRule = await app.inject({
    method: "POST",
    url: `/api/datasources/proxy/uid/${customSource.uid}/safe/lookup`,
    headers,
    payload: { id: "metric-1" },
  });
  assert.equal(customRule.statusCode, 201, customRule.body);
  assert.equal(customRule.json().url, "/gateway/safe/lookup");

  const blockedWrite = await app.inject({
    method: "POST",
    url: `/api/datasources/proxy/uid/${source.uid}/api/v1/write`,
    headers,
    payload: { series: [] },
  });
  assert.equal(blockedWrite.statusCode, 403);
  assert.equal(upstreamRequests.length, 3);

  const redirect = await app.inject({
    method: "GET",
    url: `/api/datasources/proxy/uid/${source.uid}/redirect`,
    headers,
  });
  assert.equal(redirect.statusCode, 302, redirect.body);
  assert.equal(redirect.headers.location, "http://127.0.0.1:1/external");
  assert.equal(upstreamRequests.length, 4);

  const invalidUrl = dataSources.create(1, {
    name: "Invalid Proxy Source",
    type: "prometheus",
    url: "file:///tmp/data",
  });
  const invalidTarget = await app.inject({
    method: "GET",
    url: `/api/datasources/proxy/uid/${invalidUrl.uid}/api/v1/labels`,
    headers,
  });
  assert.equal(invalidTarget.statusCode, 400);
  assert.match(invalidTarget.json().message, /HTTP or HTTPS/);

  const invalidPath = await app.inject({
    method: "GET",
    url: `/api/datasources/proxy/uid/${source.uid}/..%2fexternal`,
    headers,
  });
  assert.equal(invalidPath.statusCode, 400);

  const unauthorized = await app.inject({ method: "GET", url: `/api/datasources/proxy/uid/${source.uid}/api/v1/labels` });
  assert.equal(unauthorized.statusCode, 401);
});

test("lists datasource connections with UID filtering and continuation tokens", async (context) => {
  const { app, dataSources } = await createApp(context);
  const first = dataSources.create(1, { name: "Alpha", type: "grafana-testdata-datasource" });
  const second = dataSources.create(1, { name: "Beta", type: "prometheus" });
  const third = dataSources.create(1, { name: "Gamma", type: "loki" });
  const headers = { authorization: basic() };

  const firstPage = await app.inject({
    method: "GET",
    url: "/apis/datasource.grafana.app/v0alpha1/namespaces/default/connections?limit=2",
    headers,
  });
  assert.equal(firstPage.statusCode, 200, firstPage.body);
  assert.equal(firstPage.json().apiVersion, "datasource.grafana.app/v0alpha1");
  assert.equal(firstPage.json().kind, "DataSourceConnectionList");
  assert.deepEqual(firstPage.json().items.map((item: { name: string }) => item.name), [first.uid, second.uid]);
  assert.equal(firstPage.json().items[0].title, "Alpha");
  assert.equal(firstPage.json().items[0].plugin, "grafana-testdata-datasource");
  assert.equal(firstPage.json().items[0].group, "grafana-testdata-datasource.datasource.grafana.app");
  assert.deepEqual(firstPage.json().items[0].labels, { default: "true" });
  assert.equal(firstPage.json().metadata.continue, "v1_2");

  const nextPage = await app.inject({
    method: "GET",
    url: `/apis/datasource.grafana.app/v0alpha1/namespaces/default/connections?limit=2&continue=${encodeURIComponent(firstPage.json().metadata.continue)}`,
    headers,
  });
  assert.equal(nextPage.statusCode, 200, nextPage.body);
  assert.deepEqual(nextPage.json().items.map((item: { name: string }) => item.name), [third.uid]);
  assert.deepEqual(nextPage.json().metadata, {});

  const byUid = await app.inject({
    method: "GET",
    url: `/apis/datasource.grafana.app/v0alpha1/namespaces/default/connections?name=${first.uid}`,
    headers,
  });
  assert.deepEqual(byUid.json().items.map((item: { name: string }) => item.name), [first.uid]);
  const invalidContinuation = await app.inject({
    method: "GET",
    url: "/apis/datasource.grafana.app/v0alpha1/namespaces/default/connections?continue=offset-2",
    headers,
  });
  assert.equal(invalidContinuation.statusCode, 400);
  const invalidLimit = await app.inject({
    method: "GET",
    url: "/apis/datasource.grafana.app/v0alpha1/namespaces/default/connections?limit=invalid",
    headers,
  });
  assert.equal(invalidLimit.statusCode, 400);
});

test("reads Grafana's relative time ranges", async (context) => {
  const ranges: Array<[number, number]> = [];
  const registry = new DataSourceQueryRegistry().register("custom", {
    execute: ({ query }) => {
      ranges.push([query.from, query.to]);
      return { frames: [] };
    },
  });
  const { app, dataSources } = await createApp(context, undefined, registry);
  const source = dataSources.create(1, { name: "Custom", type: "custom" });
  const range = async (from: string, to: string) => {
    const response = await app.inject({
      method: "POST",
      url: "/api/ds/query",
      headers: { authorization: basic() },
      payload: { from, to, queries: [{ refId: "A", datasource: { uid: source.uid } }] },
    });
    assert.equal(response.statusCode, 200, `${from} to ${to}: ${response.body}`);
    return ranges.at(-1)!;
  };
  context.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2024, 2, 31, 15, 30, 45, 500) });

  assert.deepEqual(await range("now-1M", "now"), [Date.UTC(2024, 1, 29, 15, 30, 45, 500), Date.now()]);
  assert.deepEqual(await range("now-1y", "now-5m"), [Date.UTC(2023, 2, 31, 15, 30, 45, 500), Date.now() - 300_000]);
  assert.deepEqual(await range("now/d", "now/d"), [Date.UTC(2024, 2, 31), Date.UTC(2024, 3, 1) - 1]);
  assert.deepEqual(await range("now-1d/d", "now/h"), [Date.UTC(2024, 2, 30), Date.UTC(2024, 2, 31, 16) - 1]);
  assert.deepEqual(await range("now/d+8h", "now/y"), [Date.UTC(2024, 2, 31, 8), Date.UTC(2025, 0, 1) - 1]);
  assert.deepEqual(await range("now/w", "now"), [Date.UTC(2024, 2, 25), Date.now()]);
  assert.deepEqual(await range("now/M", "now"), [Date.UTC(2024, 2, 1), Date.now()]);
  assert.deepEqual(await range("now-1d+6h", "now"), [Date.now() - 18 * 3_600_000, Date.now()]);
});

test("does not let the HTTP API lock a data source as read-only", async (context) => {
  const { app } = await createApp(context);
  const headers = { authorization: basic() };
  const created = await app.inject({
    method: "POST",
    url: "/api/datasources",
    headers,
    payload: { name: "Editable", type: "testdata", access: "proxy", readOnly: true },
  });
  assert.equal(created.statusCode, 200, created.body);
  assert.equal(created.json().datasource.readOnly, false);
  const deleted = await app.inject({ method: "DELETE", url: `/api/datasources/uid/${created.json().datasource.uid}`, headers });
  assert.equal(deleted.statusCode, 200, deleted.body);
});

test("rejects a data-source UID that is not a string", async (context) => {
  const { app } = await createApp(context);
  const response = await app.inject({
    method: "POST",
    url: "/api/datasources",
    headers: { authorization: basic() },
    payload: { name: "Numeric", type: "testdata", access: "proxy", uid: 7 },
  });
  assert.equal(response.statusCode, 400, response.body);
});
