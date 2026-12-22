import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
    build: { version: "13.4.0-pre", commit: "service-account-test" },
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
  return { app, database, users, serviceAccounts };
}

test("creates service accounts, issues hashed bearer tokens, and authenticates resource requests", async (context) => {
  const { app, database } = await createApp(context);
  const authorization = basic();
  const created = await app.inject({
    method: "POST",
    url: "/api/serviceaccounts",
    headers: { authorization },
    payload: { name: "dashboard-provisioner", role: "Editor", isDisabled: false },
  });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.json().name, "dashboard-provisioner");
  assert.equal(created.json().role, "Editor");
  assert.equal(created.json().orgId, 1);
  assert.equal(created.json().login, "sa-1-dashboard-provisioner");
  const accountId = created.json().id as number;

  const tokenResponse = await app.inject({
    method: "POST",
    url: `/api/serviceaccounts/${accountId}/tokens`,
    headers: { authorization },
    payload: { name: "ci-deploy", secondsToLive: 3_600 },
  });
  assert.equal(tokenResponse.statusCode, 200);
  assert.equal(tokenResponse.json().name, "ci-deploy");
  assert.match(tokenResponse.json().key, /^glsa_[A-Za-z0-9_-]+$/);
  const tokenId = tokenResponse.json().id as number;
  const token = tokenResponse.json().key as string;
  const savedHash = database.get<{ token_hash: string }>(
    "SELECT token_hash FROM grafana_service_account_token WHERE id = ?",
    tokenId,
  )?.token_hash;
  assert.equal(savedHash, createHash("sha256").update(token).digest("hex"));
  assert.notEqual(savedHash, token);

  const bearer = { authorization: `Bearer ${token}` };
  const ping = await app.inject({ method: "GET", url: "/api/login/ping", headers: bearer });
  assert.equal(ping.statusCode, 200);
  const currentUser = await app.inject({ method: "GET", url: "/api/user", headers: bearer });
  assert.equal(currentUser.statusCode, 200);
  assert.equal(currentUser.json().login, created.json().login);
  assert.equal(currentUser.json().isGrafanaAdmin, false);
  const userOrganizations = await app.inject({ method: "GET", url: "/api/user/orgs", headers: bearer });
  assert.equal(userOrganizations.statusCode, 304);

  const renamed = await app.inject({
    method: "PATCH",
    url: `/api/serviceaccounts/${accountId}`,
    headers: { authorization },
    payload: { name: "dashboard-publisher" },
  });
  assert.equal(renamed.statusCode, 200);
  assert.equal(renamed.json().name, "dashboard-publisher");
  assert.equal(renamed.json().login, "sa-1-dashboard-provisioner");

  const folder = await app.inject({
    method: "POST",
    url: "/apis/folder.grafana.app/v1/namespaces/default/folders",
    headers: bearer,
    payload: { metadata: { name: "automation" }, spec: { title: "Automation" } },
  });
  assert.equal(folder.statusCode, 201, folder.body);

  const listedTokens = await app.inject({
    method: "GET",
    url: `/api/serviceaccounts/${accountId}/tokens`,
    headers: { authorization },
  });
  assert.equal(listedTokens.statusCode, 200);
  assert.equal(listedTokens.json().length, 1);
  assert.equal(listedTokens.json()[0].id, tokenId);
  assert.equal(listedTokens.json()[0].hasExpired, false);
  assert.equal("key" in listedTokens.json()[0], false);

  const search = await app.inject({
    method: "GET",
    url: "/api/serviceaccounts/search?perpage=10&page=1&query=publisher",
    headers: { authorization },
  });
  assert.equal(search.statusCode, 200);
  assert.equal(search.json().totalCount, 1);
  assert.equal(search.json().serviceAccounts[0].tokens, 1);

  const defaultPage = await app.inject({
    method: "GET",
    url: "/api/serviceaccounts/search?perpage=0&page=1&query=publisher",
    headers: { authorization },
  });
  assert.equal(defaultPage.statusCode, 200);
  assert.equal(defaultPage.json().perPage, 1_000);

  const largePage = await app.inject({
    method: "GET",
    url: "/api/serviceaccounts/search?perpage=1001&page=1&query=publisher",
    headers: { authorization },
  });
  assert.equal(largePage.statusCode, 200);
  assert.equal(largePage.json().perPage, 1_001);

  const revoked = await app.inject({
    method: "DELETE",
    url: `/api/serviceaccounts/${accountId}/tokens/${tokenId}`,
    headers: { authorization },
  });
  assert.equal(revoked.statusCode, 200);
  const afterRevoke = await app.inject({ method: "GET", url: "/api/user", headers: bearer });
  assert.equal(afterRevoke.statusCode, 401);
});

