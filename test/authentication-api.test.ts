import assert from "node:assert/strict";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { UserStore } from "../src/identity/user-store.js";

function createConfig(): GrafanaConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "test" },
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

async function createAuthenticatedApp(context: { after(callback: () => void | Promise<void>): void }) {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const config = createConfig();
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({ config, database, userStore: users });
  context.after(() => app.close());
  return { app, database, users, config };
}

test("requires authentication and accepts Basic Auth for identity APIs", async (context) => {
  const { app } = await createAuthenticatedApp(context);

  const anonymousResponse = await app.inject({ method: "GET", url: "/api/login/ping" });
  assert.equal(anonymousResponse.statusCode, 401);
  assert.equal(anonymousResponse.headers["www-authenticate"], 'Basic realm="Grafana"');

  const authorization = `Basic ${Buffer.from("admin:admin").toString("base64")}`;
  const pingResponse = await app.inject({
    method: "GET",
    url: "/api/login/ping",
    headers: { authorization },
  });
  assert.equal(pingResponse.statusCode, 200);
  assert.deepEqual(pingResponse.json(), { message: "Logged in" });

  const userResponse = await app.inject({
    method: "GET",
    url: "/api/user",
    headers: { authorization },
  });
  assert.equal(userResponse.statusCode, 200);
  assert.deepEqual(userResponse.json(), {
    id: 1,
    uid: userResponse.json().uid,
    email: "admin@localhost",
    name: "",
    login: "admin",
    theme: "light",
    orgId: 1,
    isGrafanaAdmin: true,
    isDisabled: false,
    isExternal: false,
    authLabels: [],
    avatarUrl: "/avatar/46d229b033af06a191ff2267bca9ae56",
    createdAt: userResponse.json().createdAt,
    updatedAt: userResponse.json().updatedAt,
  });
  assert.equal(typeof userResponse.json().uid, "string");
});

test("accepts the login ping without a user session when anonymous access is enabled", async (context) => {
  const { app, config } = await createAuthenticatedApp(context);
  config.anonymous.enabled = true;

  const pingResponse = await app.inject({ method: "GET", url: "/api/login/ping" });
  assert.equal(pingResponse.statusCode, 200, pingResponse.body);
  assert.deepEqual(pingResponse.json(), { message: "Logged in" });
});

test("creates an HTTP-only browser session, rotates activity, and logs out", async (context) => {
  const { app, database } = await createAuthenticatedApp(context);

  const invalidLogin = await app.inject({
    method: "POST",
    url: "/login",
    payload: { user: "admin", password: "incorrect" },
  });
  assert.equal(invalidLogin.statusCode, 401);

  const login = await app.inject({
    method: "POST",
    url: "/login",
    payload: { user: "admin", password: "admin" },
  });
  assert.equal(login.statusCode, 200);
  assert.deepEqual(login.json(), { message: "Logged in", redirectUrl: "/" });
  const setCookie = login.headers["set-cookie"];
  assert.equal(typeof setCookie, "string");
  assert.match(setCookie as string, /grafana_session=.*HttpOnly/);
  assert.match(setCookie as string, /SameSite=Lax/);

  const cookie = (setCookie as string).split(";", 1)[0];
  const sessionToken = cookie.slice("grafana_session=".length);
  const sessionHash = database.get<{ token_hash: string }>("SELECT token_hash FROM grafana_session")?.token_hash;
  assert.ok(sessionHash);
  assert.notEqual(sessionHash, sessionToken);

  const ping = await app.inject({
    method: "GET",
    url: "/api/login/ping",
    headers: { cookie },
  });
  assert.equal(ping.statusCode, 200);

  const logout = await app.inject({
    method: "POST",
    url: "/logout",
    headers: { cookie },
  });
  assert.equal(logout.statusCode, 200);
  assert.deepEqual(logout.json(), { message: "Logged out" });

  const afterLogout = await app.inject({
    method: "GET",
    url: "/api/login/ping",
    headers: { cookie },
  });
  assert.equal(afterLogout.statusCode, 401);
});

