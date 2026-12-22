import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { ServiceAccountStore } from "../src/identity/service-account-store.js";
import { UserStore } from "../src/identity/user-store.js";
import { ResourceStore } from "../src/resources/resource-store.js";
import { dashboardDefinition, folderDefinition } from "../src/resources/routes.js";
import { playlistDefinition } from "../src/resources/playlists.js";
import type {
  ProvisioningActionContext,
  ProvisioningActionProvider,
  ProvisioningQueryContext,
  ProvisioningQueryProvider,
  ProvisioningResourceStats,
  ProvisioningSettings,
} from "../src/resources/provisioning.js";
import { provisioningResourceDefinitions } from "../src/resources/provisioning.js";

const group = "provisioning.grafana.app";
const root = `/apis/${group}`;

function createConfig(encryptionKey?: string): GrafanaConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "provisioning-test" },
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

async function createResourceApp(
  context: { after(callback: () => void | Promise<void>): void },
  encryptionKey?: string,
  actionProvider?: ProvisioningActionProvider,
  localRepositoryPaths?: string[],
  maxFileSizeBytes?: number,
) {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const serviceAccounts = new ServiceAccountStore(database);
  const config = createConfig(encryptionKey);
  if (localRepositoryPaths) {
    config.provisioning = { localRepositoryPaths, maxFileSizeBytes: maxFileSizeBytes ?? 5 * 1024 * 1024 };
  }
  const resources = new ResourceStore(database, encryptionKey);
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({
    config,
    database,
    userStore: users,
    serviceAccountStore: serviceAccounts,
    resourceStore: resources,
    ...(actionProvider ? { provisioningActionProvider: actionProvider } : {}),
  });
  context.after(() => app.close());
  return { app, database, users, resources };
}

function basic(login = "admin", password = "admin"): string {
  return `Basic ${Buffer.from(`${login}:${password}`).toString("base64")}`;
}

const settings: ProvisioningSettings = {
  allowImageRendering: true,
  maxRepositories: 5,
  allowedTargets: ["folder", "folderless"],
  availableRepositoryTypes: ["git", "github"],
  availableConnectionTypes: ["githubOAuth"],
  availableResources: [{ group: "dashboard.grafana.app", kind: "Dashboard" }],
  items: [{
    name: "main",
    title: "Main dashboards",
    type: "git",
    target: "folder",
    branch: "main",
    url: "https://example.com/dashboards.git",
    path: "grafana",
    workflows: ["write", "branch"],
  }],
};

const stats: ProvisioningResourceStats = {
  instance: [{ group: "dashboard.grafana.app", resource: "dashboards", count: 4 }],
  unmanaged: [{ group: "folder.grafana.app", resource: "folders", count: 1 }],
  managed: [{ id: "main", kind: "Repository", stats: [{ group: "dashboard.grafana.app", resource: "dashboards", count: 4 }] }],
};

function createProvider(calls: {
  settings?: ProvisioningQueryContext[];
  stats?: ProvisioningQueryContext[];
} = {}): ProvisioningQueryProvider {
  return {
    async getSettings(context) {
      calls.settings?.push(context);
      return settings;
    },
    async getStats(context) {
      calls.stats?.push(context);
      return stats;
    },
  };
}

async function createApp(
  context: { after(callback: () => void | Promise<void>): void },
  provider?: ProvisioningQueryProvider,
  actionProvider?: ProvisioningActionProvider,
) {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const serviceAccounts = new ServiceAccountStore(database);
  const config = createConfig();
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({
    config,
    database,
    userStore: users,
    serviceAccountStore: serviceAccounts,
    ...(provider ? { provisioningQueryProvider: provider } : {}),
    ...(actionProvider ? { provisioningActionProvider: actionProvider } : {}),
  });
  context.after(() => app.close());
  return app;
}

test("advertises Provisioning settings and stats for both API versions when a provider is configured", async (context) => {
  const withoutProvider = await createApp(context);
  const unavailableGroups = (await withoutProvider.inject({ method: "GET", url: "/apis" })).json().groups as Array<{ name: string }>;
  assert.equal(unavailableGroups.some((item) => item.name === group), false);

  const app = await createApp(context, createProvider());
  const groups = (await app.inject({ method: "GET", url: "/apis" })).json().groups as Array<{
    name: string;
    versions: Array<{ version: string }>;
    preferredVersion: { version: string };
  }>;
  const provisioning = groups.find((item) => item.name === group);
  assert.ok(provisioning);
  assert.deepEqual(provisioning.versions.map((item) => item.version), ["v1beta1", "v0alpha1"]);
  assert.equal(provisioning.preferredVersion.version, "v1beta1");

  for (const version of ["v1beta1", "v0alpha1"]) {
    const discovery = await app.inject({ method: "GET", url: `${root}/${version}/` });
    assert.equal(discovery.statusCode, 200, discovery.body);
    assert.equal(discovery.json().groupVersion, `${group}/${version}`);
    assert.deepEqual(discovery.json().resources, []);
  }
});

