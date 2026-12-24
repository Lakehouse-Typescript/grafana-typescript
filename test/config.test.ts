import assert from "node:assert/strict";
import test from "node:test";

import { loadConfig } from "../src/config.js";

test("loads Grafana-compatible development defaults", () => {
  const config = loadConfig({});

  assert.deepEqual(config.server, { host: "0.0.0.0", port: 3000 });
  assert.equal(config.rootUrl, undefined);
  assert.deepEqual(config.database, { path: "./data/grafana.db" });
  assert.deepEqual(config.build, { version: "13.4.0-pre", commit: "dev" });
  assert.deepEqual(config.anonymous, { enabled: false, hideVersion: false });
  assert.deepEqual(config.security, {
    disableInitialAdminCreation: false,
    allowOrganizationCreation: true,
    adminUser: "admin",
    adminPassword: "admin",
    adminEmail: "admin@localhost",
  });
  assert.deepEqual(config.auth, {
    basicAuthEnabled: true,
    disableLogin: false,
    disableLoginForm: false,
    disableBruteForceLoginProtection: false,
    loginCookieName: "grafana_session",
    secureCookie: false,
    sessionMaximumLifetimeMs: 30 * 24 * 60 * 60 * 1_000,
    sessionMaximumInactiveMs: 7 * 24 * 60 * 60 * 1_000,
  });
  assert.deepEqual(config.users, {
    allowSignUp: false,
    verifyEmailEnabled: false,
    autoAssignOrg: true,
    autoAssignOrgId: 1,
    hiddenUsers: [],
    inviteMaxLifetimeMs: 24 * 60 * 60 * 1_000,
    verificationEmailMaxLifetimeMs: 60 * 60 * 1_000,
  });
  assert.deepEqual(config.preferences?.defaults, {
    theme: "",
    timezone: "browser",
    weekStart: "browser",
    language: "",
    homeURL: "",
    homeDashboardUID: "",
  });
  assert.equal(config.search?.globalSearchEnabled, false);
  assert.equal(config.search?.globalHybridSearchEnabled, false);
  assert.equal(config.search?.alertingHybridSearchEnabled, false);
  assert.deepEqual(config.dashboards, { minRefreshInterval: "5s" });
  assert.equal(config.provisioning, undefined);
  assert.deepEqual(config.snapshots, { enabled: true, publicMode: false, kubernetesApiEnabled: false });
  assert.deepEqual(config.quotas, { legacyEnabled: false, overrides: {} });
  assert.equal(config.healthCacheMs, 5_000);
  assert.deepEqual(config.live, { maxConnections: 100, clientQueueMaxSize: 4_194_304 });
});