test("rotates a browser session token in place while preserving its expiry", async (context) => {
  const { app, database } = await createAuthenticatedApp(context);
  const login = await app.inject({
    method: "POST",
    url: "/login",
    headers: { "user-agent": "Initial browser" },
    payload: { user: "admin", password: "admin" },
  });
  const originalCookie = (login.headers["set-cookie"] as string).split(";", 1)[0];
  assert.ok(originalCookie);

  const originalSession = database.get<{ id: number; created_at: number; expires_at: number }>(
    "SELECT id, created_at, expires_at FROM grafana_session",
  );
  assert.ok(originalSession);

  const rotation = await app.inject({
    method: "POST",
    url: "/api/user/auth-tokens/rotate",
    headers: { cookie: originalCookie, "user-agent": "Rotated browser" },
  });
  assert.equal(rotation.statusCode, 200);
  assert.deepEqual(rotation.json(), {});

  const replacementCookie = (rotation.headers["set-cookie"] as string).split(";", 1)[0];
  assert.ok(replacementCookie);
  assert.notEqual(replacementCookie, originalCookie);

  const rotatedSession = database.get<{
    id: number;
    created_at: number;
    expires_at: number;
    user_agent: string;
  }>("SELECT id, created_at, expires_at, user_agent FROM grafana_session");
  assert.deepEqual(rotatedSession, {
    ...originalSession,
    user_agent: "Rotated browser",
  });

  assert.equal(database.get<{ count: number }>("SELECT COUNT(*) AS count FROM grafana_session")?.count, 1);
  assert.equal((await app.inject({ method: "GET", url: "/api/login/ping", headers: { cookie: originalCookie } })).statusCode, 401);
  assert.equal((await app.inject({ method: "GET", url: "/api/login/ping", headers: { cookie: replacementCookie } })).statusCode, 200);
});

test("redirects after session rotation only to safe local paths", async (context) => {
  const { app } = await createAuthenticatedApp(context);
  const login = await app.inject({
    method: "POST",
    url: "/login",
    payload: { user: "admin", password: "admin" },
  });
  let cookie = (login.headers["set-cookie"] as string).split(";", 1)[0];
  assert.ok(cookie);

  for (const [target, expected] of [
    ["/dashboards?view=list", "/dashboards?view=list"],
    ["//example.com", "/"],
    ["https://example.com", "/"],
    ["/../admin", "/"],
  ]) {
    const response = await app.inject({
      method: "GET",
      url: `/user/auth-tokens/rotate?redirectTo=${encodeURIComponent(target)}`,
      headers: { cookie },
    });
    assert.equal(response.statusCode, 302);
    assert.equal(response.headers.location, expected);
    cookie = (response.headers["set-cookie"] as string).split(";", 1)[0];
    assert.ok(cookie);
  }

  const invalidSession = await app.inject({ method: "POST", url: "/api/user/auth-tokens/rotate" });
  assert.equal(invalidSession.statusCode, 401);
  assert.match(invalidSession.headers["set-cookie"] as string, /Expires=Thu, 01 Jan 1970/);

  const invalidRedirect = await app.inject({
    method: "GET",
    url: "/user/auth-tokens/rotate?redirectTo=%2Fdashboards",
    headers: { cookie: "grafana_session=invalid" },
  });
  assert.equal(invalidRedirect.statusCode, 302);
  assert.equal(invalidRedirect.headers.location, "/login");
  assert.match(invalidRedirect.headers["set-cookie"] as string, /Expires=Thu, 01 Jan 1970/);
});

test("supports disabled Basic Auth while preserving cookie sessions", async (context) => {
  const { app, config } = await createAuthenticatedApp(context);
  config.auth.basicAuthEnabled = false;

  const basicResponse = await app.inject({
    method: "GET",
    url: "/api/login/ping",
    headers: { authorization: `Basic ${Buffer.from("admin:admin").toString("base64")}` },
  });
  assert.equal(basicResponse.statusCode, 401);
  assert.equal(basicResponse.headers["www-authenticate"], undefined);

  const login = await app.inject({
    method: "POST",
    url: "/login",
    payload: { user: "admin", password: "admin" },
  });
  const cookie = (login.headers["set-cookie"] as string).split(";", 1)[0];
  const sessionResponse = await app.inject({
    method: "GET",
    url: "/api/login/ping",
    headers: { cookie },
  });
  assert.equal(sessionResponse.statusCode, 200);
});

test("expires sessions by maximum lifetime and inactivity", async () => {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  await users.ensureInitialAdmin({
    disableInitialAdminCreation: false,
    adminUser: "admin",
    adminPassword: "admin",
    adminEmail: "admin@localhost",
  });
  const admin = users.getByLogin("admin");
  assert.ok(admin);

  const lifetimeToken = users.createSession(admin.id, 10_000, 1_000);
  assert.equal(users.getSessionUser(lifetimeToken, 20_000, 10_999)?.login, "admin");
  assert.equal(users.getSessionUser(lifetimeToken, 20_000, 11_000), null);

  const inactivityToken = users.createSession(admin.id, 30_000, 20_000);
  assert.equal(users.getSessionUser(inactivityToken, 5_000, 25_000), null);

  const expiredRotationToken = users.createSession(admin.id, 10_000, 1_000);
  assert.equal(users.rotateSession(expiredRotationToken, 20_000, 11_000), null);

  const inactiveRotationToken = users.createSession(admin.id, 30_000, 20_000);
  assert.equal(users.rotateSession(inactiveRotationToken, 4_999, 25_000), null);
  database.close();
});