test("delegates settings and stats with namespace, API version, and authenticated identity", async (context) => {
  const calls: { settings: ProvisioningQueryContext[]; stats: ProvisioningQueryContext[] } = { settings: [], stats: [] };
  const app = await createApp(context, createProvider(calls));

  for (const version of ["v1beta1", "v0alpha1"] as const) {
    const response = await app.inject({
      method: "GET",
      url: `${root}/${version}/namespaces/default/settings`,
      headers: { authorization: basic() },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json(), settings);

    const statResponse = await app.inject({
      method: "GET",
      url: `${root}/${version}/namespaces/default/stats`,
      headers: { authorization: basic() },
    });
    assert.equal(statResponse.statusCode, 200, statResponse.body);
    assert.deepEqual(statResponse.json(), stats);
  }

  assert.deepEqual(calls.settings?.map(({ namespace, version, identity }) => ({
    namespace,
    version,
    organizationId: identity.user.organizationId,
  })), [
    { namespace: "default", version: "v1beta1", organizationId: 1 },
    { namespace: "default", version: "v0alpha1", organizationId: 1 },
  ]);
  assert.deepEqual(calls.stats?.map(({ namespace, version }) => ({ namespace, version })), [
    { namespace: "default", version: "v1beta1" },
    { namespace: "default", version: "v0alpha1" },
  ]);

  const unauthenticated = await app.inject({ method: "GET", url: `${root}/v1beta1/namespaces/default/settings` });
  assert.equal(unauthenticated.statusCode, 401);
});

test("rejects malformed Provisioning provider results", async (context) => {
  const app = await createApp(context, {
    async getSettings() {
      return { allowImageRendering: true, maxRepositories: "many", items: [] } as unknown as ProvisioningSettings;
    },
    async getStats() {
      return { instance: [{ group: "dashboards", resource: "dashboards", count: 1.5 }] };
    },
  });
  const headers = { authorization: basic() };

  const invalidSettings = await app.inject({
    method: "GET",
    url: `${root}/v1beta1/namespaces/default/settings`,
    headers,
  });
  assert.equal(invalidSettings.statusCode, 500);
  assert.equal(invalidSettings.json().reason, "InternalError");

  const invalidStats = await app.inject({
    method: "GET",
    url: `${root}/v1beta1/namespaces/default/stats`,
    headers,
  });
  assert.equal(invalidStats.statusCode, 500);
  assert.equal(invalidStats.json().reason, "InternalError");
});

test("serves versioned Provisioning resources and encrypts inline secure values", async (context) => {
  const key = "provisioning-test-encryption-key-with-32-bytes";
  const { app, database, resources } = await createResourceApp(context, key);
  const headers = { authorization: basic() };

  for (const version of ["v1beta1", "v0alpha1"]) {
    const discovery = await app.inject({ method: "GET", url: `${root}/${version}/` });
    assert.equal(discovery.statusCode, 200, discovery.body);
    assert.deepEqual(discovery.json().resources.map((resource: { name: string }) => resource.name), [
      "connections",
      "connections/status",
      "jobs",
      "repositories",
      "repositories/status",
    ]);
  }

  const repositoryBody = {
    apiVersion: `${group}/v1beta1`,
    kind: "Repository",
    metadata: { name: "main" },
    spec: {
      title: "Main dashboards",
      type: "git",
      workflows: ["write", "branch"],
      sync: { enabled: true, target: "folder" },
      git: { url: "https://example.com/dashboards.git", branch: "main" },
    },
    secure: { token: { create: "repository-token-123", description: "Repository access" } },
  };
  const invalidRepository = await app.inject({
    method: "POST",
    url: `${root}/v1beta1/namespaces/default/repositories`,
    headers,
    payload: { ...repositoryBody, spec: { ...repositoryBody.spec, workflows: ["push"] } },
  });
  assert.equal(invalidRepository.statusCode, 422, invalidRepository.body);
  assert.equal(invalidRepository.json().details.field, "spec.workflows[0]");

  const created = await app.inject({
    method: "POST",
    url: `${root}/v1beta1/namespaces/default/repositories`,
    headers,
    payload: repositoryBody,
  });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.json().secure.token.name.startsWith("provisioning:"), true);
  assert.equal(created.body.includes("repository-token-123"), false);
  assert.equal(created.json().status.health.healthy, false);

  const definition = provisioningResourceDefinitions.find((resource) => resource.version === "v1beta1" && resource.resource === "repositories");
  assert.ok(definition);
  assert.deepEqual(resources.getInlineSecureValues(definition, "default", "main"), {
    token: { value: "repository-token-123", description: "Repository access" },
  });
  const stored = database.get<{ secure_json: string }>(
    "SELECT secure_json FROM grafana_resource WHERE group_name = ? AND resource_name = ? AND namespace = ? AND name = ?",
    group,
    "repositories",
    "default",
    "main",
  );
  assert.ok(stored);
  assert.equal(stored.secure_json.includes("repository-token-123"), false);

  const alphaRead = await app.inject({
    method: "GET",
    url: `${root}/v0alpha1/namespaces/default/repositories/main`,
    headers,
  });
  assert.equal(alphaRead.statusCode, 200, alphaRead.body);
  assert.equal(alphaRead.json().apiVersion, `${group}/v0alpha1`);
  assert.deepEqual(alphaRead.json().secure, created.json().secure);

  const removed = await app.inject({
    method: "PATCH",
    url: `${root}/v1beta1/namespaces/default/repositories/main`,
    headers,
    payload: {
      metadata: { resourceVersion: created.json().metadata.resourceVersion },
      secure: { token: { remove: true } },
    },
  });
  assert.equal(removed.statusCode, 200, removed.body);
  assert.equal(removed.json().secure, undefined);
  assert.deepEqual(resources.getInlineSecureValues(definition, "default", "main"), {});

  const connection = await app.inject({
    method: "POST",
    url: `${root}/v1beta1/namespaces/default/connections`,
    headers,
    payload: {
      apiVersion: `${group}/v1beta1`,
      kind: "Connection",
      metadata: { name: "github" },
      spec: { title: "GitHub OAuth", type: "githubOAuth", oauth: { clientID: "client-id" } },
      secure: { clientSecret: { create: "client-secret-123" } },
    },
  });
  assert.equal(connection.statusCode, 201, connection.body);
  assert.deepEqual(connection.json().status, { observedGeneration: 0, health: { healthy: false } });

  const job = await app.inject({
    method: "POST",
    url: `${root}/v1beta1/namespaces/default/jobs`,
    headers,
    payload: {
      apiVersion: `${group}/v1beta1`,
      kind: "Job",
      metadata: { name: "sync-main" },
      spec: { action: "pull", repository: "main", pull: { incremental: true } },
    },
  });
  assert.equal(job.statusCode, 201, job.body);
  assert.equal(job.json().spec.action, "pull");
});

test("requires the configured encryption key for Provisioning inline secure values", async (context) => {
  const { app } = await createResourceApp(context);
  const response = await app.inject({
    method: "POST",
    url: `${root}/v1beta1/namespaces/default/connections`,
    headers: { authorization: basic() },
    payload: {
      apiVersion: `${group}/v1beta1`,
      kind: "Connection",
      metadata: { name: "github" },
      spec: { title: "GitHub OAuth", type: "githubOAuth" },
      secure: { clientSecret: { create: "client-secret-123" } },
    },
  });
  assert.equal(response.statusCode, 503, response.body);
  assert.equal(response.json().reason, "Unavailable");
});

