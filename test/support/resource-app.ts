import type { FastifyServerOptions } from "fastify";

import { createGrafanaApp } from "../../src/app.js";
import type { GrafanaConfig } from "../../src/config.js";
import { SqliteDatabase } from "../../src/database/sqlite-database.js";
import { DataSourceStore } from "../../src/datasources/store.js";
import { ServiceAccountStore } from "../../src/identity/service-account-store.js";
import { TeamStore } from "../../src/identity/team-store.js";
import { UserStore } from "../../src/identity/user-store.js";
import { ResourceStore } from "../../src/resources/resource-store.js";

interface TestContext {
  after(callback: () => void | Promise<void>): void;
}

interface ResourceAppOptions {
  localRepositoryPaths?: string[];
  logger?: NonNullable<FastifyServerOptions["logger"]>;
  search?: GrafanaConfig["search"];
}

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** Starts an app with every store in memory. `call` signs in as one of the users that `addUser` created, or as `admin`. */
export async function createResourceApp(context: TestContext, options: ResourceAppOptions = {}) {
  const config: GrafanaConfig = {
    server: { host: "127.0.0.1", port: 0 },
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "resource-test" },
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
    ...(options.search ? { search: options.search } : {}),
    ...(options.localRepositoryPaths
      ? { provisioning: { localRepositoryPaths: options.localRepositoryPaths, maxFileSizeBytes: 5 * 1024 * 1024 } }
      : {}),
  };
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const serviceAccounts = new ServiceAccountStore(database);
  const teams = new TeamStore(database);
  const resources = new ResourceStore(database);
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({
    config,
    database,
    userStore: users,
    serviceAccountStore: serviceAccounts,
    teamStore: teams,
    resourceStore: resources,
    dataSourceStore: new DataSourceStore(database),
    ...(options.logger ? { logger: options.logger } : {}),
  });
  context.after(() => app.close());

  const sessions = new Map([["admin", users.createSession(1, 60 * 60 * 1_000)]]);
  const addUser = async (login: string, role: "Viewer" | "Editor" | "Admin") => {
    const user = await users.createUser({
      login,
      email: `${login}@example.test`,
      password: "test-password",
      organizationId: 1,
      role,
    });
    sessions.set(login, users.createSession(user.id, 60 * 60 * 1_000));
    return user;
  };
  const call = (login: string, method: Method, url: string, payload?: object | string, headers: Record<string, string> = {}) =>
    app.inject({
      method,
      url,
      headers: { cookie: `grafana_session=${sessions.get(login)}`, ...headers },
      ...(payload === undefined ? {} : { payload }),
    });
  return { app, database, users, teams, resources, serviceAccounts, addUser, call };
}

export function dashboardResource(name: string, folder?: string, title = name) {
  return {
    apiVersion: "dashboard.grafana.app/v2",
    kind: "Dashboard",
    metadata: { name, annotations: folder ? { "grafana.app/folder": folder } : {} },
    spec: {
      title,
      annotations: [],
      cursorSync: "Off",
      elements: {},
      layout: { kind: "GridLayout", spec: { items: [] } },
      links: [],
      preload: false,
      tags: ["operational"],
      timeSettings: { from: "now-6h", to: "now" },
      variables: [],
    },
  };
}

export function folderResource(name: string, parent?: string) {
  return {
    apiVersion: "folder.grafana.app/v1",
    kind: "Folder",
    metadata: { name, annotations: parent ? { "grafana.app/folder": parent } : {} },
    spec: { title: name },
  };
}
