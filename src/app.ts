import cookie from "@fastify/cookie";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";

import { DEFAULT_PROVISIONING_MAX_FILE_SIZE_BYTES } from "./config.js";
import type { GrafanaConfig } from "./config.js";
import type { HealthDatabase } from "./database/database.js";
import { SqliteDatabase } from "./database/sqlite-database.js";
import { DatabaseHealth } from "./health/database-health.js";
import type { HealthResponse } from "./health/health-response.js";
import { AuthenticationService, type AuthenticatedIdentity } from "./identity/authentication.js";
import { registerIdentityRoutes } from "./identity/routes.js";
import { registerTeamRoutes } from "./identity/team-routes.js";
import { useFirstQueryValues } from "./request-parameters.js";
import { registerDataSourceRoutes } from "./datasources/routes.js";
import { createDefaultDataSourceQueryRegistry, type DataSourceQueryRegistry } from "./datasources/query.js";
import { createDefaultDataSourceHealthRegistry, DataSourceHealthRegistry } from "./datasources/health.js";
import { DataSourceResourceRegistry } from "./datasources/plugin-resources.js";
import { createDefaultDataSourceProxyRegistry, type DataSourceProxyRegistry } from "./datasources/proxy.js";
import type { DataSourceStore } from "./datasources/store.js";
import type { TeamStore } from "./identity/team-store.js";
import type { UserStore } from "./identity/user-store.js";
import type { ServiceAccountStore } from "./identity/service-account-store.js";
import { LegacyQuotaService, LegacyQuotaStore } from "./identity/quota-service.js";
import { SignupVerificationStore, type SignupEmailProvider } from "./identity/signup-verification.js";
import { PasswordResetStore, type PasswordResetEmailProvider } from "./identity/password-reset.js";
import { OrganizationInviteStore, type OrganizationInviteEmailProvider } from "./identity/organization-invites.js";
import { EmailUpdateVerificationStore, type UserEmailVerificationProvider } from "./identity/email-update-verification.js";
import {
  registerProvisioningActionRoutes,
  registerProvisioningQueryRoutes,
  registerResourceRoutes,
  authorizeProvisioningFileResource,
  resolveProvisioningFileResourceDefinition,
  validateResourceBody,
  dashboardDefinition,
  folderDefinition,
} from "./resources/routes.js";
import { registerPreferencesRoutes } from "./resources/preferences.js";
import {
  registerDashboardPreferencesRoutes,
  type DashboardMinimumRefreshIntervalProvider,
} from "./resources/dashboard-preferences.js";
import { registerSnapshotRoutes } from "./resources/snapshots.js";
import type { ResourceStore } from "./resources/resource-store.js";
import { createResourcePermissionResolver, effectiveResourcePermission, permissionAllows } from "./resources/permissions.js";
import { ReceiverIntegrationTestRegistry } from "./resources/receiver-testing.js";
import type { GlobalHybridSearchProvider } from "./resources/search.js";
import { registerApiDiscovery } from "./api-discovery.js";
import {
  GRAFANA_LIVE_MESSAGE_SIZE_LIMIT,
  GrafanaLiveService,
  LiveChannelRegistry,
  registerGrafanaLiveRoutes,
  type LiveDataSourceStreamProviderRegistry,
  type LivePluginStreamProviderRegistry,
  type LivePushProvider,
} from "./resources/live.js";
import { createDefaultDataSourcePluginRegistry, type DataSourcePluginRegistry } from "./datasources/plugins.js";
import type { PluginMetadataProvider } from "./resources/plugins.js";
import type { AdvisorCheckProvider } from "./resources/advisor.js";
import {
  AlertingConfigSyncWorker,
  type ExternalRulerSyncProvider,
} from "./resources/alerting-config-sync.js";
import {
  AlertRuleEvaluator,
  AlertRuleEvaluationStateStore,
  type AlertRuleEvaluationProvider,
} from "./resources/alerting-evaluator-worker.js";
import { DataSourceAlertRuleEvaluationProvider } from "./resources/alerting-expression-provider.js";
import type { HistorianQueryProvider } from "./resources/historian.js";
import type { ProvisioningActionProvider, ProvisioningQueryProvider } from "./resources/provisioning.js";
import { provisioningResourceDefinitions, registerProvisioningDiscovery } from "./resources/provisioning.js";
import { LocalProvisioningActionProvider } from "./resources/local-provisioning.js";

