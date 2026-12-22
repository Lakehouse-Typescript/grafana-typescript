import assert from "node:assert/strict";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import type { HealthDatabase } from "../src/database/database.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { UserStore } from "../src/identity/user-store.js";

function createConfig(): GrafanaConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "0123456789abcdef" },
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

test("returns database status and build identity", async (context) => {
  const app = createGrafanaApp({
    config: createConfig(),
    database: { ping() {} },
  });
  context.after(() => app.close());

  const response = await app.inject({ method: "GET", url: "/api/health" });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), {
    database: "ok",
    version: "13.4.0-pre",
    commit: "0123456789abcdef",
  });
});

test("returns an enterprise build commit when configured", async (context) => {
  const config = createConfig();
  config.build.enterpriseCommit = "fedcba9876543210";
  const app = createGrafanaApp({ config, database: { ping() {} } });
  context.after(() => app.close());

  const response = await app.inject({ method: "GET", url: "/api/health" });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), {
    database: "ok",
    version: "13.4.0-pre",
    commit: "0123456789abcdef",
    enterpriseCommit: "fedcba9876543210",
  });
});

test("hides build identity when anonymous version details are hidden", async (context) => {
  const config = createConfig();
  config.anonymous.hideVersion = true;
  const app = createGrafanaApp({ config, database: { ping() {} } });
  context.after(() => app.close());

  const response = await app.inject({ method: "GET", url: "/api/health" });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { database: "ok" });
});

test("shows build identity to an authenticated user when anonymous details are hidden", async (context) => {
  const config = createConfig();
  config.anonymous.hideVersion = true;
  const database = new SqliteDatabase(":memory:");
  const userStore = new UserStore(database);
  await userStore.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({ config, database, userStore });
  context.after(() => app.close());

  const response = await app.inject({
    method: "GET",
    url: "/api/health",
    headers: { authorization: `Basic ${Buffer.from("admin:admin").toString("base64")}` },
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), {
    database: "ok",
    version: "13.4.0-pre",
    commit: "0123456789abcdef",
  });
});

test("returns 503 when the database probe fails", async (context) => {
  const database: HealthDatabase = {
    ping() {
      throw new Error("database unavailable");
    },
  };
  const config = createConfig();
  config.anonymous.hideVersion = true;
  const app = createGrafanaApp({ config, database });
  context.after(() => app.close());

  const response = await app.inject({ method: "GET", url: "/api/health" });

  assert.equal(response.statusCode, 503);
  assert.deepEqual(response.json(), { database: "failing" });
});

test("closes its database when the application closes", async () => {
  let closeCalls = 0;
  const app = createGrafanaApp({
    config: createConfig(),
    database: {
      ping() {},
      close() {
        closeCalls += 1;
      },
    },
  });

  await app.close();
  assert.equal(closeCalls, 1);
});