test("reads server, build, and anonymous version settings", () => {
  const config = loadConfig({
    GRAFANA_TYPESCRIPT_HOST: "127.0.0.1",
    GRAFANA_TYPESCRIPT_PORT: "43123",
    GRAFANA_TYPESCRIPT_DATABASE_PATH: ":memory:",
    GRAFANA_TYPESCRIPT_VERSION: "13.4.1",
    GRAFANA_TYPESCRIPT_COMMIT: "0123456789abcdef",
    GRAFANA_TYPESCRIPT_ROOT_URL: "https://grafana.example.test/grafana/",
    GRAFANA_TYPESCRIPT_ENTERPRISE_COMMIT: "fedcba9876543210",
    GRAFANA_TYPESCRIPT_HIDE_VERSION: "true",
    GRAFANA_TYPESCRIPT_ANONYMOUS_ENABLED: "true",
    GRAFANA_TYPESCRIPT_DISABLE_INITIAL_ADMIN_CREATION: "1",
    GRAFANA_TYPESCRIPT_ALLOW_ORG_CREATE: "false",
    GRAFANA_TYPESCRIPT_ADMIN_USER: "root",
    GRAFANA_TYPESCRIPT_ADMIN_PASSWORD: "secret",
    GRAFANA_TYPESCRIPT_ADMIN_EMAIL: "root@example.test",
    GRAFANA_TYPESCRIPT_SECRET_KEY: "test-secret-key-with-at-least-32-characters",
    GRAFANA_TYPESCRIPT_BASIC_AUTH_ENABLED: "false",
    GRAFANA_TYPESCRIPT_DISABLE_LOGIN: "true",
    GRAFANA_TYPESCRIPT_DISABLE_LOGIN_FORM: "1",
    GRAFANA_TYPESCRIPT_LOGIN_COOKIE_NAME: "test_session",
    GRAFANA_TYPESCRIPT_COOKIE_SECURE: "true",
    GRAFANA_TYPESCRIPT_ALLOW_SIGN_UP: "true",
    GRAFANA_TYPESCRIPT_VERIFY_EMAIL: "true",
    GRAFANA_TYPESCRIPT_AUTO_ASSIGN_ORG: "false",
    GRAFANA_TYPESCRIPT_AUTO_ASSIGN_ORG_ID: "7",
    GRAFANA_TYPESCRIPT_HIDDEN_USERS: "service-account, hidden_admin, service-account",
    GRAFANA_TYPESCRIPT_USER_INVITE_MAX_LIFETIME_DURATION: "1w",
    GRAFANA_TYPESCRIPT_VERIFICATION_EMAIL_MAX_LIFETIME_DURATION: "30m",
    GRAFANA_TYPESCRIPT_DEFAULT_THEME: "light",
    GRAFANA_TYPESCRIPT_DEFAULT_TIMEZONE: "Europe/Berlin",
    GRAFANA_TYPESCRIPT_DEFAULT_WEEK_START: "monday",
    GRAFANA_TYPESCRIPT_DEFAULT_LANGUAGE: "de-DE",
    GRAFANA_TYPESCRIPT_HOME_PAGE: "/dashboards/home",
    GRAFANA_TYPESCRIPT_DEFAULT_HOME_DASHBOARD_UID: "home",
    GRAFANA_TYPESCRIPT_DEFAULT_HOME_DASHBOARD_PATH: "/srv/grafana/home-dashboard.json",
    GRAFANA_TYPESCRIPT_DASHBOARDS_MIN_REFRESH_INTERVAL: "1s",
    GRAFANA_TYPESCRIPT_ENABLE_GLOBAL_SEARCH_API: "true",
    GRAFANA_TYPESCRIPT_ENABLE_GLOBAL_HYBRID_SEARCH_API: "true",
    GRAFANA_TYPESCRIPT_ENABLE_ALERTING_HYBRID_SEARCH: "true",
    GRAFANA_TYPESCRIPT_PROVISIONING_MAX_FILE_SIZE_BYTES: "8388608",
    GRAFANA_TYPESCRIPT_PROVISIONING_LOCAL_REPOSITORY_PATHS: JSON.stringify(["/srv/grafana/provisioning", "/opt/grafana/repos"]),
    GRAFANA_TYPESCRIPT_EXTERNAL_RULER_UID: "mimir-operator",
    GRAFANA_TYPESCRIPT_ALERT_HISTORY_LOKI_REMOTE_URL: "http://loki.example.test",
    GRAFANA_TYPESCRIPT_ALERT_HISTORY_LOKI_REMOTE_READ_URL: "https://loki-read.example.test/gateway",
    GRAFANA_TYPESCRIPT_ALERT_HISTORY_LOKI_TENANT_ID: "tenant-a",
    GRAFANA_TYPESCRIPT_ALERT_HISTORY_LOKI_BASIC_AUTH_USERNAME: "history-reader",
    GRAFANA_TYPESCRIPT_ALERT_HISTORY_LOKI_BASIC_AUTH_PASSWORD: "loki-secret",
    GRAFANA_TYPESCRIPT_ALERT_HISTORY_LOKI_MAX_QUERY_SIZE: "32768",
    GRAFANA_TYPESCRIPT_SNAPSHOTS_ENABLED: "false",
    GRAFANA_TYPESCRIPT_SNAPSHOT_PUBLIC_MODE: "true",
    GRAFANA_TYPESCRIPT_ENABLE_KUBERNETES_SNAPSHOTS: "1",
    GRAFANA_TYPESCRIPT_QUOTA_OVERRIDES: JSON.stringify({
      overrides: {
        default: { quotas: { "dashboard.grafana.app/dashboards": { limit: 1_500 } } },
      },
    }),
    GRAFANA_TYPESCRIPT_QUOTAS_ENABLED: "true",
    GRAFANA_TYPESCRIPT_LIVE_MAX_CONNECTIONS: "5",
    GRAFANA_TYPESCRIPT_LIVE_CLIENT_QUEUE_MAX_SIZE: "1048576",
  });

  assert.deepEqual(config.server, { host: "127.0.0.1", port: 43123 });
  assert.equal(config.rootUrl, "https://grafana.example.test/grafana/");
  assert.deepEqual(config.database, { path: ":memory:" });
  assert.deepEqual(config.build, {
    version: "13.4.1",
    commit: "0123456789abcdef",
    enterpriseCommit: "fedcba9876543210",
  });
  assert.deepEqual(config.anonymous, { enabled: true, hideVersion: true });
  assert.deepEqual(config.security, {
    disableInitialAdminCreation: true,
    allowOrganizationCreation: false,
    adminUser: "root",
    adminPassword: "secret",
    adminEmail: "root@example.test",
    encryptionKey: "test-secret-key-with-at-least-32-characters",
  });
  assert.deepEqual(config.auth, {
    basicAuthEnabled: false,
    disableLogin: true,
    disableLoginForm: true,
    disableBruteForceLoginProtection: false,
    loginCookieName: "test_session",
    secureCookie: true,
    sessionMaximumLifetimeMs: 30 * 24 * 60 * 60 * 1_000,
    sessionMaximumInactiveMs: 7 * 24 * 60 * 60 * 1_000,
  });
  assert.deepEqual(config.users, {
    allowSignUp: true,
    verifyEmailEnabled: true,
    autoAssignOrg: false,
    autoAssignOrgId: 7,
    hiddenUsers: ["service-account", "hidden_admin"],
    inviteMaxLifetimeMs: 7 * 24 * 60 * 60 * 1_000,
    verificationEmailMaxLifetimeMs: 30 * 60 * 1_000,
  });
  assert.deepEqual(config.preferences?.defaults, {
    theme: "light",
    timezone: "Europe/Berlin",
    weekStart: "monday",
    language: "de-DE",
    homeURL: "/dashboards/home",
    homeDashboardUID: "home",
  });
  assert.equal(config.search?.globalSearchEnabled, true);
  assert.equal(config.search?.globalHybridSearchEnabled, true);
  assert.equal(config.search?.alertingHybridSearchEnabled, true);
  assert.deepEqual(config.dashboards, {
    minRefreshInterval: "1s",
    defaultHomeDashboardPath: "/srv/grafana/home-dashboard.json",
  });
  assert.deepEqual(config.provisioning, {
    localRepositoryPaths: ["/srv/grafana/provisioning", "/opt/grafana/repos"],
    maxFileSizeBytes: 8_388_608,
  });
  assert.deepEqual(config.alerting, {
    externalRulerUid: "mimir-operator",
    stateHistoryLoki: {
      remoteUrl: "http://loki.example.test",
      remoteReadUrl: "https://loki-read.example.test/gateway",
      tenantId: "tenant-a",
      basicAuthUsername: "history-reader",
      basicAuthPassword: "loki-secret",
      maxQuerySize: 32_768,
    },
  });
  assert.deepEqual(config.snapshots, { enabled: false, publicMode: true, kubernetesApiEnabled: true });
  assert.deepEqual(config.quotas, {
    legacyEnabled: true,
    overrides: {
      default: { quotas: { "dashboard.grafana.app/dashboards": { limit: 1_500 } } },
    },
  });
  assert.deepEqual(config.live, { maxConnections: 5, clientQueueMaxSize: 1_048_576 });
});