test("dispatches Git-backed Provisioning actions with their request context and response metadata", async (context) => {
  const calls: ProvisioningActionContext[] = [];
  const provider: ProvisioningActionProvider = {
    async execute(request) {
      calls.push(request);
      return {
        statusCode: request.operation === "getRepositoryFilesWithPath" ? 206 : 202,
        headers: { "x-provisioning-revision": "revision-7" },
        body: { operation: request.operation },
      };
    },
  };
  const app = await createApp(context, undefined, provider);
  const headers = { authorization: basic() };

  const files = await app.inject({
    method: "GET",
    url: `${root}/v1beta1/namespaces/default/repositories/main/files/folders/team/dashboard.json?ref=main`,
    headers,
  });
  assert.equal(files.statusCode, 206, files.body);
  assert.equal(files.headers["x-provisioning-revision"], "revision-7");
  assert.deepEqual(files.json(), { operation: "getRepositoryFilesWithPath" });
  assert.equal(calls[0]?.namespace, "default");
  assert.equal(calls[0]?.version, "v1beta1");
  assert.equal(calls[0]?.identity.user.organizationId, 1);
  assert.equal(calls[0]?.params.name, "main");
  assert.equal(calls[0]?.params.path, "folders/team/dashboard.json");
  assert.equal(calls[0]?.query.get("ref"), "main");

  const queuedJob = await app.inject({
    method: "POST",
    url: `${root}/v0alpha1/namespaces/default/repositories/main/jobs`,
    headers,
    payload: { action: "pull", pull: { incremental: true } },
  });
  assert.equal(queuedJob.statusCode, 202, queuedJob.body);
  assert.equal(calls[1]?.operation, "createRepositoryJobs");
  assert.deepEqual(calls[1]?.body, { action: "pull", pull: { incremental: true } });

  const invalidJob = await app.inject({
    method: "POST",
    url: `${root}/v0alpha1/namespaces/default/repositories/main/jobs`,
    headers,
    payload: { action: "unknown" },
  });
  assert.equal(invalidJob.statusCode, 422);
  assert.equal(calls.length, 2);
});

