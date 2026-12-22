import type { FastifyRequest } from "fastify";

import type { DataSourceStore } from "../datasources/store.js";
import { dataSourceAccessAllowed } from "../datasources/routes.js";
import type { GrafanaConfig } from "../config.js";
import type { AuthenticatedIdentity } from "./authentication.js";
import type { TeamStore } from "./team-store.js";

function appURL(request: FastifyRequest, config: GrafanaConfig): string {
  const fallbackHost = typeof request.headers.host === "string" ? request.headers.host : "localhost";
  const fallback = `${request.protocol || "http"}://${fallbackHost}/`;
  try {
    const url = new URL(config.rootUrl?.trim() || fallback);
    url.search = "";
    url.hash = "";
    if (!url.pathname.endsWith("/")) {
      url.pathname += "/";
    }
    return url.toString();
  } catch {
    return fallback;
  }
}

export function buildFrontendSettings(
  request: FastifyRequest,
  config: GrafanaConfig,
  identity: AuthenticatedIdentity,
  dataSources?: DataSourceStore,
  teams?: TeamStore,
  provisioningAvailable = false,
): Record<string, unknown> {
  const appUrl = appURL(request, config);
  let appSubUrl = "";
  try {
    appSubUrl = new URL(appUrl).pathname.replace(/\/+$/, "");
  } catch {
    appSubUrl = "";
  }
  const availableDataSources = dataSources
    ? dataSources.list(identity.user.organizationId)
      .filter((dataSource) => dataSourceAccessAllowed(dataSources, teams, identity, dataSource, "read"))
    : [];
  const dataSourceSettings = Object.fromEntries(availableDataSources.map((dataSource) => [dataSource.name, {
    id: dataSource.id,
    uid: dataSource.uid,
    type: dataSource.type,
    name: dataSource.name,
    url: dataSource.access === "proxy" ? `/api/datasources/proxy/uid/${dataSource.uid}` : dataSource.url,
    isDefault: dataSource.isDefault,
    access: dataSource.access,
    readOnly: dataSource.readOnly,
    jsonData: dataSource.jsonData,
    secureJsonFields: dataSource.secureJsonFields,
    basicAuth: dataSource.basicAuth,
    basicAuthUser: dataSource.basicAuthUser,
    withCredentials: dataSource.withCredentials,
    user: dataSource.user,
    database: dataSource.database,
  }]));
  const defaultDataSource = availableDataSources.find((dataSource) => dataSource.isDefault);
  const commitShort = config.build.commit.slice(0, 10);
  const namespace = identity.user.organizationId === 1 ? "default" : `org-${identity.user.organizationId}`;

  return {
    defaultDatasource: defaultDataSource?.name ?? "",
    datasources: dataSourceSettings,
    minRefreshInterval: config.dashboards?.minRefreshInterval ?? "5s",
    panels: {},
    apps: {},
    appUrl,
    appSubUrl,
    allowOrgCreate: config.security.allowOrganizationCreation || identity.user.serverAdmin,
    authProxyEnabled: false,
    ldapEnabled: false,
    jwtHeaderName: "",
    jwtUrlLogin: false,
    liveEnabled: true,
    liveMessageSizeLimit: 8_388_608,
    liveNamespaced: true,
    autoAssignOrg: config.users?.autoAssignOrg ?? true,
    verifyEmailEnabled: config.users?.verifyEmailEnabled ?? false,
    sigV4AuthEnabled: false,
    azureAuthEnabled: false,
    rbacEnabled: true,
    exploreEnabled: true,
    helpEnabled: true,
    profileEnabled: true,
    newsFeedEnabled: true,
    queryHistoryEnabled: true,
    annotationAppPlatformEnabled: false,
    googleAnalyticsId: "",
    googleAnalytics4Id: "",
    GoogleAnalytics4SendManualPageViews: false,
    rudderstackWriteKey: "",
    rudderstackDataPlaneUrl: "",
    rudderstackSdkUrl: "",
    rudderstackV3SdkUrl: "",
    rudderstackConfigUrl: "",
    rudderstackIntegrationsUrl: "",
    rudderstackBatchInterval: 0,
    postHogToken: "",
    postHogHost: "",
    analyticsConsoleReporting: false,
    pluginImportTelemetryPackages: [],
    dashboardPerformanceMetrics: [],
    panelSeriesLimit: 0,
    dashboardDefaultPreload: false,
    feedbackLinksEnabled: true,
    applicationInsightsConnectionString: "",
    applicationInsightsEndpointUrl: "",
    applicationInsightsAutoRouteTracking: true,
    disableLoginForm: config.auth.disableLoginForm ?? false,
    disableUserSignUp: !(config.users?.allowSignUp ?? false),
    loginHint: "",
    passwordHint: "",
    externalUserMngInfo: "",
    externalUserMngLinkUrl: "",
    externalUserMngLinkName: "",
    externalUserMngAnalytics: false,
    externalUserMngAnalyticsParams: "",
    externalUserUpgradeLinkUrl: "",
    viewersCanEdit: false,
    disableSanitizeHtml: false,
    trustedTypesDefaultPolicyEnabled: false,
    cspReportOnlyEnabled: false,
    enableFrontendSandboxForPlugins: [],
    pluginRestrictedAPIsAllowList: {},
    pluginRestrictedAPIsBlockList: {},
    exploreDefaultTimeOffset: "1h",
    exploreHideLogsDownload: false,
    auth: {
      disableLogin: config.auth.disableLogin ?? false,
      basicAuthStrongPasswordPolicy: false,
      disableSignoutMenu: false,
    },
    buildInfo: {
      hideVersion: false,
      version: config.build.version,
      versionString: `Grafana v${config.build.version} (${commitShort})`,
      commit: config.build.commit,
      commitShort,
      buildstamp: 0,
      edition: "oss",
      latestVersion: "",
      hasUpdate: false,
      env: "development",
    },
    licenseInfo: {
      expiry: 0,
      stateInfo: "",
      licenseUrl: "",
      edition: "oss",
      enabledFeatures: {},
    },
    featureToggles: { topnav: true },
    anonymousEnabled: config.anonymous.enabled ?? false,
    anonymousDeviceLimit: 0,
    rendererAvailable: false,
    rendererVersion: "",
    rendererDefaultImageWidth: 1_000,
    rendererDefaultImageHeight: 500,
    rendererDefaultImageScale: 1,
    http2Enabled: false,
    grafanaJavascriptAgent: {},
    pluginCatalogURL: "https://grafana.com/grafana/plugins/",
    pluginAdminEnabled: true,
    pluginAdminExternalManageEnabled: false,
    pluginCatalogHiddenPlugins: [],
    pluginCatalogPreinstalledPlugins: [],
    pluginCatalogPreinstalledAutoUpdate: true,
    expressionsEnabled: true,
    awsAllowedAuthProviders: [],
    awsAssumeRoleEnabled: false,
    awsPerDatasourceHTTPProxyEnabled: false,
    supportBundlesEnabled: true,
    snapshotEnabled: config.snapshots?.enabled ?? true,
    secureSocksDSProxyEnabled: false,
    reportingStaticContext: {},
    azure: {},
    defaultDatasourceManageAlertsUiToggle: false,
    defaultAllowRecordingRulesTargetAlertsUiToggle: false,
    caching: { enabled: true, cleanCacheEnabled: true, defaultTTLMs: 300_000 },
    recordedQueries: { enabled: true },
    reporting: { enabled: true },
    analytics: { enabled: true },
    unifiedAlertingEnabled: true,
    unifiedAlerting: {
      minInterval: "10s",
      recordingRulesEnabled: false,
      notificationHistoryEnabled: false,
    },
    navigation: {},
    oauth: {},
    samlEnabled: false,
    samlName: "",
    tokenExpirationDayLimit: 0,
    sharedWithMeFolderUID: "shared-with-me",
    rootFolderUID: "general",
    geomapDisableCustomBaseLayer: false,
    publicDashboardAccessToken: "",
    publicDashboardsEnabled: false,
    cloudMigrationEnabled: false,
    cloudMigrationIsTarget: false,
    cloudMigrationPollIntervalMs: 0,
    namespace,
    sqlConnectionLimits: { maxOpenConns: 0, maxIdleConns: 0, connMaxLifetime: 0 },
    localFileSystemAvailable: (config.provisioning?.localRepositoryPaths.length ?? 0) > 0,
    provisioningEnabled: provisioningAvailable || (config.provisioning?.localRepositoryPaths.length ?? 0) > 0,
    listScopesEndpoint: "",
    listDashboardScopesEndpoint: "",
    openFeatureContext: {},
  };
}
