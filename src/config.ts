import { isAbsolute, resolve } from "node:path";

export interface GrafanaConfig {
  server: {
    host: string;
    port: number;
    metricsPort?: number;
  };
  rootUrl?: string;
  database: {
    path: string;
  };
  build: {
    version: string;
    commit: string;
    enterpriseCommit?: string;
  };
  anonymous: {
    enabled?: boolean;
    hideVersion: boolean;
  };
  security: {
    disableInitialAdminCreation: boolean;
    allowOrganizationCreation: boolean;
    adminUser: string;
    adminPassword: string;
    adminEmail: string;
    encryptionKey?: string;
  };
  auth: {
    basicAuthEnabled: boolean;
    disableLogin?: boolean;
    disableLoginForm?: boolean;
    disableBruteForceLoginProtection?: boolean;
    loginCookieName: string;
    secureCookie: boolean;
    sessionMaximumLifetimeMs: number;
    sessionMaximumInactiveMs: number;
  };
  users?: {
    allowSignUp: boolean;
    verifyEmailEnabled: boolean;
    autoAssignOrg: boolean;
    autoAssignOrgId: number;
    hiddenUsers?: string[];
    inviteMaxLifetimeMs?: number;
    verificationEmailMaxLifetimeMs?: number;
  };
  dashboards?: {
    minRefreshInterval?: string;
    defaultHomeDashboardPath?: string;
  };
  preferences?: {
    defaults?: {
      theme?: string;
      timezone?: string;
      weekStart?: string;
      language?: string;
      homeURL?: string;
      homeDashboardUID?: string;
    };
  };
  search?: {
    globalSearchEnabled?: boolean;
    globalHybridSearchEnabled?: boolean;
    alertingHybridSearchEnabled?: boolean;
  };
  alerting?: {
    externalRulerUid?: string;
    stateHistoryLoki?: LokiAlertHistoryConfig;
  };
  provisioning?: {
    localRepositoryPaths: string[];
    maxFileSizeBytes: number;
  };
  snapshots?: {
    enabled?: boolean;
    publicMode?: boolean;
    kubernetesApiEnabled?: boolean;
  };
  quotas?: {
    legacyEnabled: boolean;
    overrides: Record<string, {
      quotas: Record<string, { limit: number }>;
    }>;
  };
  live?: {
    maxConnections?: number;
    clientQueueMaxSize?: number;
  };
  healthCacheMs: number;
}

export interface LokiAlertHistoryConfig {
  remoteUrl?: string;
  remoteReadUrl?: string;
  tenantId?: string;
  basicAuthUsername?: string;
  basicAuthPassword?: string;
  maxQuerySize: number;
}

const DEFAULT_HEALTH_CACHE_MS = 5_000;
export const DEFAULT_PROVISIONING_MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024;
export const DEFAULT_LIVE_MAX_CONNECTIONS = 100;
export const DEFAULT_LIVE_CLIENT_QUEUE_MAX_SIZE = 4 * 1024 * 1024;
const DAY_IN_MILLISECONDS = 24 * 60 * 60 * 1_000;
const MIN_INVITE_LIFETIME_MS = 15 * 60 * 1_000;
const DEFAULT_LOKI_ALERT_HISTORY_MAX_QUERY_SIZE = 65_536;

function parsePort(value: string | undefined): number {
  if (value === undefined || value === "") {
    return 3_000;
  }

  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error("GRAFANA_TYPESCRIPT_PORT must be an integer from 0 to 65535");
  }

  return port;
}