test("provides decrypted local secure values and external references to Provisioning action providers", async (context) => {
  const key = "provisioning-test-encryption-key-with-32-bytes";
  let secureValues: ReturnType<NonNullable<ProvisioningActionContext["getSecureValues"]>> | undefined;
  const actionProvider: ProvisioningActionProvider = {
    async execute(request) {
      secureValues = request.getSecureValues?.("repositories", "main");
      return { body: { success: true } };
    },
  };
  const { app } = await createResourceApp(context, key, actionProvider);
  const headers = { authorization: basic() };
  const secret = "repository-token-that-stays-private";

  const created = await app.inject({
    method: "POST",
    url: `${root}/v1beta1/namespaces/default/repositories`,
    headers,
    payload: {
      apiVersion: `${group}/v1beta1`,
      kind: "Repository",
      metadata: { name: "main" },
      spec: { title: "Main dashboards", type: "git", workflows: ["write"], sync: { enabled: true, target: "folder" } },
      secure: {
        token: { create: secret, description: "Git access token" },
        webhookSecret: { name: "external:webhook-secret" },
      },
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.body.includes(secret), false);

  const response = await app.inject({
    method: "GET",
    url: `${root}/v1beta1/namespaces/default/repositories/main/refs`,
    headers,
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json(), { success: true });
  assert.ok(secureValues);
  assert.equal(secureValues.token?.value, secret);
  assert.equal(secureValues.token?.description, "Git access token");
  assert.equal(secureValues.webhookSecret?.name, "external:webhook-secret");
  assert.equal(secureValues.webhookSecret?.value, undefined);
});

test("validates Provisioning action bodies against their OpenAPI shapes before dispatch", async (context) => {
  const calls: ProvisioningActionContext[] = [];
  const provider: ProvisioningActionProvider = {
    async execute(request) {
      calls.push(request);
      return { body: { operation: request.operation } };
    },
  };
  const app = await createApp(context, undefined, provider);
  const headers = { authorization: basic() };

  const missingAuthorizationSpec = await app.inject({
    method: "POST",
    url: `${root}/v1beta1/namespaces/default/connections/github/authorize`,
    headers,
    payload: {},
  });
  assert.equal(missingAuthorizationSpec.statusCode, 422);
  assert.equal(missingAuthorizationSpec.json().details.field, "spec");

  const invalidFileBody = await app.inject({
    method: "PUT",
    url: `${root}/v1beta1/namespaces/default/repositories/main/files/dashboard.json`,
    headers: { ...headers, "content-type": "application/json" },
    payload: JSON.stringify("dashboard data"),
  });
  assert.equal(invalidFileBody.statusCode, 422);

  const invalidRepositoryTest = await app.inject({
    method: "POST",
    url: `${root}/v1beta1/namespaces/default/repositories/main/test`,
    headers,
    payload: [],
  });
  assert.equal(invalidRepositoryTest.statusCode, 422);

  const unexpectedWebhookBody = await app.inject({
    method: "POST",
    url: `${root}/v1beta1/namespaces/default/repositories/main/webhook`,
    headers,
    payload: { url: "https://example.com" },
  });
  assert.equal(unexpectedWebhookBody.statusCode, 422);
  assert.equal(calls.length, 0);

  const validFileBody = await app.inject({
    method: "PUT",
    url: `${root}/v1beta1/namespaces/default/repositories/main/files/dashboard.json`,
    headers,
    payload: { content: "dashboard data" },
  });
  assert.equal(validFileBody.statusCode, 200, validFileBody.body);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.operation, "replaceRepositoryFilesWithPath");

  const bodylessFileWrite = await app.inject({
    method: "PUT",
    url: `${root}/v1beta1/namespaces/default/repositories/main/files/dashboard.json`,
    headers,
  });
  assert.equal(bodylessFileWrite.statusCode, 200, bodylessFileWrite.body);
  assert.equal(calls[1]?.operation, "replaceRepositoryFilesWithPath");
  assert.equal(calls[1]?.body, undefined);

  const bodylessJob = await app.inject({
    method: "POST",
    url: `${root}/v1beta1/namespaces/default/repositories/main/jobs`,
    headers,
  });
  assert.equal(bodylessJob.statusCode, 200, bodylessJob.body);
  assert.equal(calls[2]?.operation, "createRepositoryJobs");
  assert.equal(calls[2]?.body, undefined);

  const bodylessRepositoryTest = await app.inject({
    method: "POST",
    url: `${root}/v1beta1/namespaces/default/repositories/main/test`,
    headers,
  });
  assert.equal(bodylessRepositoryTest.statusCode, 200, bodylessRepositoryTest.body);
  assert.equal(calls[3]?.operation, "createRepositoryTest");
  assert.equal(calls[3]?.body, undefined);

  const bodylessAuthorization = await app.inject({
    method: "POST",
    url: `${root}/v1beta1/namespaces/default/connections/github/authorize`,
    headers,
  });
  assert.equal(bodylessAuthorization.statusCode, 422);
  assert.equal(calls.length, 4);
});

test("tests local Provisioning repositories within configured path allow-lists", async (context) => {
  const temporaryRoot = await mkdtemp(join(tmpdir(), "grafana-typescript-provisioning-"));
  const allowedRoot = join(temporaryRoot, "allowed");
  const outsideRoot = join(temporaryRoot, "outside");
  await mkdir(join(allowedRoot, "dashboards"), { recursive: true });
  await mkdir(join(allowedRoot, "dashboards", "empty"), { recursive: true });
  await mkdir(join(allowedRoot, "dashboards", ".ci"), { recursive: true });
  await mkdir(join(allowedRoot, "dashboards", "team", ".keep"), { recursive: true });
  await mkdir(outsideRoot, { recursive: true });
  await symlink(outsideRoot, join(allowedRoot, "escape"), "dir");
  await symlink(outsideRoot, join(allowedRoot, "dashboards", "escape"), "dir");
  await writeFile(join(allowedRoot, "dashboards", "first.json"), JSON.stringify({ apiVersion: "dashboard.grafana.app/v1", kind: "Dashboard" }));
  await writeFile(join(allowedRoot, "dashboards", "README.md"), "Local dashboard notes");
  await writeFile(join(allowedRoot, "dashboards", ".private.json"), "{}");
  await writeFile(join(allowedRoot, "dashboards", ".keep"), "root folder marker");
  await writeFile(join(allowedRoot, "dashboards", "empty", ".keep"), "nested folder marker");
  await writeFile(join(allowedRoot, "dashboards", ".ci", ".keep"), "hidden folder marker");
  await writeFile(join(allowedRoot, "dashboards", "team", ".keep", "ignored.json"), "{}");
  context.after(() => rm(temporaryRoot, { recursive: true, force: true }));

  const fallbackCalls: ProvisioningActionContext[] = [];
  const fallbackProvider: ProvisioningActionProvider = {
    async execute(request) {
      fallbackCalls.push(request);
      return { body: { operation: request.operation } };
    },
  };
  const { app } = await createResourceApp(context, undefined, fallbackProvider, [allowedRoot]);
  const headers = { authorization: basic() };
  const repository = {
    apiVersion: `${group}/v1beta1`,
    kind: "Repository",
    metadata: { name: "local-main" },
    spec: {
      title: "Local dashboards",
      type: "local",
      local: { path: "dashboards" },
      workflows: ["write"],
      sync: { enabled: true, target: "folder" },
    },
  };

  const valid = await app.inject({
    method: "POST",
    url: `${root}/v1beta1/namespaces/default/repositories/local-main/test`,
    headers,
    payload: repository,
  });
  assert.equal(valid.statusCode, 200, valid.body);
  assert.equal(valid.json().success, true);
  assert.equal(valid.json().code, 200);

  const outside = await app.inject({
    method: "POST",
    url: `${root}/v1beta1/namespaces/default/repositories/local-main/test`,
    headers,
    payload: {
      ...repository,
      spec: { ...repository.spec, local: { path: "../outside" } },
    },
  });
  assert.equal(outside.statusCode, 200, outside.body);
  assert.equal(outside.json().success, false);
  assert.equal(outside.json().errors[0].field, "spec.local.path");

  const symlinkEscape = await app.inject({
    method: "POST",
    url: `${root}/v1beta1/namespaces/default/repositories/local-main/test`,
    headers,
    payload: {
      ...repository,
      spec: { ...repository.spec, local: { path: "escape" } },
    },
  });
  assert.equal(symlinkEscape.statusCode, 200, symlinkEscape.body);
  assert.equal(symlinkEscape.json().success, false);

  const storedRepository = await app.inject({
    method: "POST",
    url: `${root}/v1beta1/namespaces/default/repositories`,
    headers,
    payload: repository,
  });
  assert.equal(storedRepository.statusCode, 201, storedRepository.body);

  const bodylessLocalTest = await app.inject({
    method: "POST",
    url: `${root}/v1beta1/namespaces/default/repositories/local-main/test`,
    headers,
  });
  assert.equal(bodylessLocalTest.statusCode, 200, bodylessLocalTest.body);
  assert.equal(bodylessLocalTest.json().success, true);

  const emptyLocalTest = await app.inject({
    method: "POST",
    url: `${root}/v1beta1/namespaces/default/repositories/local-main/test`,
    headers,
    payload: {},
  });
  assert.equal(emptyLocalTest.statusCode, 200, emptyLocalTest.body);
  assert.equal(emptyLocalTest.json().success, true);

  const listedFiles = await app.inject({
    method: "GET",
    url: `${root}/v1beta1/namespaces/default/repositories/local-main/files/`,
    headers,
  });
  assert.equal(listedFiles.statusCode, 200, listedFiles.body);
  assert.equal(listedFiles.json().kind, "FileList");
  assert.deepEqual(listedFiles.json().items.map((item: { path: string }) => item.path), [
    ".keep",
    "README.md",
    "empty/.keep",
    "first.json",
  ]);
  const listedDashboard = listedFiles.json().items.find((item: { path: string }) => item.path === "first.json");
  assert.equal(listedDashboard.hash.length, 40);

  const rawFile = await app.inject({
    method: "GET",
    url: `${root}/v1beta1/namespaces/default/repositories/local-main/files/README.md`,
    headers,
  });
  assert.equal(rawFile.statusCode, 200, rawFile.body);
  assert.equal(rawFile.json().kind, "ResourceWrapper");
  assert.equal(rawFile.json().resource.file.content, "Local dashboard notes");

  await writeFile(join(allowedRoot, "dashboards", "notes with spaces.md"), "Visible path with spaces");
  const spacedRawFile = await app.inject({
    method: "GET",
    url: `${root}/v1beta1/namespaces/default/repositories/local-main/files/notes%20with%20spaces.md`,
    headers,
  });
  assert.equal(spacedRawFile.statusCode, 200, spacedRawFile.body);
  assert.equal(spacedRawFile.json().resource.file.content, "Visible path with spaces");

  for (const invalidPath of ["invalid#name.md", "invalid%name.md", "invalid\\name.md"]) {
    const unsafeRawFile = await app.inject({
      method: "GET",
      url: `${root}/v1beta1/namespaces/default/repositories/local-main/files/${encodeURIComponent(invalidPath)}`,
      headers,
    });
    assert.equal(unsafeRawFile.statusCode, 400, unsafeRawFile.body);
  }

  const doubleSlashRawFile = await app.inject({
    method: "GET",
    url: `${root}/v1beta1/namespaces/default/repositories/local-main/files/nested//missing.md`,
    headers,
  });
  assert.equal(doubleSlashRawFile.statusCode, 400, doubleSlashRawFile.body);

  const alphaRawFile = await app.inject({
    method: "GET",
    url: `${root}/v0alpha1/namespaces/default/repositories/local-main/files/README.md`,
    headers,
  });
  assert.equal(alphaRawFile.statusCode, 200, alphaRawFile.body);
  assert.equal(alphaRawFile.json().apiVersion, `${group}/v0alpha1`);
  assert.equal(alphaRawFile.json().resource.file.content, "Local dashboard notes");

  const unsupportedRef = await app.inject({
    method: "GET",
    url: `${root}/v1beta1/namespaces/default/repositories/local-main/files/?ref=main`,
    headers,
  });
  assert.equal(unsupportedRef.statusCode, 400);

  const localRefs = await app.inject({
    method: "GET",
    url: `${root}/v1beta1/namespaces/default/repositories/local-main/refs`,
    headers,
  });
  assert.equal(localRefs.statusCode, 400, localRefs.body);
  assert.match(localRefs.json().message, /does not support versioned operations/);

  const localHistory = await app.inject({
    method: "GET",
    url: `${root}/v1beta1/namespaces/default/repositories/local-main/history`,
    headers,
  });
  assert.equal(localHistory.statusCode, 400, localHistory.body);
  assert.match(localHistory.json().message, /does not support history/);

  const localFileHistory = await app.inject({
    method: "GET",
    url: `${root}/v1beta1/namespaces/default/repositories/local-main/history/dashboards/first.json`,
    headers,
  });
  assert.equal(localFileHistory.statusCode, 400, localFileHistory.body);

  const remoteAction = await app.inject({
    method: "GET",
    url: `${root}/v1beta1/namespaces/default/repositories/remote-main/refs`,
    headers,
  });
  assert.equal(remoteAction.statusCode, 200, remoteAction.body);
  assert.deepEqual(remoteAction.json(), { operation: "getRepositoryRefs" });
  assert.equal(fallbackCalls[0]?.operation, "getRepositoryRefs");
  const remoteFile = await app.inject({
    method: "GET",
    url: `${root}/v1beta1/namespaces/default/repositories/remote-main/files/dashboard.json`,
    headers,
  });
  assert.equal(remoteFile.statusCode, 200, remoteFile.body);
  assert.deepEqual(remoteFile.json(), { operation: "getRepositoryFilesWithPath" });
  assert.equal(fallbackCalls[1]?.operation, "getRepositoryFilesWithPath");
  assert.equal(fallbackCalls.length, 2);
});

test("runs local Provisioning file operations with resource sync and safe folder handling", async (context) => {
  const temporaryRoot = await mkdtemp(join(tmpdir(), "grafana-typescript-local-files-"));
  const allowedRoot = join(temporaryRoot, "allowed");
  const repositoryPath = join(allowedRoot, "dashboards");
  const outsideFile = join(temporaryRoot, "secret.json");
  await mkdir(repositoryPath, { recursive: true });
  await writeFile(outsideFile, "outside repository");
  await symlink(outsideFile, join(repositoryPath, "linked.json"));
  context.after(() => rm(temporaryRoot, { recursive: true, force: true }));

  const { app, resources } = await createResourceApp(context, undefined, undefined, [allowedRoot]);
  const headers = { authorization: basic() };
  const base = `${root}/v1beta1/namespaces/default/repositories`;
  const localRepository = (name: string, syncEnabled: boolean) => ({
    apiVersion: `${group}/v1beta1`,
    kind: "Repository",
    metadata: { name },
    spec: {
      title: name,
      type: "local",
      local: { path: "dashboards" },
      workflows: ["write"],
      sync: { enabled: syncEnabled, target: "folder" },
    },
  });
  for (const repository of [localRepository("local-files", true), localRepository("local-offline", false)]) {
    const created = await app.inject({ method: "POST", url: base, headers, payload: repository });
    assert.equal(created.statusCode, 201, created.body);
  }

  const initialDocument = {
    apiVersion: "playlist.grafana.app/v1",
    kind: "Playlist",
    metadata: { name: "initial" },
    spec: { title: "Initial", interval: "5m", items: [] },
  };
  await writeFile(join(repositoryPath, "initial.json"), JSON.stringify(initialDocument));
  const initialRead = await app.inject({
    method: "GET",
    url: `${base}/local-files/files/initial.json`,
    headers,
  });
  assert.equal(initialRead.statusCode, 200, initialRead.body);
  assert.equal(initialRead.json().resource.type.resource, "playlists");
  assert.equal(initialRead.json().resource.file.metadata.namespace, "default");

  const createdDocument = {
    apiVersion: "playlist.grafana.app/v1",
    kind: "Playlist",
    metadata: { name: "created" },
    spec: { title: "Created", interval: "5m", items: [] },
  };
  const created = await app.inject({
    method: "POST",
    url: `${base}/local-files/files/created.json`,
    headers,
    payload: createdDocument,
  });
  assert.equal(created.statusCode, 200, created.body);
  assert.equal(created.json().resource.action, "create");
  assert.equal(resources.get(playlistDefinition, "default", "created")?.spec.title, "Created");
  const savedFile = await readFile(join(repositoryPath, "created.json"), "utf8");
  assert.doesNotMatch(savedFile, /grafana\.app\/(managedBy|managerId|sourcePath)/);

  const updatedDocument = {
    ...createdDocument,
    spec: { ...createdDocument.spec, title: "Updated" },
  };
  const updated = await app.inject({
    method: "PUT",
    url: `${base}/local-files/files/created.json`,
    headers,
    payload: updatedDocument,
  });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.equal(resources.get(playlistDefinition, "default", "created")?.spec.title, "Updated");

  const yamlDocument = `apiVersion: playlist.grafana.app/v1\nkind: Playlist\nmetadata:\n  name: yaml-created\nspec:\n  title: YAML created\n  interval: 5m\n  items: []\n`;
  const yamlCreated = await app.inject({
    method: "POST",
    url: `${base}/local-files/files/yaml-created.yaml`,
    headers: { ...headers, "content-type": "application/yaml" },
    payload: yamlDocument,
  });
  assert.equal(yamlCreated.statusCode, 200, yamlCreated.body);
  assert.equal(resources.get(playlistDefinition, "default", "yaml-created")?.spec.title, "YAML created");

  const movedDocument = {
    ...updatedDocument,
    metadata: { name: "renamed" },
    spec: { ...updatedDocument.spec, title: "Renamed" },
  };
  const moved = await app.inject({
    method: "POST",
    url: `${base}/local-files/files/renamed.json?originalPath=created.json`,
    headers,
    payload: movedDocument,
  });
  assert.equal(moved.statusCode, 200, moved.body);
  assert.equal(moved.json().resource.action, "move");
  assert.equal(resources.get(playlistDefinition, "default", "created"), null);
  assert.equal(resources.get(playlistDefinition, "default", "renamed")?.spec.title, "Renamed");
  await assert.rejects(readFile(join(repositoryPath, "created.json")), { code: "ENOENT" });

  const deleted = await app.inject({
    method: "DELETE",
    url: `${base}/local-files/files/renamed.json`,
    headers,
  });
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.equal(resources.get(playlistDefinition, "default", "renamed"), null);
  await assert.rejects(readFile(join(repositoryPath, "renamed.json")), { code: "ENOENT" });

  const missingBody = await app.inject({
    method: "PUT",
    url: `${base}/local-files/files/initial.json`,
    headers,
  });
  assert.equal(missingBody.statusCode, 400, missingBody.body);

  const originalFile = await readFile(join(repositoryPath, "initial.json"), "utf8");
  const invalidUpdate = await app.inject({
    method: "PUT",
    url: `${base}/local-files/files/initial.json`,
    headers,
    payload: {
      ...initialDocument,
      spec: { ...initialDocument.spec, interval: 5 },
    },
  });
  assert.equal(invalidUpdate.statusCode, 422, invalidUpdate.body);
  assert.equal(await readFile(join(repositoryPath, "initial.json"), "utf8"), originalFile);

  resources.create(playlistDefinition, "default", {
    apiVersion: "playlist.grafana.app/v1",
    kind: "Playlist",
    metadata: {
      name: "other-owned",
      annotations: { "grafana.app/managedBy": "repo", "grafana.app/managerId": "another-repository" },
    },
    spec: { title: "Other owner", interval: "5m", items: [] },
  });
  const conflictingCreate = await app.inject({
    method: "POST",
    url: `${base}/local-files/files/other-owned.json`,
    headers,
    payload: {
      ...createdDocument,
      metadata: { name: "other-owned" },
    },
  });
  assert.equal(conflictingCreate.statusCode, 403, conflictingCreate.body);
  await assert.rejects(readFile(join(repositoryPath, "other-owned.json")), { code: "ENOENT" });

  const invalidPath = await app.inject({
    method: "POST",
    url: `${base}/local-files/files/%2E%2E%2Fescape.json`,
    headers,
    payload: createdDocument,
  });
  assert.equal(invalidPath.statusCode, 400, invalidPath.body);
  const symlinkRead = await app.inject({
    method: "GET",
    url: `${base}/local-files/files/linked.json`,
    headers,
  });
  assert.equal(symlinkRead.statusCode, 400, symlinkRead.body);
  const symlinkWrite = await app.inject({
    method: "PUT",
    url: `${base}/local-files/files/linked.json`,
    headers,
    payload: createdDocument,
  });
  assert.equal(symlinkWrite.statusCode, 400, symlinkWrite.body);
  assert.equal(await readFile(outsideFile, "utf8"), "outside repository");

  const offlineDocument = {
    ...createdDocument,
    metadata: { name: "offline" },
  };
  const offline = await app.inject({
    method: "POST",
    url: `${base}/local-offline/files/offline.json`,
    headers,
    payload: offlineDocument,
  });
  assert.equal(offline.statusCode, 200, offline.body);
  assert.equal(resources.get(playlistDefinition, "default", "offline"), null);
  assert.equal(await readFile(join(repositoryPath, "offline.json"), "utf8").then((value) => value.length > 0), true);

  const foldersBefore = resources.count("folder.grafana.app", "folders", "default");
  const directory = await app.inject({
    method: "POST",
    url: `${base}/local-files/files/teams/`,
    headers,
  });
  assert.equal(directory.statusCode, 200, directory.body);
  assert.equal(directory.json().resource.type.resource, "folders");
  assert.equal(resources.count("folder.grafana.app", "folders", "default"), foldersBefore + 1);
  const folderUid = directory.json().resource.file.metadata.name;
  const folderUpdated = await app.inject({
    method: "PUT",
    url: `${base}/local-files/files/teams/`,
    headers,
    payload: {
      apiVersion: "folder.grafana.app/v1",
      kind: "Folder",
      metadata: { name: folderUid },
      spec: { title: "Engineering" },
    },
  });
  assert.equal(folderUpdated.statusCode, 200, folderUpdated.body);
  const folderRead = await app.inject({
    method: "GET",
    url: `/apis/folder.grafana.app/v1/namespaces/default/folders/${folderUid}`,
    headers,
  });
  assert.equal(folderRead.statusCode, 200, folderRead.body);
  assert.equal(folderRead.json().spec.title, "Engineering");
  const nestedDirectory = await app.inject({
    method: "POST",
    url: `${base}/local-files/files/teams/sub/`,
    headers,
  });
  assert.equal(nestedDirectory.statusCode, 200, nestedDirectory.body);
  const nestedFolderUid = nestedDirectory.json().resource.file.metadata.name;
  const nestedFolderRead = await app.inject({
    method: "GET",
    url: `/apis/folder.grafana.app/v1/namespaces/default/folders/${nestedFolderUid}`,
    headers,
  });
  assert.equal(nestedFolderRead.statusCode, 200, nestedFolderRead.body);
  assert.equal(nestedFolderRead.json().metadata.annotations["grafana.app/folder"], folderUid);
  const directoryDelete = await app.inject({
    method: "DELETE",
    url: `${base}/local-files/files/teams/`,
    headers,
  });
  assert.equal(directoryDelete.statusCode, 405, directoryDelete.body);
  const directoryMove = await app.inject({
    method: "POST",
    url: `${base}/local-files/files/other/teams/?originalPath=teams/`,
    headers,
  });
  assert.equal(directoryMove.statusCode, 405, directoryMove.body);
});

test("preserves existing implicit folders, syncs path identities, and enforces their permissions", async (context) => {
  const temporaryRoot = await mkdtemp(join(tmpdir(), "grafana-typescript-implicit-folders-"));
  const allowedRoot = join(temporaryRoot, "allowed");
  const repositoryPath = join(allowedRoot, "dashboards");
  await mkdir(join(repositoryPath, "teams", "sub"), { recursive: true });
  await mkdir(join(repositoryPath, "restricted"), { recursive: true });
  context.after(() => rm(temporaryRoot, { recursive: true, force: true }));

  const { app, users, resources } = await createResourceApp(context, undefined, undefined, [allowedRoot]);
  const adminHeaders = { authorization: basic() };
  const viewer = await users.createUser({
    login: "folder-viewer",
    email: "folder-viewer@example.test",
    password: "folder-viewer-password",
    organizationId: 1,
    name: "Folder Viewer",
    role: "Viewer",
  });
  assert.ok(viewer);
  const viewerHeaders = { authorization: basic("folder-viewer", "folder-viewer-password") };
  const repositories = `${root}/v1beta1/namespaces/default/repositories`;
  const createdRepository = await app.inject({
    method: "POST",
    url: repositories,
    headers: adminHeaders,
    payload: {
      apiVersion: `${group}/v1beta1`,
      kind: "Repository",
      metadata: { name: "implicit-folders" },
      spec: {
        title: "Implicit folders",
        type: "local",
        local: { path: "dashboards" },
        workflows: ["write"],
        sync: { enabled: true, target: "folder" },
      },
    },
  });
  assert.equal(createdRepository.statusCode, 201, createdRepository.body);

  const dashboardDocument = (name: string) => ({
    apiVersion: "dashboard.grafana.app/v2",
    kind: "Dashboard",
    metadata: { name },
    spec: {
      title: name,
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
  });
  const createdFile = await app.inject({
    method: "POST",
    url: `${repositories}/implicit-folders/files/teams/example.json`,
    headers: adminHeaders,
    payload: dashboardDocument("implicit-folder-dashboard"),
  });
  assert.equal(createdFile.statusCode, 200, createdFile.body);
  assert.equal(
    resources.get(dashboardDefinition, "default", "implicit-folder-dashboard")?.metadata.annotations["grafana.app/folder"],
    "teams-3t9xqg9khdapja7sftmx1ebzh4mp1wstom",
  );
  const implicitFolder = resources.get(folderDefinition, "default", "teams-3t9xqg9khdapja7sftmx1ebzh4mp1wstom");
  assert.equal(implicitFolder?.spec.title, "teams");
  await assert.rejects(readFile(join(repositoryPath, "teams", "_folder.json")), { code: "ENOENT" });

  const nestedFile = await app.inject({
    method: "POST",
    url: `${repositories}/implicit-folders/files/teams/sub/nested.json`,
    headers: adminHeaders,
    payload: dashboardDocument("implicit-nested-dashboard"),
  });
  assert.equal(nestedFile.statusCode, 200, nestedFile.body);
  const nestedFolder = resources.get(folderDefinition, "default", "sub-dzwnawblhtjo6s03-8d5maix-xix1kbhhqcg");
  assert.equal(nestedFolder?.metadata.annotations["grafana.app/folder"], "teams-3t9xqg9khdapja7sftmx1ebzh4mp1wstom");
  assert.equal(
    resources.get(dashboardDefinition, "default", "implicit-nested-dashboard")?.metadata.annotations["grafana.app/folder"],
    "sub-dzwnawblhtjo6s03-8d5maix-xix1kbhhqcg",
  );
  await assert.rejects(readFile(join(repositoryPath, "teams", "sub", "_folder.json")), { code: "ENOENT" });

  const deniedFolder = await app.inject({
    method: "POST",
    url: `${repositories}/implicit-folders/files/restricted/new-folder/`,
    headers: viewerHeaders,
  });
  assert.equal(deniedFolder.statusCode, 403, deniedFolder.body);
  await assert.rejects(readFile(join(repositoryPath, "restricted", "_folder.json")), { code: "ENOENT" });
  await assert.rejects(readFile(join(repositoryPath, "restricted", "new-folder", "_folder.json")), { code: "ENOENT" });
});

test("enforces local Provisioning file-size limits on reads, writes, and serialized files", async (context) => {
  const temporaryRoot = await mkdtemp(join(tmpdir(), "grafana-typescript-local-file-limits-"));
  const allowedRoot = join(temporaryRoot, "allowed");
  const repositoryPath = join(allowedRoot, "dashboards");
  await mkdir(repositoryPath, { recursive: true });
  context.after(() => rm(temporaryRoot, { recursive: true, force: true }));

  const limitBytes = 512;
  const { app } = await createResourceApp(context, undefined, undefined, [allowedRoot], limitBytes);
  const headers = { authorization: basic() };
  const repositories = `${root}/v1beta1/namespaces/default/repositories`;
  const createdRepository = await app.inject({
    method: "POST",
    url: repositories,
    headers,
    payload: {
      apiVersion: `${group}/v1beta1`,
      kind: "Repository",
      metadata: { name: "size-limited" },
      spec: {
        title: "Size limited",
        type: "local",
        local: { path: "dashboards" },
        workflows: ["write"],
        sync: { enabled: false, target: "folder" },
      },
    },
  });
  assert.equal(createdRepository.statusCode, 201, createdRepository.body);

  const makeDocument = (title: string) => ({
    apiVersion: "playlist.grafana.app/v1",
    kind: "Playlist",
    metadata: { name: "bounded" },
    spec: { title, interval: "5m", items: [] },
  });
  const serializedLength = (document: Record<string, unknown>) => Buffer.byteLength(`${JSON.stringify(document, null, 2)}\n`);
  const boundaryDocument = Array.from({ length: limitBytes }, (_, index) => makeDocument("x".repeat(index)))
    .find((document) => serializedLength(document) === limitBytes);
  assert.ok(boundaryDocument);
  const boundaryPayload = JSON.stringify(boundaryDocument);
  assert.ok(Buffer.byteLength(boundaryPayload) <= limitBytes);
  const boundaryWrite = await app.inject({
    method: "POST",
    url: `${repositories}/size-limited/files/bounded.json`,
    headers: { ...headers, "content-type": "application/yaml" },
    payload: boundaryPayload,
  });
  assert.equal(boundaryWrite.statusCode, 200, boundaryWrite.body);
  assert.equal((await readFile(join(repositoryPath, "bounded.json"))).byteLength, limitBytes);
  const boundaryRead = await app.inject({
    method: "GET",
    url: `${repositories}/size-limited/files/bounded.json`,
    headers,
  });
  assert.equal(boundaryRead.statusCode, 200, boundaryRead.body);

  const serializedOversizeDocument = makeDocument(`${"x".repeat((boundaryDocument.spec.title as string).length + 1)}`);
  const serializedOversizePayload = JSON.stringify(serializedOversizeDocument);
  assert.ok(Buffer.byteLength(serializedOversizePayload) <= limitBytes);
  const serializedOversizeWrite = await app.inject({
    method: "POST",
    url: `${repositories}/size-limited/files/serialized-oversize.json`,
    headers: { ...headers, "content-type": "application/yaml" },
    payload: serializedOversizePayload,
  });
  assert.equal(serializedOversizeWrite.statusCode, 413, serializedOversizeWrite.body);
  await assert.rejects(readFile(join(repositoryPath, "serialized-oversize.json")), { code: "ENOENT" });

  const bodyOversize = await app.inject({
    method: "POST",
    url: `${repositories}/size-limited/files/body-oversize.yaml`,
    headers: { ...headers, "content-type": "application/yaml" },
    payload: "x".repeat(limitBytes + 1),
  });
  assert.equal(bodyOversize.statusCode, 413, bodyOversize.body);

  await writeFile(join(repositoryPath, "file-oversize.json"), "x".repeat(limitBytes + 1));
  const fileOversizeRead = await app.inject({
    method: "GET",
    url: `${repositories}/size-limited/files/file-oversize.json`,
    headers,
  });
  assert.equal(fileOversizeRead.statusCode, 413, fileOversizeRead.body);
  const fileOversizeDelete = await app.inject({
    method: "DELETE",
    url: `${repositories}/size-limited/files/file-oversize.json`,
    headers,
  });
  assert.equal(fileOversizeDelete.statusCode, 413, fileOversizeDelete.body);
});

test("converts classic dashboard files and retains their legacy dashboard data", async (context) => {
  const temporaryRoot = await mkdtemp(join(tmpdir(), "grafana-typescript-classic-provisioning-"));
  const allowedRoot = join(temporaryRoot, "allowed");
  const repositoryPath = join(allowedRoot, "dashboards");
  await mkdir(repositoryPath, { recursive: true });
  context.after(() => rm(temporaryRoot, { recursive: true, force: true }));

  const { app } = await createResourceApp(context, undefined, undefined, [allowedRoot]);
  const headers = { authorization: basic() };
  const repositories = `${root}/v1beta1/namespaces/default/repositories`;
  const createdRepository = await app.inject({
    method: "POST",
    url: repositories,
    headers,
    payload: {
      apiVersion: `${group}/v1beta1`,
      kind: "Repository",
      metadata: { name: "classic-files" },
      spec: {
        title: "Classic files",
        type: "local",
        local: { path: "dashboards" },
        workflows: ["write"],
        sync: { enabled: true, target: "folder" },
      },
    },
  });
  assert.equal(createdRepository.statusCode, 201, createdRepository.body);

  const classicDashboard = {
    uid: "classic-dashboard",
    title: "Classic dashboard",
    schemaVersion: 42,
    tags: ["operations"],
    panels: [{ id: 1, type: "timeseries", title: "Requests", gridPos: { x: 0, y: 0, w: 12, h: 8 } }],
  };
  await writeFile(join(repositoryPath, "existing.json"), JSON.stringify(classicDashboard));
  const classicRead = await app.inject({
    method: "GET",
    url: `${repositories}/classic-files/files/existing.json`,
    headers,
  });
  assert.equal(classicRead.statusCode, 200, classicRead.body);
  assert.equal(classicRead.json().resource.type.classic, "dashboard");
  assert.equal(classicRead.json().resource.type.version, "v0alpha1");
  assert.equal(classicRead.json().resource.file.apiVersion, "dashboard.grafana.app/v0alpha1");
  assert.equal(classicRead.json().resource.file.spec.title, "Classic dashboard");
  assert.equal(classicRead.json().resource.file.spec.tags[0], "operations");

  const createdDashboard = {
    ...classicDashboard,
    uid: "classic-created",
    title: "Created from classic JSON",
  };
  const classicCreate = await app.inject({
    method: "POST",
    url: `${repositories}/classic-files/files/classic-created.json`,
    headers: { ...headers, "content-type": "application/yaml" },
    payload: JSON.stringify(createdDashboard),
  });
  assert.equal(classicCreate.statusCode, 200, classicCreate.body);
  assert.equal(classicCreate.json().resource.type.classic, "dashboard");
  assert.equal(classicCreate.json().resource.action, "create");
  const persistedDashboard = JSON.parse(await readFile(join(repositoryPath, "classic-created.json"), "utf8")) as Record<string, unknown>;
  assert.equal(persistedDashboard.apiVersion, "dashboard.grafana.app/v0alpha1");
  assert.equal(persistedDashboard.kind, "Dashboard");
  assert.equal(persistedDashboard.spec.title, "Created from classic JSON");

  const storedDashboard = await app.inject({
    method: "GET",
    url: "/apis/dashboard.grafana.app/v2/namespaces/default/dashboards/classic-created",
    headers,
  });
  assert.equal(storedDashboard.statusCode, 200, storedDashboard.body);
  assert.equal(storedDashboard.json().spec.title, "Created from classic JSON");
  const legacyDashboard = await app.inject({
    method: "GET",
    url: "/api/dashboards/uid/classic-created",
    headers,
  });
  assert.equal(legacyDashboard.statusCode, 200, legacyDashboard.body);
  assert.equal(legacyDashboard.json().dashboard.title, "Created from classic JSON");
  assert.equal(legacyDashboard.json().dashboard.panels[0].title, "Requests");

  const updatedDashboard = { ...createdDashboard, title: "Updated classic dashboard" };
  const classicUpdate = await app.inject({
    method: "PUT",
    url: `${repositories}/classic-files/files/classic-created.json`,
    headers: { ...headers, "content-type": "application/yaml" },
    payload: JSON.stringify(updatedDashboard),
  });
  assert.equal(classicUpdate.statusCode, 200, classicUpdate.body);
  assert.equal(classicUpdate.json().resource.type.classic, "dashboard");
  const updatedLegacyDashboard = await app.inject({
    method: "GET",
    url: "/api/dashboards/uid/classic-created",
    headers,
  });
  assert.equal(updatedLegacyDashboard.statusCode, 200, updatedLegacyDashboard.body);
  assert.equal(updatedLegacyDashboard.json().dashboard.title, "Updated classic dashboard");

  const moved = await app.inject({
    method: "POST",
    url: `${repositories}/classic-files/files/moved/classic-created.json?originalPath=classic-created.json`,
    headers,
  });
  assert.equal(moved.statusCode, 200, moved.body);
  assert.equal(moved.json().resource.type.classic, "dashboard");
  assert.equal(moved.json().resource.action, "move");
  await assert.rejects(readFile(join(repositoryPath, "classic-created.json")), { code: "ENOENT" });
  const movedLegacyDashboard = await app.inject({
    method: "GET",
    url: "/api/dashboards/uid/classic-created",
    headers,
  });
  assert.equal(movedLegacyDashboard.statusCode, 200, movedLegacyDashboard.body);
  assert.equal(movedLegacyDashboard.json().dashboard.title, "Updated classic dashboard");
  const deleted = await app.inject({
    method: "DELETE",
    url: `${repositories}/classic-files/files/moved/classic-created.json`,
    headers,
  });
  assert.equal(deleted.statusCode, 200, deleted.body);
  const missingLegacyDashboard = await app.inject({
    method: "GET",
    url: "/api/dashboards/uid/classic-created",
    headers,
  });
  assert.equal(missingLegacyDashboard.statusCode, 404, missingLegacyDashboard.body);
});