test("scopes service accounts to organizations and enforces account status", async (context) => {
  const { app, database } = await createApp(context);
  const now = new Date().toISOString();
  database.run("INSERT INTO grafana_org (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)", 2, "Second Org", now, now);

  const created = await app.inject({
    method: "POST",
    url: "/api/serviceaccounts",
    headers: { authorization: basic(), "x-grafana-org-id": "2" },
    payload: { name: "org-two-bot", role: "Admin" },
  });
  assert.equal(created.statusCode, 201);
  assert.equal(created.json().orgId, 2);
  assert.equal(created.json().login, "sa-2-org-two-bot");
  const id = created.json().id as number;

  const tokenResponse = await app.inject({
    method: "POST",
    url: `/api/serviceaccounts/${id}/tokens`,
    headers: { authorization: basic(), "x-grafana-org-id": "2" },
    payload: { name: "org-token" },
  });
  assert.equal(tokenResponse.statusCode, 200);
  const token = tokenResponse.json().key as string;
  const crossOrg = await app.inject({
    method: "GET",
    url: "/apis/folder.grafana.app/v1/namespaces/default/folders",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(crossOrg.statusCode, 403);

  const accountDisabled = await app.inject({
    method: "PATCH",
    url: `/api/serviceaccounts/${id}`,
    headers: { authorization: basic(), "x-grafana-org-id": "2" },
    payload: { isDisabled: true },
  });
  assert.equal(accountDisabled.statusCode, 200);
  const disabledToken = await app.inject({
    method: "GET",
    url: "/apis/folder.grafana.app/v1/namespaces/org-2/folders",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(disabledToken.statusCode, 401);

  const deleted = await app.inject({
    method: "DELETE",
    url: `/api/serviceaccounts/${id}`,
    headers: { authorization: basic(), "x-grafana-org-id": "2" },
  });
  assert.equal(deleted.statusCode, 200);
  assert.equal(database.get<{ count: number }>("SELECT COUNT(*) AS count FROM grafana_service_account_token")?.count, 0);
});

test("checks service-account token expiration and rejects non-administrative management", async (context) => {
  const { app, users, serviceAccounts } = await createApp(context);
  const account = serviceAccounts.create(1, "expiring-worker", "Viewer");
  const token = serviceAccounts.createToken(account.id, 1, "short-lived", 10, 1_000);
  assert.equal(serviceAccounts.authenticateToken(token.key, 10_999)?.id, account.id);
  assert.equal(serviceAccounts.authenticateToken(token.key, 11_000), null);
  assert.equal(serviceAccounts.listTokens(account.id, 1, 11_000)[0]?.hasExpired, true);

  await users.createUser({
    login: "editor",
    email: "editor@example.test",
    password: "editor-password",
    organizationId: 1,
    role: "Editor",
  });
  const denied = await app.inject({
    method: "POST",
    url: "/api/serviceaccounts",
    headers: { authorization: basic("editor", "editor-password") },
    payload: { name: "editor-created" },
  });
  assert.equal(denied.statusCode, 403);
});

test("supports IAM service-account resources and named token routes", async (context) => {
  const { app, database } = await createApp(context);
  const headers = { authorization: basic() };
  const collection = "/apis/iam.grafana.app/v0alpha1/namespaces/default/serviceaccounts";
  const discovery = await app.inject({ method: "GET", url: "/apis/iam.grafana.app/v0alpha1/", headers });
  assert.deepEqual(discovery.json().resources.map((resource: { name: string }) => resource.name), ["serviceaccounts"]);

  const create = async (name: string, title: string, role: string, metadata: Record<string, unknown> = {}) => app.inject({
    method: "POST",
    url: collection,
    headers,
    payload: {
      apiVersion: "iam.grafana.app/v0alpha1",
      kind: "ServiceAccount",
      metadata: { name, ...metadata },
      spec: { title, disabled: false, plugin: "", role },
    },
  });
  const created = await create("sa_iam_runner", "IAM Runner", "Admin", {
    labels: { tier: "core", team: "platform" },
    annotations: { owner: "observability" },
  });
  const noAccessCreated = await create("sa_no_access", "No Access", "None");
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.json().metadata.name, "sa_iam_runner");
  assert.equal(created.json().metadata.generation, 1);
  assert.equal(created.json().spec.title, "IAM Runner");
  assert.equal(created.json().spec.role, "Admin");
  assert.deepEqual(created.json().metadata.labels, { tier: "core", team: "platform" });
  assert.deepEqual(created.json().metadata.annotations, { owner: "observability" });
  assert.equal(noAccessCreated.statusCode, 201, noAccessCreated.body);
  assert.equal(noAccessCreated.json().spec.role, "None");
  const noAccessToken = await app.inject({
    method: "POST",
    url: `${collection}/sa_no_access/tokens`,
    headers,
    payload: { tokenName: "no-access" },
  });
  assert.equal(noAccessToken.statusCode, 201);
  const noAccessResourceRequest = await app.inject({
    method: "GET",
    url: "/apis/folder.grafana.app/v1/namespaces/default/folders",
    headers: { authorization: `Bearer ${noAccessToken.json().token}` },
  });
  assert.equal(noAccessResourceRequest.statusCode, 403);

  const roleFiltered = await app.inject({
    method: "GET",
    url: `${collection}?fieldSelector=spec.role%3DNone`,
    headers,
  });
  assert.equal(roleFiltered.statusCode, 200);
  assert.deepEqual(roleFiltered.json().items.map((account: { metadata: { name: string } }) => account.metadata.name), ["sa_no_access"]);
  const labelFiltered = await app.inject({
    method: "GET",
    url: `${collection}?labelSelector=tier%3Dcore`,
    headers,
  });
  assert.equal(labelFiltered.statusCode, 200);
  assert.deepEqual(labelFiltered.json().items.map((account: { metadata: { name: string } }) => account.metadata.name), ["sa_iam_runner"]);
  const setFiltered = await app.inject({
    method: "GET",
    url: `${collection}?labelSelector=team%20in%20(platform,ops),tier%3Dcore`,
    headers,
  });
  assert.deepEqual(setFiltered.json().items.map((account: { metadata: { name: string } }) => account.metadata.name), ["sa_iam_runner"]);
  const absentLabelFiltered = await app.inject({
    method: "GET",
    url: `${collection}?labelSelector=missing%21%3Dyes`,
    headers,
  });
  assert.equal(absentLabelFiltered.json().items.length, 2);
  const invalidLabelSelector = await app.inject({ method: "GET", url: `${collection}?labelSelector=tier%20in%20()`, headers });
  assert.equal(invalidLabelSelector.statusCode, 400);
  const emptyOrganizationCreatedAt = new Date().toISOString();
  database.run(
    "INSERT INTO grafana_org (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
    2,
    "Empty Organization",
    emptyOrganizationCreatedAt,
    emptyOrganizationCreatedAt,
  );
  const invalidSelectorOnEmptyList = await app.inject({
    method: "GET",
    url: "/apis/iam.grafana.app/v0alpha1/namespaces/org-2/serviceaccounts?fieldSelector=unsupported%3Dvalue",
    headers,
  });
  assert.equal(invalidSelectorOnEmptyList.statusCode, 400);

  const paged = await app.inject({ method: "GET", url: `${collection}?limit=1`, headers });
  assert.equal(paged.statusCode, 200);
  assert.equal(paged.json().items.length, 1);
  assert.ok(paged.json().metadata.continue);
  const nextPage = await app.inject({
    method: "GET",
    url: `${collection}?limit=1&continue=${encodeURIComponent(paged.json().metadata.continue)}`,
    headers,
  });
  assert.equal(nextPage.statusCode, 200);
  assert.equal(nextPage.json().items.length, 1);
  assert.notEqual(nextPage.json().items[0].metadata.name, paged.json().items[0].metadata.name);
  const wrongPageSize = await app.inject({
    method: "GET",
    url: `${collection}?limit=2&continue=${encodeURIComponent(paged.json().metadata.continue)}`,
    headers,
  });
  assert.equal(wrongPageSize.statusCode, 400);

  const got = await app.inject({ method: "GET", url: `${collection}/sa_iam_runner`, headers });
  assert.equal(got.statusCode, 200);
  const updated = await app.inject({
    method: "PATCH",
    url: `${collection}/sa_iam_runner`,
    headers,
    payload: {
      metadata: { resourceVersion: got.json().metadata.resourceVersion },
      spec: { title: "IAM Runner Updated", disabled: true },
    },
  });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.equal(updated.json().spec.title, "IAM Runner Updated");
  assert.equal(updated.json().spec.disabled, true);
  assert.equal(updated.json().metadata.generation, 2);
  const staleUpdate = await app.inject({
    method: "PUT",
    url: `${collection}/sa_iam_runner`,
    headers,
    payload: {
      metadata: { name: "sa_iam_runner", resourceVersion: got.json().metadata.resourceVersion },
      spec: { title: "Stale title", disabled: false, plugin: "", role: "Admin" },
    },
  });
  assert.equal(staleUpdate.statusCode, 409);
  const changedPage = await app.inject({
    method: "GET",
    url: `${collection}?limit=1&continue=${encodeURIComponent(paged.json().metadata.continue)}`,
    headers,
  });
  assert.equal(changedPage.statusCode, 410);

  const search = await app.inject({
    method: "POST",
    url: `${collection}/search`,
    headers,
    payload: {
      kind: "SearchQuery",
      apiVersion: "search.grafana.app/v0alpha1",
      where: { text: { value: "Runner" } },
      labelSelector: {
        matchLabels: { tier: "core" },
        matchExpressions: [{ key: "team", operator: "In", values: ["platform", "ops"] }],
      },
      fields: ["title", "role", "disabled"],
    },
  });
  assert.equal(search.statusCode, 200);
  assert.equal(search.json().metadata.totalHits, 1);
  assert.equal(search.json().items[0].fields.title, "IAM Runner Updated");

  const updatedAccount = await app.inject({ method: "GET", url: `${collection}/sa_iam_runner`, headers });
  assert.deepEqual(updatedAccount.json().metadata.labels, { tier: "core", team: "platform" });
  assert.deepEqual(updatedAccount.json().metadata.annotations, { owner: "observability" });
  const invalidLabels = await app.inject({
    method: "POST",
    url: collection,
    headers,
    payload: {
      metadata: { name: "sa_invalid_labels", labels: { tier: 4 } },
      spec: { title: "Invalid Labels", disabled: false, plugin: "", role: "Viewer" },
    },
  });
  assert.equal(invalidLabels.statusCode, 400);
  const labelsUpdated = await app.inject({
    method: "PATCH",
    url: `${collection}/sa_iam_runner`,
    headers,
    payload: { metadata: { labels: { tier: "edge" } } },
  });
  assert.equal(labelsUpdated.statusCode, 200, labelsUpdated.body);
  assert.deepEqual(labelsUpdated.json().metadata.labels, { tier: "edge", team: "platform" });
  assert.deepEqual(labelsUpdated.json().metadata.annotations, { owner: "observability" });
  assert.equal(labelsUpdated.json().metadata.generation, 2);
  const updatedLabelFiltered = await app.inject({
    method: "GET",
    url: `${collection}?labelSelector=tier%3Dedge`,
    headers,
  });
  assert.deepEqual(updatedLabelFiltered.json().items.map((account: { metadata: { name: string } }) => account.metadata.name), ["sa_iam_runner"]);

  const tokens = `${collection}/sa_iam_runner/tokens`;
  const createdToken = await app.inject({
    method: "POST",
    url: tokens,
    headers,
    payload: { tokenName: "deploy.v1", expiresInSeconds: 3_600 },
  });
  assert.equal(createdToken.statusCode, 201, createdToken.body);
  assert.equal(createdToken.json().serviceAccountTokenName, "deploy.v1");
  assert.match(createdToken.json().token, /^glsa_[A-Za-z0-9_-]+$/);
  assert.ok(createdToken.json().expires > 0);
  const tokenRow = database.get<{ token_hash: string }>(
    "SELECT token_hash FROM grafana_service_account_token WHERE name = ?",
    "deploy.v1",
  );
  assert.equal(tokenRow?.token_hash, createHash("sha256").update(createdToken.json().token).digest("hex"));
  const duplicateToken = await app.inject({
    method: "POST",
    url: tokens,
    headers,
    payload: { tokenName: "DEPLOY.V1" },
  });
  assert.equal(duplicateToken.statusCode, 409);
  const secondToken = await app.inject({ method: "POST", url: tokens, headers, payload: { tokenName: "read_only" } });
  assert.equal(secondToken.statusCode, 201);

  const tokenList = await app.inject({ method: "GET", url: `${tokens}?limit=1`, headers });
  assert.equal(tokenList.statusCode, 200);
  assert.equal(tokenList.json().items[0].title, "deploy.v1");
  assert.ok(tokenList.json().continue);
  const tokenNextPage = await app.inject({
    method: "GET",
    url: `${tokens}?limit=1&continue=${encodeURIComponent(tokenList.json().continue)}`,
    headers,
  });
  assert.equal(tokenNextPage.json().items[0].title, "read_only");

  const token = await app.inject({ method: "GET", url: `${tokens}/deploy.v1`, headers });
  assert.equal(token.statusCode, 200);
  assert.equal(token.json().body.title, "deploy.v1");
  const deletedToken = await app.inject({ method: "DELETE", url: `${tokens}/deploy.v1`, headers });
  assert.equal(deletedToken.statusCode, 200);
  const missingToken = await app.inject({ method: "GET", url: `${tokens}/deploy.v1`, headers });
  assert.equal(missingToken.statusCode, 404);

  const pluginDenied = await app.inject({
    method: "POST",
    url: collection,
    headers,
    payload: {
      metadata: { name: "sa_plugin" },
      spec: { title: "External Plugin", disabled: false, plugin: "grafana-test", role: "None" },
    },
  });
  assert.equal(pluginDenied.statusCode, 403);
});

test("migrates existing service-account data to IAM resource versions", async () => {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const config = createConfig();
  await users.ensureInitialAdmin(config.security);
  const timestamp = "2026-01-01T00:00:00.000Z";
  database.exec(`
    CREATE TABLE grafana_service_account_schema_migration (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
    INSERT INTO grafana_service_account_schema_migration (version, applied_at) VALUES (1, '${timestamp}');
    CREATE TABLE grafana_service_account (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uid TEXT NOT NULL UNIQUE,
      organization_id INTEGER NOT NULL REFERENCES grafana_org(id) ON DELETE CASCADE,
      name TEXT NOT NULL COLLATE NOCASE,
      login TEXT NOT NULL UNIQUE,
      role TEXT NOT NULL CHECK (role IN ('Admin', 'Editor', 'Viewer')),
      is_disabled INTEGER NOT NULL DEFAULT 0 CHECK (is_disabled IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (organization_id, name)
    );
    CREATE TABLE grafana_service_account_token (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      service_account_id INTEGER NOT NULL REFERENCES grafana_service_account(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      expires_at INTEGER
    );
  `);
  database.run(
    `INSERT INTO grafana_service_account (uid, organization_id, name, login, role, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`,
    "sa_existing_worker",
    1,
    "Existing worker",
    "sa-1-existing-worker",
    "Editor",
    timestamp,
    timestamp,
  );

  const store = new ServiceAccountStore(database);
  const account = store.getByUid("sa_existing_worker", 1);
  assert.equal(account?.organizationRole, "Editor");
  assert.equal(account?.resourceVersion, "0");
  assert.equal(account?.generation, 1);
  const updated = store.update(account!.id, 1, { role: "None" }, account!.resourceVersion);
  assert.equal(updated.organizationRole, "None");
  assert.equal(updated.generation, 2);
  assert.deepEqual(updated.labels, {});
  assert.deepEqual(updated.annotations, {});
  const unchanged = store.update(updated.id, 1, { role: "None" }, updated.resourceVersion);
  assert.equal(unchanged.resourceVersion, updated.resourceVersion);
  assert.equal(unchanged.generation, updated.generation);
  assert.notEqual(updated.resourceVersion, account?.resourceVersion);
  assert.notEqual(store.latestResourceVersion(1), "0");
  await database.close();
});