function parsePositiveIntegerSetting(value: string | undefined, name: string, defaultValue: number): number {
  if (value === undefined || value === "") {
    return defaultValue;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive safe integer`);
  }
  return parsed;
}

function parseHiddenUsers(value: string | undefined): string[] {
  if (value === undefined || value.trim() === "") {
    return [];
  }
  return [...new Set(value.split(",").map((login) => login.trim()).filter(Boolean))];
}

const DURATION_UNITS_MS: Readonly<Record<string, number>> = {
  ns: 1e-6,
  us: 1e-3,
  "µs": 1e-3,
  ms: 1,
  s: 1_000,
  m: 60 * 1_000,
  h: 60 * 60 * 1_000,
  d: DAY_IN_MILLISECONDS,
  w: 7 * DAY_IN_MILLISECONDS,
  M: 30 * DAY_IN_MILLISECONDS,
};

/** Reads a Grafana duration such as `2h30m`, or returns `null` when it is malformed or too large. */
function parseDurationMs(value: string): number | null {
  const tokenPattern = /(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h|d|w|M)/y;
  let position = 0;
  let totalMilliseconds = 0;
  while (position < value.length) {
    tokenPattern.lastIndex = position;
    const match = tokenPattern.exec(value);
    if (!match) {
      return null;
    }
    totalMilliseconds += Number(match[1]) * DURATION_UNITS_MS[match[2]!]!;
    position = tokenPattern.lastIndex;
  }
  return totalMilliseconds <= Number.MAX_SAFE_INTEGER ? totalMilliseconds : null;
}

function parseInviteMaxLifetime(value: string | undefined): number {
  const duration = value?.trim();
  if (!duration) {
    return DAY_IN_MILLISECONDS;
  }
  const milliseconds = parseDurationMs(duration);
  if (milliseconds === null || !Number.isInteger(milliseconds) || milliseconds < MIN_INVITE_LIFETIME_MS) {
    throw new Error("GRAFANA_TYPESCRIPT_USER_INVITE_MAX_LIFETIME_DURATION must be a valid duration of at least 15m");
  }
  return milliseconds;
}

function parseVerificationEmailMaxLifetime(value: string | undefined): number {
  const duration = value?.trim();
  if (!duration) {
    return 60 * 60 * 1_000;
  }
  const milliseconds = parseDurationMs(duration);
  if (milliseconds === null) {
    throw new Error("GRAFANA_TYPESCRIPT_VERIFICATION_EMAIL_MAX_LIFETIME_DURATION must be a valid duration");
  }
  return Math.ceil(milliseconds);
}

const BOOLEAN_SETTING_VALUES: ReadonlyMap<string, boolean> = new Map([
  ...["1", "t", "true", "y", "yes", "on"].map((value) => [value, true] as const),
  ...["0", "f", "false", "n", "no", "off"].map((value) => [value, false] as const),
]);

/** Reads an on/off setting. A misspelled value is an error, because several of these settings control access. */
function parseBoolean(env: NodeJS.ProcessEnv, name: string, defaultValue = false): boolean {
  const value = env[name]?.trim().toLowerCase();
  if (!value) {
    return defaultValue;
  }
  const parsed = BOOLEAN_SETTING_VALUES.get(value);
  if (parsed === undefined) {
    throw new Error(`${name} must be true or false`);
  }
  return parsed;
}

function parseRootUrl(value: string | undefined): string | undefined {
  const rootUrl = value?.trim();
  if (!rootUrl) {
    return undefined;
  }
  if (!URL.canParse(rootUrl) || !["http:", "https:"].includes(new URL(rootUrl).protocol)) {
    throw new Error("GRAFANA_TYPESCRIPT_ROOT_URL must be an absolute HTTP or HTTPS URL");
  }
  return rootUrl;
}

function parseQuotaOverrides(value: string | undefined): NonNullable<GrafanaConfig["quotas"]> {
  if (value === undefined || value === "") {
    return { legacyEnabled: false, overrides: {} };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("GRAFANA_TYPESCRIPT_QUOTA_OVERRIDES must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("GRAFANA_TYPESCRIPT_QUOTA_OVERRIDES must contain an overrides object");
  }
  const overrides = (parsed as Record<string, unknown>).overrides;
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) {
    throw new Error("GRAFANA_TYPESCRIPT_QUOTA_OVERRIDES must contain an overrides object");
  }

  const result: NonNullable<GrafanaConfig["quotas"]>["overrides"] = {};
  for (const [namespace, rawNamespaceOverrides] of Object.entries(overrides)) {
    if (namespace === "" || !rawNamespaceOverrides || typeof rawNamespaceOverrides !== "object" || Array.isArray(rawNamespaceOverrides)) {
      throw new Error("GRAFANA_TYPESCRIPT_QUOTA_OVERRIDES must map namespaces to quota objects");
    }
    const rawQuotas = (rawNamespaceOverrides as Record<string, unknown>).quotas;
    if (!rawQuotas || typeof rawQuotas !== "object" || Array.isArray(rawQuotas)) {
      throw new Error("GRAFANA_TYPESCRIPT_QUOTA_OVERRIDES must provide a quotas object for each namespace");
    }
    const quotas: Record<string, { limit: number }> = {};
    for (const [groupResource, rawQuota] of Object.entries(rawQuotas)) {
      const separator = groupResource.indexOf("/");
      if (separator <= 0 || separator === groupResource.length - 1 || !rawQuota || typeof rawQuota !== "object" || Array.isArray(rawQuota)) {
        throw new Error("GRAFANA_TYPESCRIPT_QUOTA_OVERRIDES quota keys must use group/resource with a limit");
      }
      const limit = (rawQuota as Record<string, unknown>).limit;
      if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 0) {
        throw new Error("GRAFANA_TYPESCRIPT_QUOTA_OVERRIDES limits must be non-negative safe integers");
      }
      quotas[groupResource] = { limit };
    }
    result[namespace] = { quotas };
  }

  return { legacyEnabled: false, overrides: result };
}

function parsePreferenceTimezone(value: string | undefined): string {
  if (value === undefined) {
    return "browser";
  }
  if (value === "" || value === "utc" || value === "browser") {
    return value;
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return value;
  } catch {
    return "browser";
  }
}

function parseProvisioningLocalRepositoryPaths(value: string | undefined): string[] {
  if (value === undefined || value === "") {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("GRAFANA_TYPESCRIPT_PROVISIONING_LOCAL_REPOSITORY_PATHS must be a JSON array of absolute paths");
  }
  if (
    !Array.isArray(parsed) ||
    parsed.some((path) => typeof path !== "string" || path.trim() === "" || !isAbsolute(path))
  ) {
    throw new Error("GRAFANA_TYPESCRIPT_PROVISIONING_LOCAL_REPOSITORY_PATHS must be a JSON array of absolute paths");
  }
  return [...new Set(parsed.map((path: string) => resolve(path)))];
}

function parseProvisioningMaxFileSizeBytes(value: string | undefined): number {
  if (value === undefined || value === "") {
    return DEFAULT_PROVISIONING_MAX_FILE_SIZE_BYTES;
  }
  const maxFileSizeBytes = Number(value);
  if (!Number.isSafeInteger(maxFileSizeBytes)) {
    throw new Error("GRAFANA_TYPESCRIPT_PROVISIONING_MAX_FILE_SIZE_BYTES must be a safe integer");
  }
  return maxFileSizeBytes;
}

function parseLiveMaxConnections(value: string | undefined): number {
  if (value === undefined || value === "") {
    return DEFAULT_LIVE_MAX_CONNECTIONS;
  }
  const maxConnections = Number(value);
  if (!Number.isSafeInteger(maxConnections) || maxConnections < -1) {
    throw new Error("GRAFANA_TYPESCRIPT_LIVE_MAX_CONNECTIONS must be -1 or a non-negative safe integer");
  }
  return maxConnections;
}

function parseLiveClientQueueMaxSize(value: string | undefined): number {
  if (value === undefined || value === "") {
    return DEFAULT_LIVE_CLIENT_QUEUE_MAX_SIZE;
  }
  const maxSize = Number(value);
  if (!Number.isSafeInteger(maxSize) || maxSize <= 0) {
    throw new Error("GRAFANA_TYPESCRIPT_LIVE_CLIENT_QUEUE_MAX_SIZE must be a positive safe integer");
  }
  return maxSize;
}

function parseLokiRemoteUrl(value: string | undefined, name: string): string | undefined {
  const remoteUrl = value?.trim();
  if (!remoteUrl) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(remoteUrl);
  } catch {
    throw new Error(`${name} must be an absolute HTTP or HTTPS URL`);
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`${name} must be an absolute HTTP or HTTPS URL without credentials, query parameters, or fragments`);
  }
  return remoteUrl;
}

function parseLokiAlertHistoryConfig(env: NodeJS.ProcessEnv): LokiAlertHistoryConfig | undefined {
  const remoteUrl = parseLokiRemoteUrl(
    env.GRAFANA_TYPESCRIPT_ALERT_HISTORY_LOKI_REMOTE_URL,
    "GRAFANA_TYPESCRIPT_ALERT_HISTORY_LOKI_REMOTE_URL",
  );
  const remoteReadUrl = parseLokiRemoteUrl(
    env.GRAFANA_TYPESCRIPT_ALERT_HISTORY_LOKI_REMOTE_READ_URL,
    "GRAFANA_TYPESCRIPT_ALERT_HISTORY_LOKI_REMOTE_READ_URL",
  );
  const tenantId = env.GRAFANA_TYPESCRIPT_ALERT_HISTORY_LOKI_TENANT_ID?.trim();
  const basicAuthUsername = env.GRAFANA_TYPESCRIPT_ALERT_HISTORY_LOKI_BASIC_AUTH_USERNAME;
  const basicAuthPassword = env.GRAFANA_TYPESCRIPT_ALERT_HISTORY_LOKI_BASIC_AUTH_PASSWORD;
  const maxQuerySizeSetting = env.GRAFANA_TYPESCRIPT_ALERT_HISTORY_LOKI_MAX_QUERY_SIZE?.trim();
  const hasSettings = tenantId || basicAuthUsername || basicAuthPassword || Boolean(maxQuerySizeSetting);
  if (!remoteUrl && !remoteReadUrl) {
    if (hasSettings) {
      throw new Error("A Loki remote URL is required when alert-history Loki settings are provided");
    }
    return undefined;
  }
  if (Boolean(basicAuthUsername) !== Boolean(basicAuthPassword)) {
    throw new Error("Alert-history Loki basic authentication requires both a username and a password");
  }

  return {
    ...(remoteUrl ? { remoteUrl } : {}),
    ...(remoteReadUrl ? { remoteReadUrl } : {}),
    ...(tenantId ? { tenantId } : {}),
    ...(basicAuthUsername ? { basicAuthUsername } : {}),
    ...(basicAuthPassword ? { basicAuthPassword } : {}),
    maxQuerySize: parsePositiveIntegerSetting(
      maxQuerySizeSetting,
      "GRAFANA_TYPESCRIPT_ALERT_HISTORY_LOKI_MAX_QUERY_SIZE",
      DEFAULT_LOKI_ALERT_HISTORY_MAX_QUERY_SIZE,
    ),
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): GrafanaConfig {
  const enterpriseCommit = env.GRAFANA_TYPESCRIPT_ENTERPRISE_COMMIT;
  const rootUrl = parseRootUrl(env.GRAFANA_TYPESCRIPT_ROOT_URL);
  const encryptionKey = env.GRAFANA_TYPESCRIPT_SECRET_KEY;
  const localRepositoryPaths = parseProvisioningLocalRepositoryPaths(env.GRAFANA_TYPESCRIPT_PROVISIONING_LOCAL_REPOSITORY_PATHS);
  const maxFileSizeBytes = parseProvisioningMaxFileSizeBytes(env.GRAFANA_TYPESCRIPT_PROVISIONING_MAX_FILE_SIZE_BYTES);
  const stateHistoryLoki = parseLokiAlertHistoryConfig(env);
  if (encryptionKey && Buffer.byteLength(encryptionKey, "utf8") < 32) {
    throw new Error("GRAFANA_TYPESCRIPT_SECRET_KEY must contain at least 32 UTF-8 bytes");
  }

  return {
    server: {
      host: env.GRAFANA_TYPESCRIPT_HOST || "0.0.0.0",
      port: parsePort(env.GRAFANA_TYPESCRIPT_PORT),
      ...(env.GRAFANA_TYPESCRIPT_METRICS_PORT ? { metricsPort: parsePort(env.GRAFANA_TYPESCRIPT_METRICS_PORT) } : {}),
    },
    ...(rootUrl ? { rootUrl } : {}),
    database: {
      path: env.GRAFANA_TYPESCRIPT_DATABASE_PATH || "./data/grafana.db",
    },
    build: {
      version: env.GRAFANA_TYPESCRIPT_VERSION || "13.4.0-pre",
      commit: env.GRAFANA_TYPESCRIPT_COMMIT || "dev",
      ...(enterpriseCommit ? { enterpriseCommit } : {}),
    },
    anonymous: {
      enabled: parseBoolean(env, "GRAFANA_TYPESCRIPT_ANONYMOUS_ENABLED"),
      hideVersion: parseBoolean(env, "GRAFANA_TYPESCRIPT_HIDE_VERSION"),
    },
    security: {
      disableInitialAdminCreation: parseBoolean(env, "GRAFANA_TYPESCRIPT_DISABLE_INITIAL_ADMIN_CREATION"),
      allowOrganizationCreation: parseBoolean(env, "GRAFANA_TYPESCRIPT_ALLOW_ORG_CREATE", true),
      adminUser: env.GRAFANA_TYPESCRIPT_ADMIN_USER || "admin",
      adminPassword: env.GRAFANA_TYPESCRIPT_ADMIN_PASSWORD || "admin",
      adminEmail: env.GRAFANA_TYPESCRIPT_ADMIN_EMAIL || "admin@localhost",
      ...(encryptionKey ? { encryptionKey } : {}),
    },
    auth: {
      basicAuthEnabled: parseBoolean(env, "GRAFANA_TYPESCRIPT_BASIC_AUTH_ENABLED", true),
      disableLogin: parseBoolean(env, "GRAFANA_TYPESCRIPT_DISABLE_LOGIN"),
      disableLoginForm: parseBoolean(env, "GRAFANA_TYPESCRIPT_DISABLE_LOGIN_FORM"),
      disableBruteForceLoginProtection: parseBoolean(env, "GRAFANA_TYPESCRIPT_DISABLE_BRUTE_FORCE_LOGIN_PROTECTION"),
      loginCookieName: env.GRAFANA_TYPESCRIPT_LOGIN_COOKIE_NAME || "grafana_session",
      secureCookie: parseBoolean(env, "GRAFANA_TYPESCRIPT_COOKIE_SECURE"),
      sessionMaximumLifetimeMs: 30 * DAY_IN_MILLISECONDS,
      sessionMaximumInactiveMs: 7 * DAY_IN_MILLISECONDS,
    },
    users: {
      allowSignUp: parseBoolean(env, "GRAFANA_TYPESCRIPT_ALLOW_SIGN_UP"),
      verifyEmailEnabled: parseBoolean(env, "GRAFANA_TYPESCRIPT_VERIFY_EMAIL"),
      autoAssignOrg: parseBoolean(env, "GRAFANA_TYPESCRIPT_AUTO_ASSIGN_ORG", true),
      autoAssignOrgId: parsePositiveIntegerSetting(
        env.GRAFANA_TYPESCRIPT_AUTO_ASSIGN_ORG_ID,
        "GRAFANA_TYPESCRIPT_AUTO_ASSIGN_ORG_ID",
        1,
      ),
      hiddenUsers: parseHiddenUsers(env.GRAFANA_TYPESCRIPT_HIDDEN_USERS),
      inviteMaxLifetimeMs: parseInviteMaxLifetime(env.GRAFANA_TYPESCRIPT_USER_INVITE_MAX_LIFETIME_DURATION),
      verificationEmailMaxLifetimeMs: parseVerificationEmailMaxLifetime(
        env.GRAFANA_TYPESCRIPT_VERIFICATION_EMAIL_MAX_LIFETIME_DURATION,
      ),
    },
    dashboards: {
      minRefreshInterval: env.GRAFANA_TYPESCRIPT_DASHBOARDS_MIN_REFRESH_INTERVAL ?? "5s",
      ...(env.GRAFANA_TYPESCRIPT_DEFAULT_HOME_DASHBOARD_PATH
        ? { defaultHomeDashboardPath: resolve(env.GRAFANA_TYPESCRIPT_DEFAULT_HOME_DASHBOARD_PATH) }
        : {}),
    },
    preferences: {
      defaults: {
        theme: env.GRAFANA_TYPESCRIPT_DEFAULT_THEME ?? "",
        timezone: parsePreferenceTimezone(env.GRAFANA_TYPESCRIPT_DEFAULT_TIMEZONE),
        weekStart: env.GRAFANA_TYPESCRIPT_DEFAULT_WEEK_START ?? "browser",
        language: env.GRAFANA_TYPESCRIPT_DEFAULT_LANGUAGE ?? "",
        homeURL: env.GRAFANA_TYPESCRIPT_HOME_PAGE ?? "",
        homeDashboardUID: env.GRAFANA_TYPESCRIPT_DEFAULT_HOME_DASHBOARD_UID ?? "",
      },
    },
    search: {
      globalSearchEnabled: parseBoolean(env, "GRAFANA_TYPESCRIPT_ENABLE_GLOBAL_SEARCH_API"),
      globalHybridSearchEnabled: parseBoolean(env, "GRAFANA_TYPESCRIPT_ENABLE_GLOBAL_HYBRID_SEARCH_API"),
      alertingHybridSearchEnabled: parseBoolean(env, "GRAFANA_TYPESCRIPT_ENABLE_ALERTING_HYBRID_SEARCH"),
    },
    ...(env.GRAFANA_TYPESCRIPT_EXTERNAL_RULER_UID || stateHistoryLoki
      ? {
        alerting: {
          ...(env.GRAFANA_TYPESCRIPT_EXTERNAL_RULER_UID
            ? { externalRulerUid: env.GRAFANA_TYPESCRIPT_EXTERNAL_RULER_UID }
            : {}),
          ...(stateHistoryLoki ? { stateHistoryLoki } : {}),
        },
      }
      : {}),
    ...(localRepositoryPaths.length > 0 || env.GRAFANA_TYPESCRIPT_PROVISIONING_MAX_FILE_SIZE_BYTES !== undefined
      ? { provisioning: { localRepositoryPaths, maxFileSizeBytes } }
      : {}),
    snapshots: {
      enabled: parseBoolean(env, "GRAFANA_TYPESCRIPT_SNAPSHOTS_ENABLED", true),
      publicMode: parseBoolean(env, "GRAFANA_TYPESCRIPT_SNAPSHOT_PUBLIC_MODE"),
      kubernetesApiEnabled: parseBoolean(env, "GRAFANA_TYPESCRIPT_ENABLE_KUBERNETES_SNAPSHOTS"),
    },
    quotas: {
      ...parseQuotaOverrides(env.GRAFANA_TYPESCRIPT_QUOTA_OVERRIDES),
      legacyEnabled: parseBoolean(env, "GRAFANA_TYPESCRIPT_QUOTAS_ENABLED"),
    },
    live: {
      maxConnections: parseLiveMaxConnections(env.GRAFANA_TYPESCRIPT_LIVE_MAX_CONNECTIONS),
      clientQueueMaxSize: parseLiveClientQueueMaxSize(env.GRAFANA_TYPESCRIPT_LIVE_CLIENT_QUEUE_MAX_SIZE),
    },
    healthCacheMs: DEFAULT_HEALTH_CACHE_MS,
  };
}
