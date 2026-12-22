import assert from "node:assert/strict";
import test from "node:test";

import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { UserStore, UserStoreError } from "../src/identity/user-store.js";

test("creates Grafana's initial organization and administrator once", async () => {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const initialAdmin = {
    disableInitialAdminCreation: false,
    adminUser: "admin",
    adminPassword: "admin",
    adminEmail: "admin@localhost",
  };

  await users.ensureInitialAdmin(initialAdmin);
  await users.ensureInitialAdmin({ ...initialAdmin, adminPassword: "updated-password" });

  const admin = users.getByLogin("ADMIN");
  assert.ok(admin);
  assert.equal(admin.login, "admin");
  assert.equal(admin.email, "admin@localhost");
  assert.equal(admin.name, "");
  assert.equal(admin.organizationId, 1);
  assert.equal(admin.organizationRole, "Admin");
  assert.equal(admin.serverAdmin, true);
  assert.equal(admin.disabled, false);
  assert.equal(users.hasOrganization(1), true);
  assert.equal(users.hasOrganization(2), false);
  assert.ok(admin.uid.startsWith("u"));
  assert.equal(await users.authenticate("admin", "admin") !== null, true);
  assert.equal(await users.authenticate("admin", "updated-password"), null);

  const passwordHash = database.get<{ password_hash: string }>(
    "SELECT password_hash FROM grafana_user WHERE id = ?",
    admin.id,
  )?.password_hash;
  assert.ok(passwordHash);
  assert.notEqual(passwordHash, "admin");

  database.close();
});

test("can disable initial administrator creation", async () => {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);

  await users.ensureInitialAdmin({
    disableInitialAdminCreation: true,
    adminUser: "admin",
    adminPassword: "admin",
    adminEmail: "admin@localhost",
  });

  assert.equal(database.get<{ count: number }>("SELECT COUNT(*) AS count FROM grafana_user")?.count, 0);
  database.close();
});

test("creates users with their organization role and rejects duplicate logins", async () => {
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

  const editor = await users.createUser({
    login: "editor",
    email: "editor@example.test",
    password: "editor-password",
    organizationId: admin.organizationId,
    role: "Editor",
  });

  assert.equal(editor.organizationRole, "Editor");
  assert.equal(editor.serverAdmin, false);
  assert.equal(await users.authenticate("editor", "editor-password") !== null, true);
  await assert.rejects(
    users.createUser({
      login: "EDITOR",
      email: "another@example.test",
      password: "another-password",
      organizationId: admin.organizationId,
    }),
    (error: unknown) => error instanceof UserStoreError && error.statusCode === 412,
  );
  assert.equal(database.get<{ count: number }>("SELECT COUNT(*) AS count FROM grafana_user")?.count, 2);

  database.close();
});

test("does not authenticate disabled users", async () => {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  await users.ensureInitialAdmin({
    disableInitialAdminCreation: false,
    adminUser: "admin",
    adminPassword: "admin",
    adminEmail: "admin@localhost",
  });
  database.run("UPDATE grafana_user SET disabled = 1 WHERE login = ?", "admin");

  assert.equal(await users.authenticate("admin", "admin"), null);
  database.close();
});

test("migrates persisted browser sessions to user-session records", () => {
  const database = new SqliteDatabase(":memory:");
  database.exec(`
    CREATE TABLE grafana_schema_migration (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
    INSERT INTO grafana_schema_migration (version, applied_at) VALUES
      (1, '2026-01-01T00:00:00.000Z'),
      (2, '2026-01-01T00:00:00.000Z'),
      (3, '2026-01-01T00:00:00.000Z');
    CREATE TABLE grafana_org (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL COLLATE NOCASE UNIQUE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE grafana_user (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uid TEXT NOT NULL UNIQUE,
      login TEXT NOT NULL COLLATE NOCASE UNIQUE,
      email TEXT NOT NULL COLLATE NOCASE UNIQUE,
      name TEXT NOT NULL DEFAULT '',
      password_hash TEXT NOT NULL,
      server_admin INTEGER NOT NULL DEFAULT 0,
      disabled INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_seen_at INTEGER,
      theme TEXT NOT NULL DEFAULT 'light',
      active_organization_id INTEGER
    );
    CREATE TABLE grafana_org_user (
      organization_id INTEGER NOT NULL REFERENCES grafana_org(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES grafana_user(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (organization_id, user_id)
    );
    CREATE TABLE grafana_session (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES grafana_user(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX grafana_session_user_id_idx ON grafana_session(user_id);
    INSERT INTO grafana_org (id, name, created_at, updated_at)
      VALUES (1, 'Main Org.', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    INSERT INTO grafana_user
      (id, uid, login, email, name, password_hash, server_admin, disabled, created_at, updated_at, active_organization_id)
      VALUES (1, 'u-old-user', 'old-user', 'old@example.test', 'Old user', 'hash', 0, 0,
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1);
    INSERT INTO grafana_org_user (organization_id, user_id, role, created_at, updated_at)
      VALUES (1, 1, 'Viewer', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    INSERT INTO grafana_session (token_hash, user_id, created_at, last_seen_at, expires_at)
      VALUES ('legacy-session-hash', 1, 1000, 2000, 9999999999999);
  `);

  const users = new UserStore(database);
  const existingSessions = users.listUserSessions(1);
  assert.equal(existingSessions.length, 1);
  assert.equal(existingSessions[0].id, 1);
  assert.equal(existingSessions[0].clientIp, "");
  assert.equal(existingSessions[0].userAgent, "");
  assert.equal(users.isEmailVerified(1), false);
  users.updateUserProfile(1, { emailVerified: true });
  assert.equal(users.isEmailVerified(1), true);
  assert.equal(database.get<{ version: number }>("SELECT MAX(version) AS version FROM grafana_schema_migration")?.version, 7);
  assert.deepEqual(users.getOrganization(1)?.address, {
    address1: "",
    address2: "",
    city: "",
    zipCode: "",
    state: "",
    country: "",
  });

  const token = users.createSession(1, 10_000, Date.now(), {
    clientIp: "127.0.0.1",
    userAgent: "Browser/1.0",
  });
  const sessionId = users.getSessionId(token);
  assert.ok(sessionId);
  assert.ok(sessionId > existingSessions[0].id);
  assert.equal(users.listUserSessions(1).length, 2);
  assert.equal(users.revokeUserSession(1, existingSessions[0].id), true);
  assert.deepEqual(users.listUserSessions(1).map((session) => session.id), [sessionId]);
  database.close();
});
