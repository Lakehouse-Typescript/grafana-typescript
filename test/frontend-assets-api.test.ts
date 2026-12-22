import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { UserStore } from "../src/identity/user-store.js";
import { pluginDefinition } from "../src/resources/plugins.js";
import { ResourceStore } from "../src/resources/resource-store.js";

function createConfig(): GrafanaConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "assets-test" },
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

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

test("serves authenticated frontend asset hashes for build and installed plugins", async (context) => {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const resources = new ResourceStore(database);
  const config = createConfig();
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({ config, database, userStore: users, resourceStore: resources });
  context.after(() => app.close());

  const anonymous = await app.inject({ method: "GET", url: "/api/frontend/assets" });
  assert.equal(anonymous.statusCode, 401);
  assert.equal(anonymous.headers["www-authenticate"], 'Basic realm="Grafana"');

  resources.create(pluginDefinition, "default", {
    apiVersion: "plugins.grafana.app/v0alpha1",
    kind: "Plugin",
    metadata: { name: "sample-panel" },
    spec: { id: "sample-panel", version: "1.2.0" },
  });

  const authorization = `Basic ${Buffer.from("admin:admin").toString("base64")}`;
  const response = await app.inject({
    method: "GET",
    url: "/api/frontend/assets",
    headers: { authorization },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json(), {
    version: sha256("13.4.0-preassets-test"),
    plugins: sha256("sample-panel@1.2.0"),
    flags: sha256(""),
    assets: sha256(""),
  });
});
