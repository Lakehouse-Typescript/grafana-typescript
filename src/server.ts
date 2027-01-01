import { listenMetrics } from "./metrics.js";
import { createGrafanaApp, type GrafanaAppOptions } from "./app.js";
import { loadConfig, type GrafanaConfig } from "./config.js";
import { SqliteDatabase } from "./database/sqlite-database.js";
import { UserStore } from "./identity/user-store.js";
import { TeamStore } from "./identity/team-store.js";
import { ServiceAccountStore } from "./identity/service-account-store.js";
import { DataSourceStore } from "./datasources/store.js";
import { ResourceStore } from "./resources/resource-store.js";

export async function startGrafanaServer(
  config: GrafanaConfig = loadConfig(),
  plugins: Pick<GrafanaAppOptions, "dataSourceQueryRegistry" | "dataSourcePluginRegistry"> = {},
) {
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
      ...plugins,
      config,
      database,
      userStore: users,
      serviceAccountStore: serviceAccounts,
      resourceStore: resources,
      teamStore: teams,
      dataSourceStore: dataSources,
      logger: { level: "error", stream: process.stderr },
    });
    const metricsPort = config.server.metricsPort === undefined ? undefined : await listenMetrics(app, config.server.metricsPort);
    await app.listen({ host: config.server.host, port: config.server.port });
    return Object.assign(app, { metricsPort });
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