test("rejects invalid ports", () => {
  assert.throws(() => loadConfig({ GRAFANA_TYPESCRIPT_PORT: "70000" }), /integer from 0 to 65535/);
  assert.throws(() => loadConfig({ GRAFANA_TYPESCRIPT_PORT: "3000x" }), /integer from 0 to 65535/);
  assert.throws(() => loadConfig({ GRAFANA_TYPESCRIPT_LIVE_MAX_CONNECTIONS: "-2" }), /must be -1 or a non-negative safe integer/);
  assert.throws(() => loadConfig({ GRAFANA_TYPESCRIPT_LIVE_MAX_CONNECTIONS: "1.5" }), /must be -1 or a non-negative safe integer/);
  assert.throws(() => loadConfig({ GRAFANA_TYPESCRIPT_LIVE_CLIENT_QUEUE_MAX_SIZE: "0" }), /must be a positive safe integer/);
  assert.throws(() => loadConfig({ GRAFANA_TYPESCRIPT_LIVE_CLIENT_QUEUE_MAX_SIZE: "4.5" }), /must be a positive safe integer/);
  assert.throws(() => loadConfig({ GRAFANA_TYPESCRIPT_AUTO_ASSIGN_ORG_ID: "0" }), /positive safe integer/);
  assert.throws(() => loadConfig({ GRAFANA_TYPESCRIPT_SECRET_KEY: "short" }), /at least 32 UTF-8 bytes/);
  assert.throws(() => loadConfig({ GRAFANA_TYPESCRIPT_QUOTA_OVERRIDES: "{" }), /must be valid JSON/);
  assert.equal(loadConfig({ GRAFANA_TYPESCRIPT_QUOTAS_ENABLED: "true" }).quotas?.legacyEnabled, true);
  assert.throws(() => loadConfig({ GRAFANA_TYPESCRIPT_PROVISIONING_LOCAL_REPOSITORY_PATHS: "{" }), /JSON array of absolute paths/);
  assert.throws(() => loadConfig({ GRAFANA_TYPESCRIPT_PROVISIONING_LOCAL_REPOSITORY_PATHS: JSON.stringify(["relative/repos"]) }), /JSON array of absolute paths/);
  assert.throws(() => loadConfig({
    GRAFANA_TYPESCRIPT_QUOTA_OVERRIDES: JSON.stringify({
      overrides: { default: { quotas: { "dashboard.grafana.app/dashboards": { limit: -1 } } } },
    }),
  }), /non-negative safe integers/);
  assert.equal(loadConfig({ GRAFANA_TYPESCRIPT_DEFAULT_TIMEZONE: "Mars/Olympus" }).preferences?.defaults?.timezone, "browser");
  assert.equal(loadConfig({ GRAFANA_TYPESCRIPT_PROVISIONING_MAX_FILE_SIZE_BYTES: "0" }).provisioning?.maxFileSizeBytes, 0);
  assert.throws(() => loadConfig({ GRAFANA_TYPESCRIPT_PROVISIONING_MAX_FILE_SIZE_BYTES: "2.5" }), /must be a safe integer/);
});