const WEBSOCKET_CLOSE_GRACE_MS = 1_000;

export interface GrafanaAppOptions {
  config: GrafanaConfig;
  database: HealthDatabase;
  userStore?: UserStore;
  serviceAccountStore?: ServiceAccountStore;
  signupEmailProvider?: SignupEmailProvider;
  passwordResetEmailProvider?: PasswordResetEmailProvider;
  organizationInviteEmailProvider?: OrganizationInviteEmailProvider;
  userEmailVerificationProvider?: UserEmailVerificationProvider;
  resourceStore?: ResourceStore;
  teamStore?: TeamStore;
  dataSourceStore?: DataSourceStore;
  dataSourcePluginRegistry?: DataSourcePluginRegistry;
  dataSourceQueryRegistry?: DataSourceQueryRegistry;
  dataSourceHealthRegistry?: DataSourceHealthRegistry;
  dataSourceResourceRegistry?: DataSourceResourceRegistry;
  dataSourceProxyRegistry?: DataSourceProxyRegistry;
  receiverIntegrationTestRegistry?: ReceiverIntegrationTestRegistry;
  globalHybridSearchProvider?: GlobalHybridSearchProvider;
  dashboardMinimumRefreshIntervalProvider?: DashboardMinimumRefreshIntervalProvider;
  pluginMetadataProvider?: PluginMetadataProvider;
  liveChannelRegistry?: LiveChannelRegistry;
  liveService?: GrafanaLiveService;
  livePushProvider?: LivePushProvider;
  liveDataSourceStreamProviderRegistry?: LiveDataSourceStreamProviderRegistry;
  livePluginStreamProviderRegistry?: LivePluginStreamProviderRegistry;
  advisorCheckProvider?: AdvisorCheckProvider;
  alertingConfigSyncProvider?: ExternalRulerSyncProvider;
  alertRuleEvaluationProvider?: AlertRuleEvaluationProvider;
  enableBuiltInAlertRuleEvaluation?: boolean;
  historianQueryProvider?: HistorianQueryProvider;
  provisioningQueryProvider?: ProvisioningQueryProvider;
  provisioningActionProvider?: ProvisioningActionProvider;
  logger?: NonNullable<FastifyServerOptions["logger"]>;
}

function canLookupOrganizationUsers(
  identity: AuthenticatedIdentity,
  teams?: TeamStore,
  resources?: ResourceStore,
): boolean {
  if (identity.user.serverAdmin || identity.user.organizationRole === "Admin") {
    return true;
  }
  if (identity.method === "service-account") {
    return false;
  }

  const organizationId = identity.user.organizationId;
  const userTeams = teams?.listTeamsForUser(organizationId, identity.user.id) ?? [];
  if (userTeams.some((team) =>
    team.members.some((member) => member.userId === identity.user.id && member.permission === "admin")
  )) {
    return true;
  }
  if (!resources) {
    return false;
  }

  const namespace = organizationId === 1 ? "default" : `org-${organizationId}`;
  const userTeamIds = new Set(userTeams.map((team) => team.id));
  if (permissionAllows(
    effectiveResourcePermission(resources, teams, identity, folderDefinition, folderDefinition, namespace, "general", userTeamIds),
    "admin",
  )) {
    return true;
  }
  const permissionFor = createResourcePermissionResolver(resources, teams, identity, folderDefinition, namespace);
  return [folderDefinition, dashboardDefinition].some((definition) =>
    resources.list(definition, namespace).items.some((resource) => permissionAllows(permissionFor(definition, resource), "admin")));
}

