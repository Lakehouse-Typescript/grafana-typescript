#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

import { createGrafanaApp } from "./app.js";
import { loadConfig, type GrafanaConfig } from "./config.js";
import { SqliteDatabase } from "./database/sqlite-database.js";
import { UserStore } from "./identity/user-store.js";
import { TeamStore } from "./identity/team-store.js";
import { ServiceAccountStore } from "./identity/service-account-store.js";
import { DataSourceStore } from "./datasources/store.js";
import { ResourceStore } from "./resources/resource-store.js";

export async function startGrafanaServer(config: GrafanaConfig = loadConfig()) {
  const database = new SqliteDatabase(config.database.path);
  let app: ReturnType<typeof createGrafanaApp> | undefined;
  try {
    const users = new UserStore(database);
    const teams = new TeamStore(database);
    const serviceAccounts = new ServiceAccountStore(database);
    const resources = new ResourceStore(database, config.security.encryptionKey);
    const dataSources = new DataSourceStore(database, config.security.encryptionKey);
    await users.ensureInitialAdmin(config.security);
    app = createGrafanaApp({
      config,
      database,
      userStore: users,
      serviceAccountStore: serviceAccounts,
      resourceStore: resources,
      teamStore: teams,
      dataSourceStore: dataSources,
    });
    await app.listen({ host: config.server.host, port: config.server.port });
    return app;
  } catch (error) {
    try {
      await app?.close();
    } catch {
      // Keep the startup failure as the reported error.
    }
    try {
      database.close();
    } catch {
      // Keep the startup failure as the reported error.
    }
    throw error;
  }
}

async function run(): Promise<void> {
  const app = await startGrafanaServer();
  let closing = false;

  const close = (): void => {
    if (closing) {
      return;
    }

    closing = true;
    void app.close().catch((error: unknown) => {
      console.error("Grafana TypeScript shutdown failed", error);
      process.exitCode = 1;
    });
  };

  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  const address = app.server.address();
  const listeningAddress =
    typeof address === "string"
      ? address
      : address
        ? `http://${address.address}:${address.port}`
        : "an active server socket";
  console.info(`Grafana TypeScript listening on ${listeningAddress}`);
}

const invokedPath = process.argv[1];
if (invokedPath && import.meta.url === pathToFileURL(resolve(invokedPath)).href) {
  void run().catch((error: unknown) => {
    console.error("Grafana TypeScript failed to start", error);
    process.exitCode = 1;
  });
}