test("validates Loki alert-history connection settings", () => {
  assert.throws(
    () => loadConfig({ GRAFANA_TYPESCRIPT_ALERT_HISTORY_LOKI_REMOTE_URL: "ftp://loki.example.test" }),
    /absolute HTTP or HTTPS URL/,
  );
  assert.throws(
    () => loadConfig({
      GRAFANA_TYPESCRIPT_ALERT_HISTORY_LOKI_REMOTE_URL: "http://loki.example.test",
      GRAFANA_TYPESCRIPT_ALERT_HISTORY_LOKI_BASIC_AUTH_USERNAME: "reader",
    }),
    /requires both a username and a password/,
  );
  assert.throws(
    () => loadConfig({
      GRAFANA_TYPESCRIPT_ALERT_HISTORY_LOKI_REMOTE_URL: "http://loki.example.test",
      GRAFANA_TYPESCRIPT_ALERT_HISTORY_LOKI_MAX_QUERY_SIZE: "0",
    }),
    /must be a positive safe integer/,
  );
  assert.throws(
    () => loadConfig({ GRAFANA_TYPESCRIPT_ALERT_HISTORY_LOKI_TENANT_ID: "tenant-a" }),
    /A Loki remote URL is required/,
  );
});

test("applies Grafana Live defaults and supports disabled or unlimited connections", () => {
  assert.deepEqual(loadConfig().live, { maxConnections: 100, clientQueueMaxSize: 4 * 1024 * 1024 });
  assert.equal(loadConfig({ GRAFANA_TYPESCRIPT_LIVE_MAX_CONNECTIONS: "0" }).live?.maxConnections, 0);
  assert.equal(loadConfig({ GRAFANA_TYPESCRIPT_LIVE_MAX_CONNECTIONS: "-1" }).live?.maxConnections, -1);
  assert.equal(loadConfig({ GRAFANA_TYPESCRIPT_LIVE_CLIENT_QUEUE_MAX_SIZE: "8192" }).live?.clientQueueMaxSize, 8_192);
});