export function createGrafanaApp(options: GrafanaAppOptions): FastifyInstance {
  const { config, database } = options;
  const app: FastifyInstance = Fastify({
    logger: options.logger ?? false,
    routerOptions: {
      // Grafana's router treats `/api/org` and `/api/org/` as the same route.
      ignoreTrailingSlash: true,
      // Resource names can have 253 characters. The router's own limit of 100 would answer 404 for the longer ones.
      maxParamLength: 1_024,
    },
  });
  app.addHook("preValidation", useFirstQueryValues);
  app.setErrorHandler((error, request, reply) => {
    const statusCode = error instanceof Error && "statusCode" in error ? Number(error.statusCode) : 500;
    if (statusCode >= 400 && statusCode < 500) {
      return reply.send(error);
    }
    // The message can contain SQL or file paths, so it goes to the log and not to the client.
    request.log.error({ err: error }, "Request failed");
    return reply.code(500).send({ statusCode: 500, error: "Internal Server Error", message: "Internal server error" });
  });
  app.register(websocket, {
    options: { maxPayload: GRAFANA_LIVE_MESSAGE_SIZE_LIMIT },
    preClose(done) {
      const { clients } = app.websocketServer;
      for (const client of clients) {
        client.close(1001, "Server is shutting down");
      }
      // Otherwise a client that never answers would hold up the shutdown for 30 seconds.
      const timeout = setTimeout(() => clients.forEach((client) => client.terminate()), WEBSOCKET_CLOSE_GRACE_MS);
      app.websocketServer.close(() => {
        clearTimeout(timeout);
        done();
      });
    },
  });
  app.addContentTypeParser(
    ["application/yaml", "application/x-yaml", "text/yaml", "text/plain"],
    { parseAs: "string" },
    (_request, body, done) => done(null, body),
  );
  const provisioningActionProvider = config.provisioning?.localRepositoryPaths.length
    ? new LocalProvisioningActionProvider(
        config.provisioning.localRepositoryPaths,
        options.resourceStore,
        options.provisioningActionProvider,
        options.resourceStore ? {
          resolveDefinition: (apiVersion, kind) => resolveProvisioningFileResourceDefinition(
            apiVersion,
            kind,
            config.security.encryptionKey,
          ),
          authorizeResource: (identity, definition, namespace, name, action, folderUids) =>
            authorizeProvisioningFileResource(
              options.resourceStore!,
              options.teamStore,
              identity,
              definition,
              namespace,
              name,
              action,
              folderUids,
            ),
          validateResource: (namespace, body, definition, currentName, skipFolderReferenceValidation) =>
            validateResourceBody(options.resourceStore!, namespace, body, definition, currentName, skipFolderReferenceValidation),
        } : undefined,
        config.provisioning.maxFileSizeBytes ?? DEFAULT_PROVISIONING_MAX_FILE_SIZE_BYTES,
      )
    : options.provisioningActionProvider;
  const dataSourcePluginRegistry = options.dataSourcePluginRegistry ?? createDefaultDataSourcePluginRegistry();
  const provisioningApiAvailable = Boolean(
    options.userStore && (options.resourceStore || options.provisioningQueryProvider || provisioningActionProvider),
  );
  if (provisioningApiAvailable) {
    registerProvisioningDiscovery(app, options.resourceStore ? provisioningResourceDefinitions : []);
  }
  registerApiDiscovery(app, {
    resourceApisAvailable: Boolean(options.userStore && options.resourceStore),
    identityApisAvailable: Boolean(options.userStore && (options.serviceAccountStore || options.teamStore)),
    dataSourceApiAvailable: Boolean(options.userStore && options.dataSourceStore),
    dataSourcePluginTypes: dataSourcePluginRegistry.list(),
    globalSearchAvailable: Boolean(options.userStore && options.resourceStore && config.search?.globalSearchEnabled),
    globalHybridSearchAvailable: Boolean(
      options.userStore && options.resourceStore && config.search?.globalHybridSearchEnabled && options.globalHybridSearchProvider,
    ),
    historianApiAvailable: Boolean(options.historianQueryProvider),
    provisioningApiAvailable,
    liveApiAvailable: Boolean(options.userStore),
  });
  const databaseHealth = new DatabaseHealth(database, config.healthCacheMs);
  const userStore = options.userStore;
  const authentication = userStore
    ? new AuthenticationService(userStore, config.auth, options.serviceAccountStore)
    : undefined;
  const legacyQuotaService = userStore && database instanceof SqliteDatabase
    ? new LegacyQuotaService(
      config.quotas?.legacyEnabled ?? false,
      new LegacyQuotaStore(database),
      userStore,
      options.resourceStore,
      options.dataSourceStore,
    )
    : undefined;
  const signupVerificationStore = userStore && database instanceof SqliteDatabase
    ? new SignupVerificationStore(database)
    : undefined;
  const passwordResetStore = userStore && database instanceof SqliteDatabase
    ? new PasswordResetStore(database)
    : undefined;
  const organizationInviteStore = userStore && database instanceof SqliteDatabase
    ? new OrganizationInviteStore(database)
    : undefined;
  const emailUpdateVerificationStore = userStore && database instanceof SqliteDatabase
    ? new EmailUpdateVerificationStore(database)
    : undefined;
  const alertingConfigSyncWorker = userStore && options.resourceStore && options.alertingConfigSyncProvider
    ? new AlertingConfigSyncWorker(
      options.resourceStore,
      userStore,
      options.alertingConfigSyncProvider,
      config.alerting?.externalRulerUid,
    )
    : undefined;
  if (options.enableBuiltInAlertRuleEvaluation && options.alertRuleEvaluationProvider) {
    throw new TypeError("Configure either alertRuleEvaluationProvider or enableBuiltInAlertRuleEvaluation");
  }
  if (options.enableBuiltInAlertRuleEvaluation && (!userStore || !options.resourceStore || !options.dataSourceStore)) {
    throw new TypeError("Built-in alert rule evaluation requires userStore, resourceStore, and dataSourceStore");
  }
  const alertRuleEvaluationProvider = options.alertRuleEvaluationProvider ?? (options.enableBuiltInAlertRuleEvaluation
    ? new DataSourceAlertRuleEvaluationProvider({
      dataSources: options.dataSourceStore!,
      queryRegistry: options.dataSourceQueryRegistry ?? createDefaultDataSourceQueryRegistry(),
    })
    : undefined);
  const alertRuleEvaluator = userStore && options.resourceStore && alertRuleEvaluationProvider
    ? new AlertRuleEvaluator({
      store: options.resourceStore,
      users: userStore,
      provider: alertRuleEvaluationProvider,
      ...(database instanceof SqliteDatabase ? { stateStore: new AlertRuleEvaluationStateStore(database) } : {}),
      ...(app.log ? { onError: (error) => app.log.error({ err: error }, "Alert rule evaluation failed") } : {}),
    })
    : undefined;

  if (userStore) {
    app.register(cookie);
  }

  app.get("/api/health", async (request, reply) => {
    const healthy = await databaseHealth.isHealthy();
    const response: HealthResponse = {
      database: healthy ? "ok" : "failing",
    };

    const showVersion = !config.anonymous.hideVersion || await authentication?.authenticate(
      request.headers.authorization,
      request.cookies?.[config.auth.loginCookieName],
    );
    if (showVersion) {
      response.version = config.build.version;
      response.commit = config.build.commit;
      if (config.build.enterpriseCommit) {
        response.enterpriseCommit = config.build.enterpriseCommit;
      }
    }

    return reply.code(healthy ? 200 : 503).send(response);
  });

  if (userStore) {
    app.register(async (identityApp) => {
      await registerIdentityRoutes(
        identityApp,
        userStore,
        config,
        options.serviceAccountStore,
        options.resourceStore,
        legacyQuotaService,
        signupVerificationStore,
        options.signupEmailProvider,
        passwordResetStore,
        options.passwordResetEmailProvider,
        organizationInviteStore,
        options.organizationInviteEmailProvider,
        emailUpdateVerificationStore,
        options.userEmailVerificationProvider,
        (identity) => canLookupOrganizationUsers(identity, options.teamStore, options.resourceStore),
        options.dataSourceStore,
        options.teamStore,
        provisioningApiAvailable,
      );
      if (authentication) {
        registerGrafanaLiveRoutes({
          app: identityApp,
          authentication,
          config,
          ...(options.resourceStore ? { resources: options.resourceStore } : {}),
          ...(options.teamStore ? { teams: options.teamStore } : {}),
          ...(options.dataSourceStore ? { dataSources: options.dataSourceStore } : {}),
          ...(options.liveChannelRegistry ? { channels: options.liveChannelRegistry } : {}),
          ...(options.liveDataSourceStreamProviderRegistry
            ? { dataSourceStreamProviders: options.liveDataSourceStreamProviderRegistry }
            : {}),
          ...(options.livePluginStreamProviderRegistry
            ? { pluginStreamProviders: options.livePluginStreamProviderRegistry }
            : {}),
          ...(options.liveService ? { service: options.liveService } : {}),
          ...(options.livePushProvider ? { pushProvider: options.livePushProvider } : {}),
        });
      }
      if (authentication && provisioningApiAvailable) {
        registerProvisioningQueryRoutes(
          identityApp,
          authentication,
          userStore,
          config,
          options.provisioningQueryProvider,
        );
        registerProvisioningActionRoutes(
          identityApp,
          authentication,
          userStore,
          config,
          provisioningActionProvider,
          options.resourceStore,
        );
      }
      if (options.teamStore) {
        registerTeamRoutes(identityApp, options.teamStore, userStore, config, options.serviceAccountStore);
      }
      if (options.dataSourceStore && authentication) {
        registerDataSourceRoutes(
          identityApp,
          options.dataSourceStore,
          userStore,
          authentication,
          config,
          options.dataSourceQueryRegistry ?? createDefaultDataSourceQueryRegistry(),
          options.dataSourceHealthRegistry ?? createDefaultDataSourceHealthRegistry(),
          options.dataSourceResourceRegistry ?? new DataSourceResourceRegistry(),
          options.dataSourceProxyRegistry ?? createDefaultDataSourceProxyRegistry(),
          dataSourcePluginRegistry,
          options.teamStore,
          options.serviceAccountStore,
          legacyQuotaService,
        );
      }
      const resources = [
        ...(options.serviceAccountStore ? [{
          name: "serviceaccounts",
          singularName: "serviceaccount",
          namespaced: true,
          kind: "ServiceAccount",
          verbs: ["create", "delete", "get", "list", "patch", "update"],
          shortNames: [],
        }] : []),
        ...(options.teamStore ? [{
          name: "teams",
          singularName: "team",
          namespaced: true,
          kind: "Team",
          verbs: ["create", "delete", "get", "list", "patch", "update"],
          shortNames: [],
        }] : []),
      ];
      if (resources.length > 0) {
        identityApp.get("/apis/iam.grafana.app/v0alpha1/", async (_request, reply) => reply.send({
          apiVersion: "v1",
          kind: "APIResourceList",
          groupVersion: "iam.grafana.app/v0alpha1",
          resources,
        }));
      }
    });
  }

  if (userStore && options.resourceStore) {
    app.register(async (resourceApp) => {
      await registerResourceRoutes(
        resourceApp,
        options.resourceStore!,
        userStore,
        config,
        options.serviceAccountStore,
        options.receiverIntegrationTestRegistry ?? new ReceiverIntegrationTestRegistry(),
        options.dataSourceStore,
        options.teamStore,
        options.globalHybridSearchProvider,
        options.pluginMetadataProvider,
        options.advisorCheckProvider,
        alertingConfigSyncWorker,
        options.historianQueryProvider,
        legacyQuotaService,
      );
      if (authentication) {
        registerSnapshotRoutes(
          resourceApp,
          options.resourceStore!,
          authentication,
          userStore,
          config,
          options.teamStore,
        );
        registerDashboardPreferencesRoutes(
          resourceApp,
          options.resourceStore!,
          authentication,
          userStore,
          config,
          options.teamStore,
          options.dashboardMinimumRefreshIntervalProvider,
        );
        registerPreferencesRoutes(
          resourceApp,
          options.resourceStore!,
          authentication,
          userStore,
          config,
          options.teamStore,
        );
      }
    });
  }

  app.addHook("onReady", async () => {
    alertingConfigSyncWorker?.start();
    alertRuleEvaluator?.start();
  });
  app.addHook("onClose", async () => {
    alertingConfigSyncWorker?.stop();
    await alertRuleEvaluator?.stop();
    await database.close?.();
  });

  return app;
}