test("validates organization invitation lifetime settings", () => {
  assert.equal(
    loadConfig({ GRAFANA_TYPESCRIPT_USER_INVITE_MAX_LIFETIME_DURATION: "15m" }).users?.inviteMaxLifetimeMs,
    15 * 60 * 1_000,
  );
  assert.throws(
    () => loadConfig({ GRAFANA_TYPESCRIPT_USER_INVITE_MAX_LIFETIME_DURATION: "10m" }),
    /must be a valid duration of at least 15m/,
  );
  assert.throws(
    () => loadConfig({ GRAFANA_TYPESCRIPT_USER_INVITE_MAX_LIFETIME_DURATION: "tomorrow" }),
    /must be a valid duration of at least 15m/,
  );
});

test("validates verification email lifetime settings", () => {
  assert.equal(
    loadConfig({ GRAFANA_TYPESCRIPT_VERIFICATION_EMAIL_MAX_LIFETIME_DURATION: "0s" }).users?.verificationEmailMaxLifetimeMs,
    0,
  );
  assert.equal(
    loadConfig({ GRAFANA_TYPESCRIPT_VERIFICATION_EMAIL_MAX_LIFETIME_DURATION: "2h30m" }).users?.verificationEmailMaxLifetimeMs,
    2.5 * 60 * 60 * 1_000,
  );
  assert.throws(
    () => loadConfig({ GRAFANA_TYPESCRIPT_VERIFICATION_EMAIL_MAX_LIFETIME_DURATION: "soon" }),
    /must be a valid duration/,
  );
});

test("reads on/off settings the way Grafana does and rejects misspelled values", () => {
  for (const value of ["0", "false", "FALSE", "no", "off", " f "]) {
    assert.equal(loadConfig({ GRAFANA_TYPESCRIPT_BASIC_AUTH_ENABLED: value }).auth.basicAuthEnabled, false, value);
    assert.equal(loadConfig({ GRAFANA_TYPESCRIPT_ALLOW_ORG_CREATE: value }).security.allowOrganizationCreation, false, value);
  }
  for (const value of ["1", "true", "Yes", "on", "t"]) {
    assert.equal(loadConfig({ GRAFANA_TYPESCRIPT_DISABLE_LOGIN: value }).auth.disableLogin, true, value);
  }
  assert.equal(loadConfig({ GRAFANA_TYPESCRIPT_BASIC_AUTH_ENABLED: "" }).auth.basicAuthEnabled, true);
  assert.equal(
    loadConfig({ GRAFANA_TYPESCRIPT_DISABLE_BRUTE_FORCE_LOGIN_PROTECTION: "true" }).auth.disableBruteForceLoginProtection,
    true,
  );
  assert.throws(
    () => loadConfig({ GRAFANA_TYPESCRIPT_DISABLE_LOGIN: "ture" }),
    /GRAFANA_TYPESCRIPT_DISABLE_LOGIN must be true or false/,
  );
});

test("requires an absolute HTTP root URL", () => {
  assert.equal(loadConfig({ GRAFANA_TYPESCRIPT_ROOT_URL: " https://grafana.example/base " }).rootUrl, "https://grafana.example/base");
  assert.equal(loadConfig({ GRAFANA_TYPESCRIPT_ROOT_URL: "" }).rootUrl, undefined);
  for (const rootUrl of ["grafana.example", "ftp://grafana.example", "/base"]) {
    assert.throws(() => loadConfig({ GRAFANA_TYPESCRIPT_ROOT_URL: rootUrl }), /must be an absolute HTTP or HTTPS URL/);
  }
});
