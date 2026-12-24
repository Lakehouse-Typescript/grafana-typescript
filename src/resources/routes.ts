import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parse as parseYaml } from "yaml";

import { DEFAULT_PROVISIONING_MAX_FILE_SIZE_BYTES, type GrafanaConfig } from "../config.js";
import { AuthenticationService, type AuthenticatedIdentity } from "../identity/authentication.js";
import { UserStoreError } from "../error-definitions.js";
import type { LegacyQuotaService } from "../identity/quota-service.js";
import type { ServiceAccountStore } from "../identity/service-account-store.js";
import type { TeamStore } from "../identity/team-store.js";
import type { UserStore } from "../identity/user-store.js";
import {
  alertRuleDefinition,
  configDefinition,
  ensureAlertingRuleCanBeDeleted,
  recordingRuleDefinition,
  ruleSequenceDefinition,
  validateAlertingResourceBody,
  validateAlertingConfigResourceBody,
  validateAlertingConfigStatus,
  validateAlertingStatus,
} from "./alerting.js";
import {
  annotationResourceDefinitions,
  canAccessAnnotationScope,
  isAnnotationDefinition,
  registerAnnotationCustomRoutes,
  registerLegacyAnnotationRoutes,
  stampAnnotationActor,
  validateAnnotationResourceBody,
  validateAnnotationStatus,
  validateAnnotationUpdate,
} from "./annotations.js";
import {
  correlationDefinition,
  isCorrelationDefinition,
  registerCorrelationDiscovery,
  validateCorrelationResourceBody,
} from "./correlations.js";
import {
  isLogsDrilldownDefinition,
  logsDrilldownResourceDefinitions,
  registerLogsDrilldownDiscovery,
  validateLogsDrilldownResourceBody,
  validateLogsDrilldownStatus,
} from "./logs-drilldown.js";
import {
  notificationConfigDefinition,
  notificationAlphaResourceDefinitions,
  notificationResourceDefinitions,
  validateNotificationResourceBody,
  validateNotificationStatus,
} from "./notifications.js";
import {
  isPlaylistDefinition,
  playlistDefinition,
  playlistResourceDefinitions,
  registerLegacyPlaylistRoutes,
  validatePlaylistResourceBody,
  validatePlaylistStatus,
} from "./playlists.js";
import {
  isShortURLAdministrator,
  isShortURLDefinition,
  registerShortURLRoutes,
  shortURLDefinition,
  validateShortURLResourceBody,
  validateShortURLStatus,
} from "./short-urls.js";
import {
  canAccessStars,
  isStarsAdministrator,
  isStarsDefinition,
  normalizeStarsSpec,
  starsDefinition,
  updateStarInSpec,
  userStarsName,
  validateStarsResourceBody,
} from "./collections.js";
import {
  canAccessUserStorage,
  isUserStorageAdministrator,
  isUserStorageDefinition,
  registerUserStorageDiscovery,
  userStorageDefinition,
  validateUserStorageResourceBody,
} from "./user-storage.js";
import {
  createReceiverResourceDefinition,
  integrationTypeSchemaList,
  resolveReceiverIntegrationForTest,
  validateReceiverResourceBody,
} from "./receivers.js";
import {
  isNotebookDefinition,
  isVariableDefinition,
  notebookDefinition,
  validateNotebookResourceBody,
  validateVariableResourceBody,
  variableDefinitions,
  variableV2Definition,
} from "./dashboard-kinds.js";
import { dashboardPreferencesDefinition } from "./dashboard-preferences.js";
import { getMergedPreferences } from "./preferences.js";
import { snapshotDefinition } from "./snapshots.js";
import {
  ReceiverIntegrationTestRegistry,
  type ReceiverIntegrationTestContext,
} from "./receiver-testing.js";
import { globalSearchResources, parseGlobalHybridSearchQuery, searchResources, type GlobalHybridSearchProvider } from "./search.js";
import {
  classicDashboardToV2Spec,
  v2DashboardToClassicSpec,
  type ClassicDashboardLibraryPanel,
} from "./classic-dashboard.js";
import type { DataSourceStore } from "../datasources/store.js";
import { wildcardPath } from "../request-parameters.js";
import {
  ResourceStore,
  ResourceStoreError,
  mergeResourcePatch,
  mergePatch,
  type ApiResource,
  type DashboardVersionSnapshot,
  type ResourceDefinition,
  type ResourceAccessGrantInput,
} from "./resource-store.js";
import {
  PluginMetaRegistry,
  isPluginDefinition,
  pluginDefinition,
  validatePluginResourceBody,
  validatePluginStatus,
  type PluginMetadataProvider,
} from "./plugins.js";
import { ensureNestingDepth } from "./nesting.js";
import {
  createResourcePermissionResolver,
  dashboardAccessInfo,
  effectiveResourcePermission,
  permissionAllows,
  resourceAccessGrants,
  type ResourcePermissionResolver,
} from "./permissions.js";
import {
  libraryPanelAlphaDefinition,
  libraryPanelDefinition,
  validateLibraryPanelResource,
  validateLibraryPanelStatus,
} from "./library-panels.js";
import { connectedLibraryPanelUIDs, registerLegacyLibraryPanelRoutes } from "./legacy-library-panels.js";
import {
  advisorCheckDefinition,
  advisorCheckTypeDefinition,
  advisorCheckRetryAnnotation,
  processAdvisorCheck,
  advisorCheckTypeBody,
  validateAdvisorResourceBody,
  validateAdvisorStatus,
  type AdvisorCheckProvider,
} from "./advisor.js";
import { getAdvisorTranslations } from "./advisor-translations.js";
import type { AlertingConfigSyncWorker } from "./alerting-config-sync.js";
import {
  investigationDefinition,
  investigationIndexDefinition,
  registerInvestigationsDiscovery,
  validateInvestigationResourceBody,
} from "./investigations.js";
import {
  historianDummyDefinition,
  isHistorianDummyDefinition,
  registerHistorianDiscovery,
  validateHistorianDummyResourceBody,
  validateHistorianDummyStatus,
  validateNotificationAlertsRequest,
  validateNotificationQueryRequest,
  type HistorianQueryProvider,
} from "./historian.js";
import {
  provisioningGroup,
  provisioningVersions,
  provisioningActionRoutes,
  isProvisioningDefinition,
  provisioningResourceDefinitions,
  validateProvisioningResourceBody,
  validateProvisioningResourceStatus,
  validateProvisioningActionBody,
  validateProvisioningSettingsResponse,
  validateProvisioningStatsResponse,
  type ProvisioningQueryProvider,
  type ProvisioningActionProvider,
} from "./provisioning.js";

interface ResourceParams {
  namespace: string;
  name?: string;
}

interface LegacyDashboardParams {
  uid: string;
}

interface LegacyFolderParams {
  uid: string;
}

interface LegacyFolderQuery {
  limit?: string;
  page?: string;
  parentUid?: string;
  permission?: string;
}

interface LegacyFolderDeleteQuery {
  forceDeleteRules?: string;
}

interface LegacyDashboardSaveBody {
  dashboard?: unknown;
  folderUid?: unknown;
  message?: unknown;
  overwrite?: unknown;
}

interface ResourceQuery {
  limit?: string;
  continue?: string;
  labelSelector?: string;
  fieldSelector?: string;
}

interface QuotaUsageQuery {
  group?: string;
  resource?: string;
}

interface ResourceBody {
  [key: string]: unknown;
}

const folderDefinition: ResourceDefinition = {
  group: "folder.grafana.app",
  version: "v1",
  resource: "folders",
  kind: "Folder",
};

const dashboardDefinition: ResourceDefinition = {
  group: "dashboard.grafana.app",
  version: "v2",
  resource: "dashboards",
  kind: "Dashboard",
  includeStatus: true,
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

/** Go clients send null for a field that they leave out, so the legacy routes read both the same way. */
function withoutNullFields(value: unknown): Record<string, unknown> | null {
  const record = asRecord(value);
  return record && Object.fromEntries(Object.entries(record).filter(([, entry]) => entry !== null));
}

function legacySearchValues(query: unknown, name: string): string[] {
  const value = asRecord(query)?.[name];
  const values = Array.isArray(value) ? value : [value];
  return values.filter((item): item is string => typeof item === "string");
}

function legacySearchValue(query: unknown, name: string): string {
  return legacySearchValues(query, name)[0] ?? "";
}

function legacySearchInteger(value: string, fallback: number): number {
  if (!/^-?\d+$/.test(value)) {
    return fallback;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : value.startsWith("-") ? Number.MIN_SAFE_INTEGER : Number.MAX_SAFE_INTEGER;
}

function unauthorized(reply: FastifyReply, basicAuthEnabled: boolean) {
  if (basicAuthEnabled) {
    reply.header("WWW-Authenticate", 'Basic realm="Grafana"');
  }
  return reply.code(401).send({
    kind: "Status",
    apiVersion: "v1",
    metadata: {},
    status: "Failure",
    reason: "Unauthorized",
    code: 401,
    message: "Authentication is required",
  });
}

function forbidden(reply: FastifyReply) {
  return reply.code(403).send({
    kind: "Status",
    apiVersion: "v1",
    metadata: {},
    status: "Failure",
    reason: "Forbidden",
    code: 403,
    message: "The authenticated user does not have access to this organization or resource",
  });
}

function organizationNotFound(reply: FastifyReply, namespace: string) {
  return reply.code(404).send({
    kind: "Status",
    apiVersion: "v1",
    metadata: {},
    status: "Failure",
    reason: "NotFound",
    code: 404,
    message: `Organization namespace ${namespace} was not found`,
  });
}

function namespaceOrganizationId(namespace: string): number | null {
  if (namespace === "default") {
    return 1;
  }
  const match = /^org-([1-9][0-9]*)$/.exec(namespace);
  if (!match) {
    return null;
  }
  const organizationId = Number(match[1]);
  return Number.isSafeInteger(organizationId) ? organizationId : null;
}

function replaceApiVersion(value: unknown, source: string, target: string): unknown {
  if (value === source) {
    return target;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => replaceApiVersion(entry, source, target));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, replaceApiVersion(entry, source, target)]),
    );
  }
  return value;
}

interface ApiVersionAliasOptions {
  allowedMethodsForPath?: (path: string) => readonly string[] | null;
  paths?: readonly string[];
  transformRequest?: (value: unknown, path: string, method: string) => unknown;
  transformPatch?: (value: unknown, existingValue: unknown, path: string) => unknown;
  transformResponse?: (value: unknown, path: string, method: string) => unknown;
}

function registerApiVersionAlias(
  app: FastifyInstance,
  group: string,
  aliasVersion: string,
  preferredVersion: string,
  options: ApiVersionAliasOptions = {},
): void {
  const aliasRoot = `/apis/${group}/${aliasVersion}`;
  const preferredRoot = `/apis/${group}/${preferredVersion}`;
  const aliasApiVersion = `${group}/${aliasVersion}`;
  const preferredApiVersion = `${group}/${preferredVersion}`;
  const proxy = async (request: FastifyRequest, reply: FastifyReply) => {
    const queryIndex = request.url.indexOf("?");
    const requestPath = queryIndex < 0 ? request.url : request.url.slice(0, queryIndex);
    const routePath = requestPath.slice(aliasRoot.length) || "/";
    if (options.allowedMethodsForPath) {
      const allowedMethods = options.allowedMethodsForPath(routePath);
      if (!allowedMethods) {
        return reply.code(404).send({
          apiVersion: "v1",
          kind: "Status",
          metadata: {},
          status: "Failure",
          reason: "NotFound",
          code: 404,
          message: `The requested resource was not found for ${aliasApiVersion}`,
        });
      }
      if (!allowedMethods.includes(request.method)) {
        return reply.header("Allow", allowedMethods.join(", ")).code(405).send({
          apiVersion: "v1",
          kind: "Status",
          metadata: {},
          status: "Failure",
          reason: "MethodNotAllowed",
          code: 405,
          message: `The requested method is not supported for ${aliasApiVersion}`,
        });
      }
    }
    const suffix = request.url.slice(aliasRoot.length);
    const normalizedSuffix = suffix === "" || suffix.startsWith("?") ? `/${suffix}` : suffix;
    const headers: Record<string, string | string[]> = {};
    for (const name of ["accept", "authorization", "cookie", "content-type", "if-match", "if-none-match", "x-grafana-org-id"]) {
      const value = request.headers[name];
      if (typeof value === "string" || Array.isArray(value)) {
        headers[name] = value;
      }
    }
    let requestPayload: string | undefined;
    if (request.body !== undefined) {
      let payload = replaceApiVersion(request.body, aliasApiVersion, preferredApiVersion);
      let transformedPatch = false;
      if (request.method === "PATCH" && options.transformPatch) {
        const existingResponse = await app.inject({
          method: "GET",
          url: preferredRoot + normalizedSuffix,
          headers,
        });
        if (
          existingResponse.statusCode === 200 &&
          String(existingResponse.headers["content-type"] ?? "").includes("application/json")
        ) {
          try {
            let existingValue = replaceApiVersion(existingResponse.json(), preferredApiVersion, aliasApiVersion);
            if (options.transformResponse) {
              existingValue = options.transformResponse(existingValue, routePath, "GET");
            }
            payload = options.transformPatch(payload, existingValue, routePath);
            transformedPatch = true;
          } catch {
            transformedPatch = false;
          }
        }
      }
      if (!transformedPatch && options.transformRequest) {
        payload = options.transformRequest(payload, routePath, request.method);
      }
      requestPayload = JSON.stringify(payload);
    }
    if (requestPayload !== undefined && headers["content-type"] === undefined) {
      headers["content-type"] = "application/json";
    }
    const response = await app.inject({
      method: request.method as "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
      url: preferredRoot + normalizedSuffix,
      headers,
      ...(requestPayload === undefined ? {} : { payload: requestPayload }),
    });
    for (const name of ["content-type", "cache-control", "last-modified", "retry-after", "location", "vary", "allow", "www-authenticate", "set-cookie"]) {
      const value = response.headers[name];
      if (value !== undefined) {
        const forwardedValue = name === "location" && typeof value === "string"
          ? value.replaceAll(preferredApiVersion, aliasApiVersion)
          : value;
        reply.header(name, forwardedValue);
      }
    }
    let responsePayload: unknown = response.body;
    if (String(response.headers["content-type"] ?? "").includes("application/json")) {
      try {
        responsePayload = replaceApiVersion(response.json(), preferredApiVersion, aliasApiVersion);
        if (options.transformResponse) {
          responsePayload = options.transformResponse(responsePayload, routePath, request.method);
        }
      } catch {
        responsePayload = response.body;
      }
    }
    return reply.code(response.statusCode).send(responsePayload);
  };
  if (options.paths) {
    for (const path of options.paths) {
      if (path === "/") {
        app.all(aliasRoot, proxy);
      } else {
        app.all(`${aliasRoot}${path}`, proxy);
      }
    }
  } else {
    app.all(aliasRoot, proxy);
    app.all(`${aliasRoot}/*`, proxy);
  }
}

const dashboardResourceAliasPaths = [
  "/namespaces/:namespace/dashboards",
  "/namespaces/:namespace/dashboards/search",
  "/namespaces/:namespace/dashboards/search/hybrid",
  "/namespaces/:namespace/dashboards/trash",
  "/namespaces/:namespace/dashboards/:name",
  "/namespaces/:namespace/dashboards/:name/dto",
] as const;

function dashboardV2alpha1AllowedMethods(path: string): readonly string[] | null {
  const normalizedPath = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
  if (normalizedPath === "/") {
    return ["GET"];
  }
  if (/^\/namespaces\/[^/]+\/dashboards$/.test(normalizedPath)) {
    return ["GET", "POST"];
  }
  if (/^\/namespaces\/[^/]+\/dashboards\/search(?:\/hybrid)?$/.test(normalizedPath)) {
    return ["POST"];
  }
  if (/^\/namespaces\/[^/]+\/dashboards\/trash$/.test(normalizedPath)) {
    return ["POST"];
  }
  if (/^\/namespaces\/[^/]+\/dashboards\/[^/]+$/.test(normalizedPath)) {
    return ["GET", "PUT", "PATCH", "DELETE"];
  }
  if (/^\/namespaces\/[^/]+\/dashboards\/[^/]+\/dto$/.test(normalizedPath)) {
    return ["GET"];
  }
  return null;
}

function folderV1beta1AllowedMethods(path: string): readonly string[] | null {
  const normalizedPath = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
  if (normalizedPath === "/") {
    return ["GET"];
  }
  if (/^\/namespaces\/[^/]+\/folders$/.test(normalizedPath)) {
    return ["GET", "POST"];
  }
  if (/^\/namespaces\/[^/]+\/folders\/search(?:\/hybrid)?$/.test(normalizedPath)) {
    return ["POST"];
  }
  if (/^\/namespaces\/[^/]+\/folders\/[^/]+$/.test(normalizedPath)) {
    return ["GET", "PUT", "PATCH", "DELETE"];
  }
  if (/^\/namespaces\/[^/]+\/folders\/[^/]+\/(?:access|children|counts|parents)$/.test(normalizedPath)) {
    return ["GET"];
  }
  if (/^\/namespaces\/[^/]+\/folders\/[^/]+\/status$/.test(normalizedPath)) {
    return ["GET", "PUT", "PATCH"];
  }
  return null;
}

type DashboardAlphaDirection = "to-v2" | "to-v2alpha1";

const dashboardAlphaVariableKinds = new Set([
  "QueryVariable",
  "TextVariable",
  "ConstantVariable",
  "DatasourceVariable",
  "IntervalVariable",
  "CustomVariable",
  "GroupByVariable",
  "AdhocVariable",
  "SwitchVariable",
]);

interface DashboardAlphaDataQueryResult {
  query: unknown;
  datasource?: Record<string, unknown>;
  omitQuery?: boolean;
}

function transformDashboardDataQueryForV2alpha1(
  value: unknown,
  datasourceValue: unknown,
  direction: DashboardAlphaDirection,
): DashboardAlphaDataQueryResult {
  const query = asRecord(value);
  const datasource = asRecord(datasourceValue);
  if (direction === "to-v2") {
    const existingDatasource = asRecord(query?.datasource);
    const group = typeof datasource?.type === "string" && datasource.type !== ""
      ? datasource.type
      : query?.kind === "DataQuery"
        ? typeof query.group === "string" ? query.group : ""
        : typeof query?.kind === "string" ? query.kind : "";
    const datasourceName = typeof datasource?.uid === "string"
      ? datasource.uid
      : typeof existingDatasource?.name === "string" ? existingDatasource.name : undefined;
    const hasDatasource = datasource !== null || existingDatasource !== null;
    return {
      query: {
        kind: "DataQuery",
        group,
        version: "v0",
        ...(hasDatasource ? { datasource: datasourceName === undefined ? {} : { name: datasourceName } } : {}),
        spec: asRecord(query?.spec) ?? {},
      },
    };
  }

  if (!query || query.kind !== "DataQuery") {
    return { query: value };
  }
  const group = typeof query.group === "string" ? query.group : "";
  const querySpec = asRecord(query.spec) ?? {};
  const queryDatasource = asRecord(query.datasource);
  const hasDatasourceName = typeof queryDatasource?.name === "string";
  const legacyDatasource = hasDatasourceName
    ? { type: group, uid: queryDatasource.name }
    : undefined;
  if (Object.keys(querySpec).length === 0 && legacyDatasource === undefined) {
    return { query: undefined, omitQuery: true };
  }
  return {
    query: { kind: group, spec: querySpec },
    ...(legacyDatasource ? { datasource: legacyDatasource } : {}),
  };
}

function transformDashboardAlphaQuerySpec(
  value: Record<string, unknown>,
  parentKind: string,
  direction: DashboardAlphaDirection,
): Record<string, unknown> {
  const transformed = Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "query" && key !== "datasource")
      .map(([key, entry]) => [key, transformDashboardAlphaResources(entry, direction, parentKind, key)]),
  );
  const hasQuery = Object.hasOwn(value, "query");
  if (direction === "to-v2") {
    const result = transformDashboardDataQueryForV2alpha1(
      hasQuery ? value.query : undefined,
      value.datasource,
      direction,
    );
    transformed.query = result.query;
    return transformed;
  }

  if (hasQuery) {
    const result = transformDashboardDataQueryForV2alpha1(value.query, value.datasource, direction);
    if (result.omitQuery && parentKind !== "AnnotationQuery") {
      const query = asRecord(value.query);
      transformed.query = {
        kind: typeof query?.group === "string" ? query.group : "",
        spec: asRecord(query?.spec) ?? {},
      };
    } else if (result.omitQuery) {
      delete transformed.query;
    } else {
      transformed.query = result.query;
    }
    if (result.datasource) {
      transformed.datasource = result.datasource;
    }
  }
  if (parentKind === "AnnotationQuery") {
    delete transformed.placement;
  }
  if (parentKind === "PanelQuery" && transformed.conditionalRendering !== undefined) {
    delete transformed.conditionalRendering;
  }
  if (parentKind === "QueryVariable") {
    delete transformed.origin;
  }
  return transformed;
}

function transformDashboardAlphaVariable(value: Record<string, unknown>, direction: DashboardAlphaDirection): Record<string, unknown> {
  if (value.kind !== "GroupByVariable" && value.kind !== "AdhocVariable") {
    return value;
  }
  const spec = asRecord(value.spec);
  if (!spec) {
    return value;
  }
  if (direction === "to-v2") {
    const source = asRecord(spec.datasource);
    if (!source && (typeof value.group === "string" || asRecord(value.datasource))) {
      return value;
    }
    const transformedSpec = { ...spec };
    delete transformedSpec.datasource;
    return {
      ...value,
      group: typeof source?.type === "string" ? source.type : "",
      datasource: typeof source?.uid === "string" ? { name: source.uid } : {},
      spec: transformedSpec,
    };
  }
  const datasource = asRecord(value.datasource);
  const group = typeof value.group === "string" ? value.group : "";
  const hasName = typeof datasource?.name === "string";
  const transformed: Record<string, unknown> = { ...value, spec: { ...spec } };
  delete transformed.group;
  delete transformed.datasource;
  const transformedSpec = transformed.spec as Record<string, unknown>;
  if (group !== "" || hasName) {
    transformedSpec.datasource = {
      type: group,
      ...(hasName ? { uid: datasource!.name } : {}),
    };
  }
  return transformed;
}

function transformDashboardVizConfigForV2alpha1(value: unknown, direction: DashboardAlphaDirection): unknown {
  const vizConfig = asRecord(value);
  const spec = asRecord(vizConfig?.spec);
  if (!vizConfig || !spec) {
    return value;
  }
  if (direction === "to-v2") {
    if (vizConfig.kind === "VizConfig") {
      return value;
    }
    const transformedSpec = { ...spec };
    const version = typeof transformedSpec.pluginVersion === "string" ? transformedSpec.pluginVersion : "";
    delete transformedSpec.pluginVersion;
    return {
      kind: "VizConfig",
      group: typeof vizConfig.kind === "string" ? vizConfig.kind : "",
      version,
      spec: transformedSpec,
    };
  }
  if (vizConfig.kind !== "VizConfig") {
    return value;
  }
  const transformedSpec = { ...spec };
  transformedSpec.pluginVersion = typeof vizConfig.version === "string" ? vizConfig.version : "";
  return {
    kind: typeof vizConfig.group === "string" ? vizConfig.group : "",
    spec: transformedSpec,
  };
}

function transformDashboardAlphaResources(
  value: unknown,
  direction: DashboardAlphaDirection,
  parentKind?: string,
  key?: string,
): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => transformDashboardAlphaResources(entry, direction, parentKind, key));
  }
  const record = asRecord(value);
  if (!record) {
    return value;
  }
  const activeKind = typeof record.kind === "string" ? record.kind : parentKind;
  if (
    key === "spec" &&
    (parentKind === "PanelQuery" || parentKind === "AnnotationQuery" || parentKind === "QueryVariable")
  ) {
    return transformDashboardAlphaQuerySpec(record, parentKind, direction);
  }

  const transformed = Object.fromEntries(
    Object.entries(record).map(([entryKey, entry]) => [
      entryKey,
      transformDashboardAlphaResources(entry, direction, activeKind, entryKey),
    ]),
  );
  if (key === "layout") {
    return transformDashboardLayoutForV2beta1(transformed);
  }
  if (key === "vizConfig") {
    return transformDashboardVizConfigForV2alpha1(transformed, direction);
  }
  if (key === "queryOptions") {
    delete transformed.timeTo;
  }
  if (key === "spec") {
    if (parentKind === "Dashboard") {
      delete transformed.preferences;
      delete transformed.prompts;
    } else if (parentKind === "RowsLayoutRow" || parentKind === "TabsLayoutTab") {
      delete transformed.annotations;
      delete transformed.prompts;
      delete transformed.variables;
    } else if (parentKind && dashboardAlphaVariableKinds.has(parentKind)) {
      delete transformed.origin;
    }
  }
  if (key === "links" && parentKind === "Dashboard") {
    const link = asRecord(transformed);
    if (link) {
      const sanitized = { ...link };
      delete sanitized.origin;
      return sanitized;
    }
  }
  let result = transformed;
  if (record.kind === "Panel") {
    result = transformDashboardPanelForV2beta1(
      result,
      direction === "to-v2" ? "to-v2" : "to-v2beta1",
    ) as Record<string, unknown>;
  }
  if (record.kind === "GroupByVariable" || record.kind === "AdhocVariable") {
    result = transformDashboardAlphaVariable(result, direction);
  }
  if (record.kind === "IntervalVariable") {
    const variable = asRecord(result);
    const spec = asRecord(variable?.spec);
    if (variable && spec) {
      result = {
        ...variable,
        spec: { ...spec, refresh: direction === "to-v2" ? "onTimeRangeChanged" : "load" },
      };
    }
  }
  return result;
}

function dashboardV2alpha1RequestTransform(value: unknown, path: string, method: string): unknown {
  const normalizedPath = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
  const isDashboardWrite = (
    method === "POST" && /^\/namespaces\/[^/]+\/dashboards$/.test(normalizedPath)
  ) || (
    ["PUT", "PATCH"].includes(method) && /^\/namespaces\/[^/]+\/dashboards\/[^/]+$/.test(normalizedPath)
  );
  if (!isDashboardWrite) {
    return value;
  }
  return transformDashboardAlphaResources(value, "to-v2", "Dashboard") as unknown;
}

function dashboardV2alpha1ResponseTransform(value: unknown, path: string): unknown {
  const record = asRecord(value);
  if (path === "/" && record && Array.isArray(record.resources)) {
    return {
      ...record,
      resources: record.resources.filter((resource) => asRecord(resource)?.name === "dashboards"),
      groupVersion: "dashboard.grafana.app/v2alpha1",
    };
  }
  return transformDashboardAlphaResources(value, "to-v2alpha1");
}

function dashboardV2alpha1PatchTransform(value: unknown, existingValue: unknown): unknown {
  const patch = asRecord(value);
  const existing = asRecord(existingValue);
  if (!patch || !existing) {
    return value;
  }
  // Merge in the alpha shape so its split datasource fields stay attached to the query.
  const merged = mergePatch(existing, patch);
  merged.apiVersion = "dashboard.grafana.app/v2";
  return transformDashboardAlphaResources(merged, "to-v2", "Dashboard");
}

function transformDashboardLayoutForV2beta1(value: unknown): unknown {
  const layout = asRecord(value);
  const spec = asRecord(layout?.spec);
  if (!layout || !spec) {
    return value;
  }
  const transformedSpec = { ...spec };
  if (layout.kind === "AutoGridLayout") {
    for (const key of ["fitContent", "matchRowHeights", "maxHeight", "maxHeightMode", "minHeight", "minHeightMode"]) {
      delete transformedSpec[key];
    }
    if (Array.isArray(spec.items)) {
      transformedSpec.items = spec.items.map((value) => {
        const item = asRecord(value);
        const itemSpec = asRecord(item?.spec);
        if (!item || !itemSpec) {
          return value;
        }
        const transformedItemSpec = { ...itemSpec };
        delete transformedItemSpec.fitContent;
        return { ...item, spec: transformedItemSpec };
      });
    }
  } else if (layout.kind === "RowsLayout" && Array.isArray(spec.rows)) {
    transformedSpec.rows = spec.rows.map((value) => {
      const row = asRecord(value);
      const rowSpec = asRecord(row?.spec);
      return row && rowSpec
        ? { ...row, spec: { ...rowSpec, layout: transformDashboardLayoutForV2beta1(rowSpec.layout) } }
        : value;
    });
  } else if (layout.kind === "TabsLayout" && Array.isArray(spec.tabs)) {
    transformedSpec.tabs = spec.tabs.map((value) => {
      const tab = asRecord(value);
      const tabSpec = asRecord(tab?.spec);
      return tab && tabSpec
        ? { ...tab, spec: { ...tabSpec, layout: transformDashboardLayoutForV2beta1(tabSpec.layout) } }
        : value;
    });
  }
  return { ...layout, spec: transformedSpec };
}

function rulesAlertingV0alpha1AllowedMethods(path: string): readonly string[] | null {
  const normalizedPath = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
  if (normalizedPath === "/") {
    return ["GET"];
  }
  if (/^\/namespaces\/[^/]+\/(?:alertrules|recordingrules|rulesequences)$/.test(normalizedPath)) {
    return ["GET", "POST", "DELETE"];
  }
  if (/^\/namespaces\/[^/]+\/(?:alertrules|recordingrules|rulesequences)\/search$/.test(normalizedPath)) {
    return ["POST"];
  }
  if (/^\/namespaces\/[^/]+\/(?:alertrules|recordingrules|rulesequences)\/[^/]+$/.test(normalizedPath)) {
    return ["GET", "PUT", "PATCH", "DELETE"];
  }
  if (/^\/namespaces\/[^/]+\/(?:alertrules|recordingrules|rulesequences)\/[^/]+\/status$/.test(normalizedPath)) {
    return ["GET", "PUT", "PATCH"];
  }
  return null;
}

const rulesAlertingV0alpha1AliasPaths = [
  "/",
  "/namespaces/:namespace/alertrules",
  "/namespaces/:namespace/alertrules/search",
  "/namespaces/:namespace/alertrules/:name",
  "/namespaces/:namespace/alertrules/:name/status",
  "/namespaces/:namespace/recordingrules",
  "/namespaces/:namespace/recordingrules/search",
  "/namespaces/:namespace/recordingrules/:name",
  "/namespaces/:namespace/recordingrules/:name/status",
  "/namespaces/:namespace/rulesequences",
  "/namespaces/:namespace/rulesequences/search",
  "/namespaces/:namespace/rulesequences/:name",
  "/namespaces/:namespace/rulesequences/:name/status",
] as const;

function transformAlertingApiResources(value: unknown, direction: "to-v1beta1" | "to-v0alpha1"): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => transformAlertingApiResources(entry, direction));
  }
  const record = asRecord(value);
  if (!record) {
    return value;
  }
  const transformed = Object.fromEntries(
    Object.entries(record).map(([key, entry]) => [key, transformAlertingApiResources(entry, direction)]),
  );
  const spec = asRecord(transformed.spec);
  if (transformed.kind === "RuleSequence" && spec) {
    if (direction === "to-v1beta1" && Object.hasOwn(spec, "alertingRules")) {
      spec.alertRules = spec.alertingRules;
      delete spec.alertingRules;
    } else if (direction === "to-v0alpha1" && Object.hasOwn(spec, "alertRules")) {
      spec.alertingRules = spec.alertRules;
      delete spec.alertRules;
    }
  }
  if (direction === "to-v1beta1" && transformed.kind === "AlertRule" && spec) {
    const settings = asRecord(spec.notificationSettings);
    if (settings && (typeof settings.type !== "string" || settings.type === "")) {
      settings.type = "SimplifiedRouting";
    }
  }
  const targetApiVersion = direction === "to-v1beta1"
    ? "rules.alerting.grafana.app/v1beta1"
    : "rules.alerting.grafana.app/v0alpha1";
  if (spec && ["AlertRule", "RecordingRule", "RuleSequence"].includes(String(transformed.kind))) {
    transformed.apiVersion = targetApiVersion;
  }
  return transformed;
}

function rulesAlertingV0alpha1RequestTransform(value: unknown): unknown {
  return transformAlertingApiResources(value, "to-v1beta1");
}

function rulesAlertingV0alpha1ResponseTransform(value: unknown, path: string): unknown {
  const transformed = transformAlertingApiResources(value, "to-v0alpha1");
  const resourceList = asRecord(transformed);
  if (path === "/" && resourceList && Array.isArray(resourceList.resources)) {
    const resources = resourceList.resources.filter((item) => asRecord(item)?.name !== configDefinition.resource);
    resources.push({
      name: configDefinition.resource,
      singularName: "config",
      namespaced: true,
      kind: configDefinition.kind,
      verbs: ["create", "delete", "deletecollection", "get", "list", "patch", "update"],
      shortNames: [],
    });
    resources.push({
      name: `${configDefinition.resource}/status`,
      singularName: "",
      namespaced: true,
      kind: configDefinition.kind,
      verbs: ["get", "patch", "update"],
      shortNames: [],
    });
    resources.sort((left, right) => String(asRecord(left)?.name).localeCompare(String(asRecord(right)?.name)));
    return { ...resourceList, resources };
  }
  return transformed;
}

function rulesAlertingV0alpha1PatchTransform(value: unknown, existingValue: unknown): unknown {
  const patch = asRecord(value);
  const existing = asRecord(existingValue);
  if (!patch || !existing) {
    return rulesAlertingV0alpha1RequestTransform(value);
  }
  return rulesAlertingV0alpha1RequestTransform(mergePatch(existing, patch));
}

function validateAlertingCompatibilitySearchQuery(query: Record<string, unknown>): void {
  const allowed = new Set(["apiVersion", "kind", "where", "labelSelector", "sort", "fields", "facets", "facetLimit", "limit", "continue"]);
  const unknown = Object.keys(query).find((key) => !allowed.has(key));
  if (unknown) {
    throw new ResourceStoreError(422, "Invalid", `Unknown search query field ${unknown}`, { field: unknown });
  }
  if (query.apiVersion !== undefined && query.apiVersion !== "search.grafana.app/v0alpha1") {
    throw new ResourceStoreError(422, "Invalid", "apiVersion must identify search.grafana.app/v0alpha1", { field: "apiVersion" });
  }
  if (query.kind !== undefined && query.kind !== "SearchQuery") {
    throw new ResourceStoreError(422, "Invalid", "kind must identify SearchQuery", { field: "kind" });
  }
  const inspectWhere = (value: unknown): void => {
    const where = asRecord(value);
    if (!where) {
      return;
    }
    if (where.and !== undefined && Array.isArray(where.and)) {
      where.and.forEach(inspectWhere);
      return;
    }
    if (where.range !== undefined || where.exists !== undefined || where.or !== undefined || where.not !== undefined) {
      throw new ResourceStoreError(422, "Invalid", "The alerting search route supports text, filter, and regex predicates", { field: "where" });
    }
    const leaf = asRecord(where.filter);
    if (leaf) {
      if (leaf.operator === "All") {
        throw new ResourceStoreError(422, "Invalid", "where.filter operator All is not supported", { field: "where.filter.operator" });
      }
      if (leaf.operator === "NotIn" && !["labels", "state", "health"].includes(String(leaf.field))) {
        throw new ResourceStoreError(422, "Invalid", "where.filter operator NotIn is not supported for this field", {
          field: "where.filter.operator",
        });
      }
    }
    const regex = asRecord(where.regex);
    if (regex && regex.field !== "labels") {
      throw new ResourceStoreError(422, "Invalid", "where.regex is supported for labels", { field: "where.regex.field" });
    }
  };
  inspectWhere(query.where);
}

function registerLegacyAlertingSearchRoutes(
  app: FastifyInstance,
  store: ResourceStore,
  authentication: AuthenticationService,
  users: UserStore,
  config: GrafanaConfig,
  teams: TeamStore | undefined,
): void {
  const routes = [
    { name: "searchAlertRules", definition: alertRuleDefinition },
    { name: "searchRecordingRules", definition: recordingRuleDefinition },
  ] as const;
  for (const { name, definition } of routes) {
    app.post<{ Params: ResourceParams; Body: unknown }>(
      `/apis/${definition.group}/v0alpha1/namespaces/:namespace/${name}`,
      async (request, reply) => {
        const identity = await authorize(request, reply, authentication, users, config, "read");
        if (!identity) {
          return reply;
        }
        try {
          const query = asRecord(request.body);
          if (!query) {
            throw new ResourceStoreError(400, "Invalid", "The search request body must be an object");
          }
          validateAlertingCompatibilitySearchQuery(query);
          const permissionFor = createResourcePermissionResolver(store, teams, identity, folderDefinition, request.params.namespace);
          return reply.send(searchResources(
            store,
            definition,
            request.params.namespace,
            query,
            (resource) => permissionAllows(permissionFor(definition, resource), "read"),
          ));
        } catch (error) {
          return toErrorResponse(reply, error);
        }
      },
    );
  }
}

function transformDashboardPanelForV2beta1(value: unknown, direction: "to-v2" | "to-v2beta1"): unknown {
  const element = asRecord(value);
  const panelSpec = asRecord(element?.spec);
  if (!element || element.kind !== "Panel" || !panelSpec) {
    return value;
  }
  const data = asRecord(panelSpec.data);
  const dataSpec = asRecord(data?.spec);
  if (!data || !dataSpec) {
    return value;
  }
  const transformedDataSpec = { ...dataSpec };
  if (Array.isArray(dataSpec.queries)) {
    transformedDataSpec.queries = dataSpec.queries.map((value) => {
      const query = asRecord(value);
      const querySpec = asRecord(query?.spec);
      if (!query || !querySpec) {
        return value;
      }
      const transformedQuerySpec = { ...querySpec };
      delete transformedQuerySpec.conditionalRendering;
      return { ...query, spec: transformedQuerySpec };
    });
  }
  if (Array.isArray(dataSpec.transformations)) {
    transformedDataSpec.transformations = dataSpec.transformations.map((value) => {
      const transformation = asRecord(value);
      const transformationSpec = asRecord(transformation?.spec);
      if (!transformation || !transformationSpec) {
        return value;
      }
      const transformedTransformationSpec = { ...transformationSpec };
      if (direction === "to-v2beta1") {
        if (transformation.kind === "Transformation" && typeof transformation.group === "string") {
          transformedTransformationSpec.id = transformation.group;
          const transformed: Record<string, unknown> = {
            ...transformation,
            kind: transformation.group,
            spec: transformedTransformationSpec,
          };
          delete transformed.group;
          return transformed;
        }
        return value;
      }
      if (transformation.kind === "Transformation" && typeof transformation.group === "string") {
        delete transformedTransformationSpec.id;
        return { ...transformation, spec: transformedTransformationSpec };
      }
      const group = typeof transformation.kind === "string" ? transformation.kind : "";
      delete transformedTransformationSpec.id;
      return { ...transformation, kind: "Transformation", group, spec: transformedTransformationSpec };
    });
  }
  return {
    ...element,
    spec: {
      ...panelSpec,
      data: { ...data, spec: transformedDataSpec },
    },
  };
}

function transformDashboardSpecForV2beta1(value: unknown, direction: "to-v2" | "to-v2beta1"): unknown {
  const spec = asRecord(value);
  if (!spec) {
    return value;
  }
  const transformedSpec: Record<string, unknown> = {
    ...spec,
    layout: transformDashboardLayoutForV2beta1(spec.layout),
  };
  delete transformedSpec.preferences;
  const elements = asRecord(spec.elements);
  if (elements) {
    transformedSpec.elements = Object.fromEntries(
      Object.entries(elements).map(([name, element]) => [name, transformDashboardPanelForV2beta1(element, direction)]),
    );
  }
  return transformedSpec;
}

function transformDashboardResourcesForV2beta1(value: unknown, direction: "to-v2" | "to-v2beta1"): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => transformDashboardResourcesForV2beta1(entry, direction));
  }
  const record = asRecord(value);
  if (!record) {
    return value;
  }
  const transformed = Object.fromEntries(
    Object.entries(record).map(([key, entry]) => [key, transformDashboardResourcesForV2beta1(entry, direction)]),
  );
  return record.kind === "Dashboard" && asRecord(record.spec)
    ? { ...transformed, spec: transformDashboardSpecForV2beta1(transformed.spec, direction) }
    : transformed;
}

function dashboardV2beta1RequestTransform(value: unknown, path: string, method: string): unknown {
  const normalizedPath = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
  const isDashboardWrite = (
    method === "POST" && /^\/namespaces\/[^/]+\/dashboards$/.test(normalizedPath)
  ) || (
    ["PUT", "PATCH"].includes(method) && /^\/namespaces\/[^/]+\/dashboards\/[^/]+$/.test(normalizedPath)
  );
  if (!isDashboardWrite) {
    return value;
  }
  const resource = asRecord(value);
  if (!resource || !asRecord(resource.spec)) {
    return value;
  }
  return { ...resource, spec: transformDashboardSpecForV2beta1(resource.spec, "to-v2") };
}

function dashboardV2beta1ResponseTransform(value: unknown): unknown {
  return transformDashboardResourcesForV2beta1(value, "to-v2beta1");
}

async function authorize(
  request: FastifyRequest<{ Params: ResourceParams }>,
  reply: FastifyReply,
  authentication: AuthenticationService,
  users: UserStore,
  config: GrafanaConfig,
  permission: "read" | "write",
  allowNoneServiceAccount = false,
): Promise<AuthenticatedIdentity | null> {
  const identity = await authenticateIdentityOnly(request, reply, authentication, config);
  if (!identity) {
    return null;
  }

  const organizationId = namespaceOrganizationId(request.params.namespace);
  if (!organizationId || !users.hasOrganization(organizationId)) {
    organizationNotFound(reply, request.params.namespace);
    return null;
  }
  const organizationMatches = organizationId === identity.user.organizationId;
  if (!organizationMatches && !identity.user.serverAdmin) {
    forbidden(reply);
    return null;
  }
  if (identity.method === "service-account" && identity.user.organizationRole === "None" && !allowNoneServiceAccount) {
    forbidden(reply);
    return null;
  }
  if (permission === "write" && !identity.user.serverAdmin && identity.user.organizationRole === "Viewer") {
    forbidden(reply);
    return null;
  }
  return identity;
}

async function authenticateIdentityOnly(
  request: FastifyRequest,
  reply: FastifyReply,
  authentication: AuthenticationService,
  config: GrafanaConfig,
): Promise<AuthenticatedIdentity | null> {
  try {
    const identity = await authentication.authenticateRequest(request);
    if (!identity) {
      unauthorized(reply, config.auth.basicAuthEnabled);
    }
    return identity;
  } catch (error) {
    toErrorResponse(reply, error);
    return null;
  }
}

async function authorizeLegacyDashboard(
  request: FastifyRequest,
  reply: FastifyReply,
  authentication: AuthenticationService,
  users: UserStore,
  config: GrafanaConfig,
  _permission: "read" | "write",
): Promise<AuthenticatedIdentity | null> {
  const identity = await authenticateIdentityOnly(request, reply, authentication, config);
  if (!identity) {
    return null;
  }
  if (!users.hasOrganization(identity.user.organizationId)) {
    organizationNotFound(reply, `org-${identity.user.organizationId}`);
    return null;
  }
  if (identity.method === "service-account" && identity.user.organizationRole === "None") {
    forbidden(reply);
    return null;
  }
  return identity;
}

function isFolderOrDashboard(definition: ResourceDefinition): boolean {
  return definition === folderDefinition || definition === dashboardDefinition;
}

function isLibraryPanelDefinition(definition: ResourceDefinition): boolean {
  return definition === libraryPanelDefinition || definition === libraryPanelAlphaDefinition;
}

function isFolderPermissionScoped(definition: ResourceDefinition): boolean {
  return isFolderOrDashboard(definition) || isNotebookDefinition(definition) || isVariableDefinition(definition) ||
    isLibraryPanelDefinition(definition) || definition.folderScoped === true;
}

function resourcePermissionLevel(
  store: ResourceStore,
  teams: TeamStore | undefined,
  identity: AuthenticatedIdentity,
  definition: ResourceDefinition,
  namespace: string,
  name: string,
  folderUids?: readonly string[],
): number {
  return effectiveResourcePermission(store, teams, identity, definition, folderDefinition, namespace, name, undefined, folderUids);
}

export function authorizeProvisioningFileResource(
  store: ResourceStore,
  teams: TeamStore | undefined,
  identity: AuthenticatedIdentity,
  definition: ResourceDefinition,
  namespace: string,
  name: string,
  action: "read" | "write",
  folderUids?: readonly string[],
): void {
  // The file path decides where the resource will be, and the stored resource can still be somewhere else.
  const replacesStoredResource = action === "write" && isFolderPermissionScoped(definition) &&
    store.get(definition, namespace, name) !== null;
  const storedAnnotation = isAnnotationDefinition(definition) ? store.get(definition, namespace, name) : null;
  if (
    !permissionAllows(resourcePermissionLevel(store, teams, identity, definition, namespace, name, folderUids), action) ||
    (replacesStoredResource &&
      !permissionAllows(resourcePermissionLevel(store, teams, identity, definition, namespace, name), action)) ||
    (action === "write" && isPluginDefinition(definition) &&
      !identity.user.serverAdmin && identity.user.organizationRole !== "Admin") ||
    (storedAnnotation &&
      !canAccessAnnotationScope(store, teams, identity, namespace, annotationDashboardUid(storedAnnotation), action))
  ) {
    throw new ResourceStoreError(403, "Forbidden", `${definition.kind} ${name} is not accessible`, { name });
  }
}

function annotationDashboardUid(resource: ApiResource): string {
  return typeof resource.spec.dashboardUID === "string" ? resource.spec.dashboardUID : "";
}

/** Annotations share a few dashboards, so the filter resolves the access to each dashboard once. */
function annotationReadFilter(
  store: ResourceStore,
  teams: TeamStore | undefined,
  identity: AuthenticatedIdentity,
  namespace: string,
): (resource: ApiResource) => boolean {
  const readable = new Map<string, boolean>();
  return (resource) => {
    const dashboardUid = annotationDashboardUid(resource);
    let allowed = readable.get(dashboardUid);
    if (allowed === undefined) {
      allowed = canAccessAnnotationScope(store, teams, identity, namespace, dashboardUid, "read");
      readable.set(dashboardUid, allowed);
    }
    return allowed;
  };
}

function ensureResourcePermission(
  reply: FastifyReply,
  store: ResourceStore,
  teams: TeamStore | undefined,
  identity: AuthenticatedIdentity,
  definition: ResourceDefinition,
  namespace: string,
  name: string,
  action: "read" | "write" | "admin",
): boolean {
  if (permissionAllows(resourcePermissionLevel(store, teams, identity, definition, namespace, name), action)) {
    return true;
  }
  forbidden(reply);
  return false;
}

/** The top level has no folder whose grants could allow a write, so the organization role decides. */
function ensureRootWrite(reply: FastifyReply, identity: AuthenticatedIdentity): boolean {
  if (identity.user.serverAdmin || identity.user.organizationRole === "Admin" || identity.user.organizationRole === "Editor") {
    return true;
  }
  forbidden(reply);
  return false;
}

function ensureParentFolderWrite(
  reply: FastifyReply,
  store: ResourceStore,
  teams: TeamStore | undefined,
  identity: AuthenticatedIdentity,
  definition: ResourceDefinition,
  namespace: string,
  body: Record<string, unknown>,
  existing?: ApiResource | null,
): boolean {
  const metadata = asRecord(body.metadata);
  const annotations = asRecord(metadata?.annotations);
  const requestedParent = typeof annotations?.["grafana.app/folder"] === "string"
    ? annotations["grafana.app/folder"]
    : "";
  const newParentUid = requestedParent || (definition === dashboardDefinition ? "general" : "");
  const existingParentUid = existing?.metadata.annotations["grafana.app/folder"] ||
    (definition === dashboardDefinition ? "general" : "");
  if (newParentUid === existingParentUid) {
    return true;
  }
  if (!newParentUid) {
    return ensureRootWrite(reply, identity);
  }
  return ensureResourcePermission(
    reply,
    store,
    teams,
    identity,
    folderDefinition,
    namespace,
    newParentUid,
    "write",
  );
}

async function authorizeResourceAction(
  request: FastifyRequest<{ Params: ResourceParams }>,
  reply: FastifyReply,
  authentication: AuthenticationService,
  users: UserStore,
  teams: TeamStore | undefined,
  store: ResourceStore,
  config: GrafanaConfig,
  definition: ResourceDefinition,
  action: "read" | "write" | "admin",
): Promise<AuthenticatedIdentity | null> {
  const isScopedResource = isFolderPermissionScoped(definition);
  const isUserStorage = isUserStorageDefinition(definition);
  const isStars = isStarsDefinition(definition);
  const identity = await authorize(
    request,
    reply,
    authentication,
    users,
    config,
    isScopedResource || action === "read" || isShortURLDefinition(definition) || isUserStorage || isStars ? "read" : "write",
    isShortURLDefinition(definition) || isUserStorage || isStars,
  );
  if (!identity) {
    return null;
  }
  if (
    isPluginDefinition(definition) &&
    action !== "read" &&
    !identity.user.serverAdmin &&
    identity.user.organizationRole !== "Admin"
  ) {
    forbidden(reply);
    return null;
  }
  if (isShortURLDefinition(definition) && !isShortURLAdministrator(identity)) {
    forbidden(reply);
    return null;
  }
  if (isUserStorage && !canAccessUserStorage(identity, request.params.name ?? "")) {
    forbidden(reply);
    return null;
  }
  if (isStars && !canAccessStars(identity, request.params.name ?? "")) {
    forbidden(reply);
    return null;
  }
  if (isScopedResource && !ensureResourcePermission(
    reply,
    store,
    teams,
    identity,
    definition,
    request.params.namespace,
    request.params.name ?? "",
    action,
  )) {
    return null;
  }
  return identity;
}

function withDashboardAccessInfo(
  store: ResourceStore,
  teams: TeamStore | undefined,
  identity: AuthenticatedIdentity,
  resource: ApiResource,
  namespace: string,
  permissionFor?: ResourcePermissionResolver,
): Record<string, unknown> {
  if (resource.kind !== dashboardDefinition.kind || resource.apiVersion !== `${dashboardDefinition.group}/${dashboardDefinition.version}`) {
    return resource as unknown as Record<string, unknown>;
  }
  const title = typeof resource.spec.title === "string" ? resource.spec.title : resource.metadata.name;
  const permissionLevel = permissionFor?.(dashboardDefinition, resource) ??
    resourcePermissionLevel(store, teams, identity, dashboardDefinition, namespace, resource.metadata.name);
  return {
    ...resource,
    access: dashboardAccessInfo(permissionLevel, title, resource.metadata.name),
  };
}

function folderAccessInfo(permissionLevel: number): Record<string, unknown> {
  const accessControl: Record<string, boolean> = {};
  const addActions = (actions: string[]) => {
    for (const action of actions) accessControl[action] = true;
  };
  if (permissionAllows(permissionLevel, "read")) {
    addActions([
      "folders:read",
      "dashboards:read",
      "annotations:read",
      "alert.rules:read",
      "alert.silences:read",
      "library.panels:read",
      "variables:read",
      "notebooks:read",
    ]);
  }
  if (permissionAllows(permissionLevel, "write")) {
    addActions([
      "folders:write",
      "folders:delete",
      "dashboards:create",
      "dashboards:write",
      "dashboards:delete",
      "annotations:create",
      "annotations:write",
      "annotations:delete",
      "alert.rules:create",
      "alert.rules:write",
      "alert.rules:delete",
      "alert.silences:create",
      "alert.silences:write",
      "library.panels:create",
      "library.panels:write",
      "library.panels:delete",
      "variables:create",
      "variables:write",
      "variables:delete",
      "notebooks:create",
      "notebooks:write",
      "notebooks:delete",
    ]);
  }
  if (permissionAllows(permissionLevel, "admin")) {
    addActions([
      "folders.permissions:read",
      "folders.permissions:write",
      "dashboards.permissions:read",
      "dashboards.permissions:write",
    ]);
  }
  const canEdit = permissionAllows(permissionLevel, "write");
  const canAdmin = permissionAllows(permissionLevel, "admin");
  return {
    apiVersion: `${folderDefinition.group}/${folderDefinition.version}`,
    kind: "FolderAccessInfo",
    canSave: canEdit,
    canEdit,
    canAdmin,
    canDelete: canEdit,
    ...(Object.keys(accessControl).length > 0 ? { accessControl } : {}),
  };
}

function parseResourceAccessGrants(
  value: unknown,
  users: UserStore,
  teams: TeamStore | undefined,
  organizationId: number,
): ResourceAccessGrantInput[] {
  const body = asRecord(value);
  if (!body || !Array.isArray(body.items)) {
    throw new ResourceStoreError(400, "Invalid", "items must be an array");
  }
  const organizationUsers = new Set(users.listOrganizationUsers(organizationId).map((user) => user.id));
  const seen = new Set<string>();
  const grants: ResourceAccessGrantInput[] = [];
  for (const [index, valueItem] of body.items.entries()) {
    const item = asRecord(valueItem);
    if (!item) {
      throw new ResourceStoreError(400, "Invalid", `items[${index}] must be an object`, { field: `items[${index}]` });
    }
    const field = `items[${index}]`;
    const permission = item.permission;
    if (typeof permission !== "number" || ![1, 2, 4].includes(permission)) {
      throw new ResourceStoreError(400, "Invalid", `${field}.permission must be 1, 2, or 4`, { field: `${field}.permission` });
    }
    const userId = item.userId === undefined ? 0 : item.userId;
    const teamId = item.teamId === undefined ? 0 : item.teamId;
    if (!Number.isSafeInteger(userId) || (userId as number) < 0) {
      throw new ResourceStoreError(400, "Invalid", `${field}.userId must be a non-negative integer`, { field: `${field}.userId` });
    }
    if (!Number.isSafeInteger(teamId) || (teamId as number) < 0) {
      throw new ResourceStoreError(400, "Invalid", `${field}.teamId must be a non-negative integer`, { field: `${field}.teamId` });
    }
    const hasUser = (userId as number) > 0;
    const hasTeam = (teamId as number) > 0;
    const role = item.role;
    if (hasUser && hasTeam) {
      throw new ResourceStoreError(400, "Invalid", `${field} cannot specify both userId and teamId`, { field });
    }
    if ((hasUser || hasTeam) && role !== undefined) {
      throw new ResourceStoreError(400, "Invalid", `${field} cannot combine a subject and role`, { field });
    }
    let grant: ResourceAccessGrantInput;
    if (hasUser) {
      const id = userId as number;
      if (!organizationUsers.has(id)) {
        throw new ResourceStoreError(400, "Invalid", `User ${id} does not belong to organization ${organizationId}`, {
          field: `${field}.userId`,
        });
      }
      grant = { subjectKind: "user", subjectId: id, permission: permission as 1 | 2 | 4 };
    } else if (hasTeam) {
      const id = teamId as number;
      if (!teams?.getTeamById(organizationId, id)) {
        throw new ResourceStoreError(400, "Invalid", `Team ${id} was not found in organization ${organizationId}`, {
          field: `${field}.teamId`,
        });
      }
      grant = { subjectKind: "team", subjectId: id, permission: permission as 1 | 2 | 4 };
    } else if (role === "Viewer" || role === "Editor" || role === "Admin") {
      grant = { subjectKind: "role", subjectId: role, permission: permission as 1 | 2 | 4 };
    } else {
      throw new ResourceStoreError(400, "Invalid", `${field} requires userId, teamId, or a built-in role`, { field });
    }
    const key = `${grant.subjectKind}:${grant.subjectId}`;
    if (seen.has(key)) {
      throw new ResourceStoreError(400, "Invalid", `${field} duplicates a permission subject`, { field });
    }
    seen.add(key);
    grants.push(grant);
  }
  return grants;
}

function legacyPermissionRows(
  store: ResourceStore,
  users: UserStore,
  teams: TeamStore | undefined,
  definition: ResourceDefinition,
  resource: ApiResource,
  namespace: string,
  organizationId: number,
): Record<string, unknown>[] {
  const isFolder = definition === folderDefinition;
  const title = typeof resource.spec.title === "string" ? resource.spec.title : resource.metadata.name;
  const folderUid = resource.metadata.annotations["grafana.app/folder"] ?? "";
  const url = isFolder ? `/dashboards/f/${resource.metadata.name}` : `/d/${resource.metadata.name}/${dashboardSlug(title)}`;
  const dashboardId = isFolder ? undefined : store.getClassicDashboardSnapshot(namespace, resource.metadata.name)?.id;
  const { own, inherited, roleDefaultsApply } = resourceAccessGrants(store, definition, folderDefinition, resource, organizationId);
  const timestamps = { createdAt: resource.metadata.creationTimestamp, updatedAt: resource.metadata.creationTimestamp };
  const roleDefaults = [
    { subjectKind: "role", subjectId: "Editor", permission: 2, ...timestamps },
    { subjectKind: "role", subjectId: "Viewer", permission: 1, ...timestamps },
  ] as const;
  return [
    ...own.map((grant) => ({ grant, isInherited: false })),
    ...inherited.map((grant) => ({ grant, isInherited: true })),
    ...(roleDefaultsApply ? roleDefaults : []).map((grant) => ({ grant, isInherited: folderUid !== "" && folderUid !== "general" })),
  ].map(({ grant, isInherited }) => {
    const row: Record<string, unknown> = {
      ...(dashboardId ? { dashboardId } : {}),
      ...(folderUid ? { folderUid } : {}),
      created: grant.createdAt,
      updated: grant.updatedAt,
      userId: 0,
      userUid: "",
      userLogin: "",
      userEmail: "",
      userAvatarUrl: "",
      teamId: 0,
      teamUid: "",
      teamEmail: "",
      teamAvatarUrl: "",
      team: "",
      permission: grant.permission,
      permissionName: grant.permission === 4 ? "Admin" : grant.permission === 2 ? "Edit" : "View",
      uid: resource.metadata.name,
      title,
      slug: isFolder ? "" : dashboardSlug(title),
      isFolder,
      url,
      inherited: isInherited,
    };
    if (grant.subjectKind === "role") {
      row.role = grant.subjectId;
    } else if (grant.subjectKind === "user") {
      const profile = users.getProfile(grant.subjectId);
      row.userId = grant.subjectId;
      row.userUid = profile?.uid ?? "";
      row.userLogin = profile?.login ?? "";
      row.userEmail = profile?.email ?? "";
    } else {
      const team = teams?.getTeamById(organizationId, grant.subjectId);
      row.teamId = grant.subjectId;
      row.teamUid = team?.uid ?? "";
      row.teamEmail = team?.email ?? "";
      row.team = team?.title ?? "";
    }
    return row;
  });
}

function resourceNamespace(organizationId: number): string {
  return organizationId === 1 ? "default" : `org-${organizationId}`;
}

function folderResourceOrGeneral(store: ResourceStore, namespace: string, uid: string): ApiResource | null {
  const folder = store.get(folderDefinition, namespace, uid);
  if (folder || uid !== "general") {
    return folder;
  }
  return {
    apiVersion: `${folderDefinition.group}/${folderDefinition.version}`,
    kind: folderDefinition.kind,
    metadata: {
      name: "general",
      namespace,
      uid: "general",
      resourceVersion: "0",
      generation: 1,
      creationTimestamp: "",
      labels: {},
      annotations: {},
    },
    spec: { title: "General" },
  };
}

function folderHasAccessControl(
  store: ResourceStore,
  namespace: string,
  folder: ApiResource,
  organizationId: number,
): boolean {
  let current: ApiResource | null = folder;
  const visited = new Set<string>();
  while (current && !visited.has(current.metadata.name)) {
    visited.add(current.metadata.name);
    if (store.listAccessGrants(folderDefinition, namespace, current.metadata.name, organizationId).length > 0) {
      return true;
    }
    const parentUid: string | undefined = current.metadata.annotations["grafana.app/folder"];
    current = parentUid ? store.get(folderDefinition, namespace, parentUid) : null;
  }
  return false;
}

function legacyFolderResponse(
  store: ResourceStore,
  teams: TeamStore | undefined,
  identity: AuthenticatedIdentity,
  namespace: string,
  folder: ApiResource,
  includeParents = false,
): Record<string, unknown> {
  const uid = folder.metadata.name;
  const title = typeof folder.spec.title === "string" ? folder.spec.title : uid;
  const permissionLevel = resourcePermissionLevel(store, teams, identity, folderDefinition, namespace, uid);
  const parentUid = folder.metadata.annotations["grafana.app/folder"];
  const created = folder.metadata.creationTimestamp;
  const updated = folder.metadata.annotations["grafana.app/updatedTimestamp"] || created;
  const response: Record<string, unknown> = {
    id: uid === "general" ? 0 : store.getLegacyFolderId(namespace, uid),
    uid,
    orgId: identity.user.organizationId,
    title,
    url: uid === "general" ? "/dashboards" : `/dashboards/f/${uid}`,
    hasAcl: folderHasAccessControl(store, namespace, folder, identity.user.organizationId),
    canSave: permissionAllows(permissionLevel, "write"),
    canEdit: permissionAllows(permissionLevel, "write"),
    canAdmin: permissionAllows(permissionLevel, "admin"),
    canDelete: uid !== "general" && permissionAllows(permissionLevel, "write"),
    createdBy: folder.metadata.annotations["grafana.app/createdBy"] || "Anonymous",
    created,
    updatedBy: folder.metadata.annotations["grafana.app/updatedBy"] || "Anonymous",
    updated,
    version: folder.metadata.generation,
  };
  if (parentUid) {
    response.parentUid = parentUid;
  }
  if (includeParents) {
    const parents: Record<string, unknown>[] = [];
    const visited = new Set<string>();
    let currentUid = parentUid;
    while (currentUid && !visited.has(currentUid)) {
      visited.add(currentUid);
      const parent = store.get(folderDefinition, namespace, currentUid);
      if (!parent) {
        break;
      }
      parents.unshift(legacyFolderResponse(store, teams, identity, namespace, parent));
      currentUid = parent.metadata.annotations["grafana.app/folder"];
    }
    response.parents = parents;
  }
  return response;
}

function stampFolderActor(
  metadata: Record<string, unknown>,
  identity: AuthenticatedIdentity,
  previous?: ApiResource,
): void {
  const annotations = { ...(asRecord(metadata.annotations) as Record<string, string> | null ?? {}) };
  annotations["grafana.app/createdBy"] = previous?.metadata.annotations["grafana.app/createdBy"] || identity.user.login;
  annotations["grafana.app/updatedBy"] = identity.user.login;
  annotations["grafana.app/updatedTimestamp"] = new Date().toISOString();
  metadata.annotations = annotations;
}

function folderCascadePostorder(store: ResourceStore, namespace: string, rootUid: string): ApiResource[] {
  const folders = store.list(folderDefinition, namespace).items;
  const root = folders.find((folder) => folder.metadata.name === rootUid);
  if (!root) {
    throw new ResourceStoreError(404, "NotFound", "Folder not found", { uid: rootUid });
  }
  const childrenByParent = new Map<string, ApiResource[]>();
  for (const folder of folders) {
    const parentUid = folder.metadata.annotations["grafana.app/folder"];
    if (!parentUid) continue;
    const children = childrenByParent.get(parentUid) ?? [];
    children.push(folder);
    childrenByParent.set(parentUid, children);
  }
  const result: ApiResource[] = [];
  const visited = new Set<string>();
  const visit = (folder: ApiResource) => {
    if (visited.has(folder.metadata.name)) return;
    visited.add(folder.metadata.name);
    for (const child of childrenByParent.get(folder.metadata.name) ?? []) visit(child);
    result.push(folder);
  };
  visit(root);
  return result;
}

function folderDeleteResources(
  store: ResourceStore,
  namespace: string,
  definition: ResourceDefinition,
  folderUids: Set<string>,
): ApiResource[] {
  return store.list(definition, namespace).items.filter((resource) => {
    const parentUid = resource.metadata.annotations["grafana.app/folder"];
    return typeof parentUid === "string" && folderUids.has(parentUid);
  });
}

function deleteLegacyFolderTree(
  store: ResourceStore,
  namespace: string,
  rootUid: string,
  forceDeleteRules: boolean,
): void {
  store.withTransaction(() => {
    const folders = folderCascadePostorder(store, namespace, rootUid);
    const folderUids = new Set(folders.map((folder) => folder.metadata.name));
    const alertRules = folderDeleteResources(store, namespace, alertRuleDefinition, folderUids);
    const recordingRules = folderDeleteResources(store, namespace, recordingRuleDefinition, folderUids);
    if (!forceDeleteRules && (alertRules.length > 0 || recordingRules.length > 0)) {
      throw new ResourceStoreError(400, "FolderNotEmpty", `Folder contains ${alertRules.length + recordingRules.length} alerting rules`, {
        name: rootUid,
      });
    }

    const sequences = folderDeleteResources(store, namespace, ruleSequenceDefinition, folderUids);
    const allSequences = store.list(ruleSequenceDefinition, namespace).items;
    if (forceDeleteRules) {
      for (const [rules, memberField] of [
        [alertRules, "alertRules"],
        [recordingRules, "recordingRules"],
      ] as const) {
        for (const rule of rules) {
          const outsideSequence = allSequences.find((sequence) => {
            if (folderUids.has(sequence.metadata.annotations["grafana.app/folder"] ?? "")) return false;
            const members = sequence.spec[memberField];
            return Array.isArray(members) && members.some((entry) => asRecord(entry)?.name === rule.metadata.name);
          });
          if (outsideSequence) {
            throw new ResourceStoreError(403, "Forbidden", `Rule ${rule.metadata.name} is referenced by a sequence outside the folder`, {
              name: rule.metadata.name,
              sequence: outsideSequence.metadata.name,
            });
          }
        }
      }
    }

    const libraryPanels = folderDeleteResources(store, namespace, libraryPanelDefinition, folderUids);
    const connectedPanels = connectedLibraryPanelUIDs(store, namespace, libraryPanels.map((panel) => panel.metadata.name));
    for (const panel of libraryPanels) {
      if (connectedPanels.has(panel.metadata.name)) {
        throw new ResourceStoreError(403, "Forbidden", "Folder could not be deleted because it contains library elements in use", {
          uid: panel.metadata.name,
        });
      }
    }

    for (const sequence of sequences) {
      store.delete(ruleSequenceDefinition, namespace, sequence.metadata.name);
    }
    if (forceDeleteRules) {
      for (const rule of [...alertRules, ...recordingRules]) {
        const definition = rule.kind === alertRuleDefinition.kind ? alertRuleDefinition : recordingRuleDefinition;
        store.delete(definition, namespace, rule.metadata.name);
      }
    }
    for (const definition of notificationResourceDefinitions) {
      for (const resource of folderDeleteResources(store, namespace, definition, folderUids)) {
        store.delete(definition, namespace, resource.metadata.name);
      }
    }
    for (const panel of libraryPanels) {
      store.delete(libraryPanelDefinition, namespace, panel.metadata.name);
    }
    for (const dashboard of folderDeleteResources(store, namespace, dashboardDefinition, folderUids)) {
      store.delete(dashboardDefinition, namespace, dashboard.metadata.name);
    }
    for (const folder of folders) {
      const preferenceName = `folder-${folder.metadata.name}`;
      if (store.get(dashboardPreferencesDefinition, namespace, preferenceName)) {
        store.delete(dashboardPreferencesDefinition, namespace, preferenceName);
      }
      store.delete(folderDefinition, namespace, folder.metadata.name);
    }
  });
}

function dashboardSlug(title: string): string {
  return title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || "dashboard";
}

function dashboardHasAccessControl(
  store: ResourceStore,
  namespace: string,
  dashboard: ApiResource,
  organizationId: number,
): boolean {
  if (store.listAccessGrants(dashboardDefinition, namespace, dashboard.metadata.name, organizationId).length > 0) {
    return true;
  }
  let folderUid: string | undefined = dashboard.metadata.annotations["grafana.app/folder"] || "general";
  const visited = new Set<string>();
  while (folderUid && !visited.has(folderUid)) {
    visited.add(folderUid);
    if (store.listAccessGrants(folderDefinition, namespace, folderUid, organizationId).length > 0) {
      return true;
    }
    folderUid = store.get(folderDefinition, namespace, folderUid)?.metadata.annotations["grafana.app/folder"];
  }
  return false;
}

function recordDashboardVersion(
  store: ResourceStore,
  resource: ApiResource,
  identity: AuthenticatedIdentity,
  dashboardId?: number,
): void {
  if (resource.kind !== dashboardDefinition.kind) {
    return;
  }
  store.recordDashboardVersion(
    resource.metadata.namespace,
    resource.metadata.name,
    resource.metadata.generation,
    resource.spec,
    {
      ...(dashboardId !== undefined ? { dashboardId } : {}),
      apiVersion: resource.apiVersion,
      createdBy: identity.user.login,
      message: resource.metadata.annotations["grafana.app/message"] ?? "",
    },
  );
}

function stableDashboardJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableDashboardJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${stableDashboardJson(child)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function dashboardVersionMeta(version: DashboardVersionSnapshot, forList: boolean): Record<string, unknown> {
  let message = version.message;
  if (forList) {
    if (version.restoredFrom === version.version) {
      message = "Initial save (created by migration)";
    }
    if (version.restoredFrom > 0) {
      message = `Restored from version ${version.restoredFrom}`;
    }
    if (version.parentVersion === 0) {
      message = "Initial save";
    }
  }
  return {
    id: version.id,
    dashboardId: version.dashboardId,
    uid: version.uid,
    parentVersion: version.parentVersion,
    restoredFrom: version.restoredFrom,
    version: version.version,
    created: version.created,
    message,
    data: version.data,
    createdBy: version.createdBy,
  };
}

function legacyDashboardResponse(
  store: ResourceStore,
  namespace: string,
  resource: ApiResource,
  folder: ApiResource | null,
  permissionLevel: number,
  hasAccessControl: boolean,
  requestedApiVersion?: unknown,
): Record<string, unknown> {
  const title = typeof resource.spec.title === "string" ? resource.spec.title : resource.metadata.name;
  const slug = dashboardSlug(title);
  const canSave = permissionAllows(permissionLevel, "write");
  const canAdmin = permissionAllows(permissionLevel, "admin");
  const folderUid = resource.metadata.annotations["grafana.app/folder"] ?? "";
  const folderTitle = typeof folder?.spec.title === "string" ? folder.spec.title : "General";
  const folderUrl = folderUid ? `/dashboards/f/${folderUid}` : undefined;
  const snapshot = store.getClassicDashboardSnapshot(namespace, resource.metadata.name);
  const requestedVersion = typeof requestedApiVersion === "string" ? requestedApiVersion.trim() : "";
  const apiVersion = requestedVersion === "v2" || requestedVersion === "dashboard.grafana.app/v2"
    ? "v2"
    : requestedVersion === "v1" || requestedVersion === "v1beta1" || requestedVersion === "v0alpha1"
      ? requestedVersion
      : "v0alpha1";
  const wantsV2 = apiVersion === "v2";
  const snapshotIsCurrent = !wantsV2 && snapshot?.generation === resource.metadata.generation &&
    snapshot.data.__dashboardFormat !== "dashboard.grafana.app/v2";
  const legacyId = snapshot?.id ?? 0;
  const dashboardContents = snapshotIsCurrent
    ? snapshot.data
    : wantsV2
      ? resource.spec
      : v2DashboardToClassicSpec(resource.spec);
  const dashboard = { ...dashboardContents, id: legacyId, uid: resource.metadata.name, version: resource.metadata.generation };
  return {
    dashboard,
    meta: {
      slug,
      type: "db",
      apiVersion: wantsV2 ? resource.apiVersion : `dashboard.grafana.app/${apiVersion}`,
      canStar: true,
      canSave,
      canEdit: canSave,
      canAdmin,
      canDelete: canSave,
      created: resource.metadata.creationTimestamp,
      updated: resource.metadata.creationTimestamp,
      createdBy: "Anonymous",
      updatedBy: "Anonymous",
      version: resource.metadata.generation,
      hasACL: hasAccessControl,
      isFolder: false,
      folderId: 0,
      folderUid,
      folderTitle,
      url: `/d/${resource.metadata.name}/${slug}`,
      ...(folderUrl ? { folderUrl } : {}),
      annotationsPermissions: {
        dashboard: { canAdd: canSave, canEdit: canSave, canDelete: canSave },
      },
      provisioned: false,
    },
  };
}

/** The legacy save request only knows the folder and the message, so an update keeps all other metadata. */
function legacyDashboardMetadata(
  existing: ApiResource | null,
  identifier: { name: string } | { generateName: string },
  folderUid: string,
  message: unknown,
): Record<string, unknown> {
  const annotations = { ...existing?.metadata.annotations };
  delete annotations["grafana.app/folder"];
  delete annotations["grafana.app/message"];
  if (folderUid) annotations["grafana.app/folder"] = folderUid;
  if (typeof message === "string" && message) annotations["grafana.app/message"] = message;
  return {
    ...identifier,
    annotations,
    labels: { ...existing?.metadata.labels },
    ...(existing?.metadata.ownerReferences ? { ownerReferences: existing.metadata.ownerReferences } : {}),
    ...(existing ? { resourceVersion: existing.metadata.resourceVersion } : {}),
  };
}

function legacyDashboardSaveResponse(resource: ApiResource, folderUid: string, id = 0): Record<string, unknown> {
  const title = typeof resource.spec.title === "string" ? resource.spec.title : resource.metadata.name;
  const slug = dashboardSlug(title);
  return {
    status: "success",
    slug,
    version: resource.metadata.generation,
    id,
    uid: resource.metadata.name,
    url: `/d/${resource.metadata.name}/${slug}`,
    folderUid,
  };
}

function toErrorResponse(reply: FastifyReply, error: unknown) {
  if (error instanceof ResourceStoreError || error instanceof UserStoreError) {
    return reply.code(error.statusCode).send({
      kind: "Status",
      apiVersion: "v1",
      metadata: {},
      status: "Failure",
      reason: error.reason,
      code: error.statusCode,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    });
  }
  throw error;
}

function parseLimit(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!/^\d+$/.test(value)) {
    throw new ResourceStoreError(400, "BadRequest", "limit must be a non-negative integer", { limit: value });
  }
  const limit = Number(value);
  if (!Number.isSafeInteger(limit)) {
    throw new ResourceStoreError(400, "BadRequest", "limit must be a safe integer", { limit: value });
  }
  return limit;
}

function parseLegacyBoolean(value: unknown): boolean {
  if (typeof value !== "string") return false;
  switch (value.toLowerCase()) {
    case "1":
    case "t":
    case "true":
      return true;
    case "0":
    case "f":
    case "false":
      return false;
    default:
      return false;
  }
}

function validateFolder(body: Record<string, unknown>): void {
  const spec = asRecord(body.spec);
  if (!spec || typeof spec.title !== "string" || !spec.title.trim()) {
    throw new ResourceStoreError(400, "Invalid", "spec.title is required", { field: "spec.title" });
  }
}

function invalidDashboardField(field: string): never {
  throw new ResourceStoreError(422, "Invalid", `${field} does not match the dashboard schema`, { field });
}

interface DashboardDuplicateEntry {
  value: string | number;
  field: string;
}

function validateElementReference(value: unknown, field: string, references: DashboardDuplicateEntry[]): void {
  const reference = asRecord(value);
  if (
    !reference ||
    reference.kind !== "ElementReference" ||
    typeof reference.name !== "string"
  ) {
    invalidDashboardField(field);
  }
  references.push({ value: reference.name, field: `${field}.name` });
}

function validateLayout(value: unknown, field: string, references: DashboardDuplicateEntry[]): void {
  const layout = asRecord(value);
  const layoutSpec = asRecord(layout?.spec);
  if (!layout || !layoutSpec) {
    invalidDashboardField(field);
  }

  if (layout.kind === "GridLayout") {
    if (!Array.isArray(layoutSpec.items)) {
      invalidDashboardField(`${field}.spec.items`);
    }
    for (const [index, item] of layoutSpec.items.entries()) {
      const gridItem = asRecord(item);
      const itemSpec = asRecord(gridItem?.spec);
      if (
        !gridItem ||
        gridItem.kind !== "GridLayoutItem" ||
        !itemSpec ||
        !Number.isInteger(itemSpec.x) ||
        !Number.isInteger(itemSpec.y) ||
        !Number.isInteger(itemSpec.width) ||
        !Number.isInteger(itemSpec.height)
      ) {
        invalidDashboardField(`${field}.spec.items[${index}]`);
      }
      validateElementReference(itemSpec.element, `${field}.spec.items[${index}].spec.element`, references);
    }
    return;
  }

  if (layout.kind === "AutoGridLayout") {
    for (const [key, values] of [
      ["columnWidthMode", ["narrow", "standard", "wide", "custom"]],
      ["rowHeightMode", ["short", "standard", "tall", "custom"]],
      ["minHeightMode", ["none", "short", "standard", "tall", "custom"]],
      ["maxHeightMode", ["unlimited", "short", "standard", "tall", "custom"]],
    ] as const) {
      if (layoutSpec[key] !== undefined && !values.includes(layoutSpec[key] as never)) {
        invalidDashboardField(`${field}.spec.${key}`);
      }
    }
    for (const key of ["maxColumnCount", "columnWidth", "rowHeight", "minHeight", "maxHeight"]) {
      if (layoutSpec[key] !== undefined && typeof layoutSpec[key] !== "number") {
        invalidDashboardField(`${field}.spec.${key}`);
      }
    }
    for (const key of ["fillScreen", "fitContent", "matchRowHeights"]) {
      if (layoutSpec[key] !== undefined && typeof layoutSpec[key] !== "boolean") {
        invalidDashboardField(`${field}.spec.${key}`);
      }
    }
    if (!Array.isArray(layoutSpec.items)) {
      invalidDashboardField(`${field}.spec.items`);
    }
    for (const [index, item] of layoutSpec.items.entries()) {
      const gridItem = asRecord(item);
      const itemSpec = asRecord(gridItem?.spec);
      if (!gridItem || gridItem.kind !== "AutoGridLayoutItem" || !itemSpec) {
        invalidDashboardField(`${field}.spec.items[${index}]`);
      }
      if (itemSpec.fitContent !== undefined && typeof itemSpec.fitContent !== "boolean") {
        invalidDashboardField(`${field}.spec.items[${index}].spec.fitContent`);
      }
      validateElementReference(itemSpec.element, `${field}.spec.items[${index}].spec.element`, references);
    }
    return;
  }

  if (layout.kind === "RowsLayout") {
    if (!Array.isArray(layoutSpec.rows)) {
      invalidDashboardField(`${field}.spec.rows`);
    }
    for (const [index, row] of layoutSpec.rows.entries()) {
      const rowValue = asRecord(row);
      const rowSpec = asRecord(rowValue?.spec);
      if (!rowValue || rowValue.kind !== "RowsLayoutRow" || !rowSpec) {
        invalidDashboardField(`${field}.spec.rows[${index}]`);
      }
      validateLayout(rowSpec.layout, `${field}.spec.rows[${index}].spec.layout`, references);
    }
    return;
  }

  if (layout.kind === "TabsLayout") {
    if (!Array.isArray(layoutSpec.tabs)) {
      invalidDashboardField(`${field}.spec.tabs`);
    }
    for (const [index, tab] of layoutSpec.tabs.entries()) {
      const tabValue = asRecord(tab);
      const tabSpec = asRecord(tabValue?.spec);
      if (!tabValue || tabValue.kind !== "TabsLayoutTab" || !tabSpec) {
        invalidDashboardField(`${field}.spec.tabs[${index}]`);
      }
      validateLayout(tabSpec.layout, `${field}.spec.tabs[${index}].spec.layout`, references);
    }
    return;
  }

  invalidDashboardField(field);
}

function duplicateEntries(entries: DashboardDuplicateEntry[]): DashboardDuplicateEntry[] {
  const seen = new Set<string | number>();
  const duplicates: DashboardDuplicateEntry[] = [];
  for (const entry of entries) {
    if (seen.has(entry.value)) {
      duplicates.push(entry);
    } else {
      seen.add(entry.value);
    }
  }
  return duplicates;
}

function layoutReferenceEntries(value: unknown): DashboardDuplicateEntry[] {
  const entries: DashboardDuplicateEntry[] = [];
  const visit = (layoutValue: unknown): void => {
    const layout = asRecord(layoutValue);
    const layoutSpec = asRecord(layout?.spec);
    if (!layout || !layoutSpec) {
      return;
    }
    if (layout.kind === "GridLayout" || layout.kind === "AutoGridLayout") {
      const items = layoutSpec.items;
      if (!Array.isArray(items)) {
        return;
      }
      for (const item of items) {
        const spec = asRecord(asRecord(item)?.spec);
        const reference = asRecord(spec?.element);
        if (typeof reference?.name === "string") {
          entries.push({ value: reference.name, field: "" });
        }
      }
      return;
    }
    const childCollection = layout.kind === "RowsLayout" ? layoutSpec.rows : layout.kind === "TabsLayout" ? layoutSpec.tabs : undefined;
    if (!Array.isArray(childCollection)) {
      return;
    }
    for (const child of childCollection) {
      visit(asRecord(asRecord(child)?.spec)?.layout);
    }
  };
  visit(value);
  return entries;
}

function panelIdEntries(value: unknown): DashboardDuplicateEntry[] {
  const elements = asRecord(value);
  if (!elements) {
    return [];
  }
  const entries: DashboardDuplicateEntry[] = [];
  for (const name of Object.keys(elements).sort()) {
    const element = asRecord(elements[name]);
    const spec = asRecord(element?.spec);
    if ((element?.kind === "Panel" || element?.kind === "LibraryPanel") && typeof spec?.id === "number") {
      entries.push({ value: spec.id, field: `spec.elements.${name}.spec.id` });
    }
  }
  return entries;
}

function assertNoNewDashboardDuplicates(
  entries: DashboardDuplicateEntry[],
  previousEntries: DashboardDuplicateEntry[],
): void {
  const allowed = new Map<string | number, number>();
  for (const entry of duplicateEntries(previousEntries)) {
    allowed.set(entry.value, (allowed.get(entry.value) ?? 0) + 1);
  }
  for (const entry of duplicateEntries(entries)) {
    const existingCount = allowed.get(entry.value) ?? 0;
    if (existingCount > 0) {
      allowed.set(entry.value, existingCount - 1);
      continue;
    }
    throw new ResourceStoreError(422, "Invalid", `${entry.field} duplicates an existing dashboard value`, {
      field: entry.field,
      value: entry.value,
    });
  }
}

function validateDataQuery(value: unknown, field: string): void {
  const query = asRecord(value);
  if (
    !query ||
    query.kind !== "DataQuery" ||
    typeof query.group !== "string" ||
    (query.version !== undefined && typeof query.version !== "string") ||
    !asRecord(query.spec)
  ) {
    invalidDashboardField(field);
  }
}

function validatePanelSpec(value: Record<string, unknown>, field: string): void {
  if (typeof value.id !== "number") {
    invalidDashboardField(`${field}.id`);
  }
  if (typeof value.title !== "string") {
    invalidDashboardField(`${field}.title`);
  }
  if (!Array.isArray(value.links)) {
    invalidDashboardField(`${field}.links`);
  }
  for (const [index, link] of value.links.entries()) {
    const item = asRecord(link);
    if (
      !item ||
      typeof item.title !== "string" ||
      typeof item.url !== "string" ||
      (item.targetBlank !== undefined && typeof item.targetBlank !== "boolean")
    ) {
      invalidDashboardField(`${field}.links[${index}]`);
    }
  }

  const data = asRecord(value.data);
  const dataSpec = asRecord(data?.spec);
  if (!data || data.kind !== "QueryGroup" || !dataSpec) {
    invalidDashboardField(`${field}.data`);
  }
  if (!Array.isArray(dataSpec.queries)) {
    invalidDashboardField(`${field}.data.spec.queries`);
  }
  for (const [index, query] of dataSpec.queries.entries()) {
    const item = asRecord(query);
    const querySpec = asRecord(item?.spec);
    if (!item || item.kind !== "PanelQuery" || !querySpec || typeof querySpec.hidden !== "boolean") {
      invalidDashboardField(`${field}.data.spec.queries[${index}]`);
    }
    if (querySpec.refId !== undefined && typeof querySpec.refId !== "string") {
      invalidDashboardField(`${field}.data.spec.queries[${index}].spec.refId`);
    }
    validateDataQuery(querySpec.query, `${field}.data.spec.queries[${index}].spec.query`);
  }
  if (!Array.isArray(dataSpec.transformations)) {
    invalidDashboardField(`${field}.data.spec.transformations`);
  }
  for (const [index, transformation] of dataSpec.transformations.entries()) {
    const item = asRecord(transformation);
    const transformationSpec = asRecord(item?.spec);
    if (
      !item ||
      item.kind !== "Transformation" ||
      typeof item.group !== "string" ||
      !transformationSpec ||
      !Object.hasOwn(transformationSpec, "options")
    ) {
      invalidDashboardField(`${field}.data.spec.transformations[${index}]`);
    }
  }
  const queryOptions = asRecord(dataSpec.queryOptions);
  if (!queryOptions) {
    invalidDashboardField(`${field}.data.spec.queryOptions`);
  }
  for (const key of ["timeFrom", "timeTo", "timeShift", "interval", "cacheTimeout", "timeCompare"]) {
    if (queryOptions[key] !== undefined && typeof queryOptions[key] !== "string") {
      invalidDashboardField(`${field}.data.spec.queryOptions.${key}`);
    }
  }
  for (const key of ["maxDataPoints", "queryCachingTTL"]) {
    if (queryOptions[key] !== undefined && !Number.isInteger(queryOptions[key])) {
      invalidDashboardField(`${field}.data.spec.queryOptions.${key}`);
    }
  }
  if (queryOptions.hideTimeOverride !== undefined && typeof queryOptions.hideTimeOverride !== "boolean") {
    invalidDashboardField(`${field}.data.spec.queryOptions.hideTimeOverride`);
  }

  const vizConfig = asRecord(value.vizConfig);
  const vizConfigSpec = asRecord(vizConfig?.spec);
  if (
    !vizConfig ||
    vizConfig.kind !== "VizConfig" ||
    typeof vizConfig.group !== "string" ||
    typeof vizConfig.version !== "string" ||
    !vizConfigSpec ||
    !asRecord(vizConfigSpec.options)
  ) {
    invalidDashboardField(`${field}.vizConfig`);
  }
  const fieldConfig = asRecord(vizConfigSpec.fieldConfig);
  if (!fieldConfig || !asRecord(fieldConfig.defaults) || !Array.isArray(fieldConfig.overrides)) {
    invalidDashboardField(`${field}.vizConfig.spec.fieldConfig`);
  }
  for (const [index, override] of fieldConfig.overrides.entries()) {
    const item = asRecord(override);
    const matcher = asRecord(item?.matcher);
    if (
      !item ||
      !matcher ||
      (matcher.id !== undefined && typeof matcher.id !== "string") ||
      (matcher.scope !== undefined && !["series", "nested", "annotation", "exemplar"].includes(matcher.scope as string)) ||
      !Array.isArray(item.properties)
    ) {
      invalidDashboardField(`${field}.vizConfig.spec.fieldConfig.overrides[${index}]`);
    }
  }
}

function validateLibraryPanelSpec(value: Record<string, unknown>, field: string): void {
  if (typeof value.id !== "number") {
    invalidDashboardField(`${field}.id`);
  }
  if (typeof value.title !== "string") {
    invalidDashboardField(`${field}.title`);
  }
  const libraryPanel = asRecord(value.libraryPanel);
  if (!libraryPanel || typeof libraryPanel.name !== "string" || typeof libraryPanel.uid !== "string") {
    invalidDashboardField(`${field}.libraryPanel`);
  }
}

function validateDashboardTimeSettings(value: Record<string, unknown>): void {
  for (const key of ["from", "to", "autoRefresh", "nowDelay", "timezone"]) {
    if (value[key] !== undefined && typeof value[key] !== "string") {
      invalidDashboardField(`spec.timeSettings.${key}`);
    }
  }
  if (
    value.autoRefreshIntervals !== undefined &&
    (!Array.isArray(value.autoRefreshIntervals) || value.autoRefreshIntervals.some((entry) => typeof entry !== "string"))
  ) {
    invalidDashboardField("spec.timeSettings.autoRefreshIntervals");
  }
  if (value.hideTimepicker !== undefined && typeof value.hideTimepicker !== "boolean") {
    invalidDashboardField("spec.timeSettings.hideTimepicker");
  }
  if (value.fiscalYearStartMonth !== undefined && !Number.isInteger(value.fiscalYearStartMonth)) {
    invalidDashboardField("spec.timeSettings.fiscalYearStartMonth");
  }
  if (
    value.weekStart !== undefined &&
    value.weekStart !== "saturday" &&
    value.weekStart !== "monday" &&
    value.weekStart !== "sunday"
  ) {
    invalidDashboardField("spec.timeSettings.weekStart");
  }
  if (value.quickRanges !== undefined) {
    if (!Array.isArray(value.quickRanges)) {
      invalidDashboardField("spec.timeSettings.quickRanges");
    }
    for (const [index, range] of value.quickRanges.entries()) {
      const item = asRecord(range);
      if (!item) {
        invalidDashboardField(`spec.timeSettings.quickRanges[${index}]`);
      }
      for (const key of ["display", "from", "to"]) {
        if (item[key] !== undefined && typeof item[key] !== "string") {
          invalidDashboardField(`spec.timeSettings.quickRanges[${index}].${key}`);
        }
      }
    }
  }
}

function validateDashboard(body: Record<string, unknown>, previousSpec?: Record<string, unknown>): void {
  const spec = asRecord(body.spec);
  if (!spec) {
    throw new ResourceStoreError(422, "Invalid", "spec must be an object", { field: "spec" });
  }

  const requiredFields: Array<[string, (value: unknown) => boolean]> = [
    ["title", (value) => typeof value === "string"],
    ["annotations", (value) => value === undefined || Array.isArray(value)],
    ["cursorSync", (value) => value === undefined || value === "Off" || value === "Crosshair" || value === "Tooltip"],
    ["elements", (value) => value === undefined || asRecord(value) !== null],
    ["layout", (value) => asRecord(value) !== null],
    ["links", (value) => value === undefined || Array.isArray(value)],
    ["preload", (value) => value === undefined || typeof value === "boolean"],
    ["tags", (value) => value === undefined || (Array.isArray(value) && value.every((tag) => typeof tag === "string"))],
    ["timeSettings", (value) => asRecord(value) !== null],
    ["variables", (value) => value === undefined || Array.isArray(value)],
  ];
  for (const [field, isValid] of requiredFields) {
    if (!isValid(spec[field])) {
      throw new ResourceStoreError(422, "Invalid", `spec.${field} does not match the dashboard schema`, {
        field: `spec.${field}`,
      });
    }
  }

  if (spec.description !== undefined && typeof spec.description !== "string") {
    invalidDashboardField("spec.description");
  }
  for (const key of ["editable", "hideControlsInKiosk", "liveNow"]) {
    if (spec[key] !== undefined && typeof spec[key] !== "boolean") {
      invalidDashboardField(`spec.${key}`);
    }
  }
  if (
    spec.revision !== undefined &&
    (!Number.isInteger(spec.revision) || (spec.revision as number) < 0 || (spec.revision as number) > 65_535)
  ) {
    invalidDashboardField("spec.revision");
  }
  if (spec.prompts !== undefined) {
    if (!Array.isArray(spec.prompts)) {
      invalidDashboardField("spec.prompts");
    }
    for (const [index, prompt] of spec.prompts.entries()) {
      const item = asRecord(prompt);
      if (
        !item ||
        typeof item.text !== "string" ||
        (item.title !== undefined && typeof item.title !== "string") ||
        (item.placement !== undefined && item.placement !== "inControlsMenu")
      ) {
        invalidDashboardField(`spec.prompts[${index}]`);
      }
      if (item.sources !== undefined) {
        if (!Array.isArray(item.sources)) {
          invalidDashboardField(`spec.prompts[${index}].sources`);
        }
        for (const [sourceIndex, source] of item.sources.entries()) {
          const sourceRecord = asRecord(source);
          if (!sourceRecord) {
            invalidDashboardField(`spec.prompts[${index}].sources[${sourceIndex}]`);
          }
          validateElementReference(
            sourceRecord.element,
            `spec.prompts[${index}].sources[${sourceIndex}].element`,
            [],
          );
        }
      }
    }
  }
  if (spec.preferences !== undefined) {
    const preferences = asRecord(spec.preferences);
    if (!preferences) {
      invalidDashboardField("spec.preferences");
    }
    if (preferences.layout !== undefined) {
      const layout = asRecord(preferences.layout);
      if (!layout || (layout.kind !== "GridLayout" && layout.kind !== "AutoGridLayout")) {
        invalidDashboardField("spec.preferences.layout");
      }
      validateLayout(preferences.layout, "spec.preferences.layout", []);
    }
  }

  const panelIds: DashboardDuplicateEntry[] = [];
  const elements = asRecord(spec.elements) ?? {};
  for (const name of Object.keys(elements).sort()) {
    const value = elements[name];
    const element = asRecord(value);
    const elementSpec = asRecord(element?.spec);
    if (!element || (element.kind !== "Panel" && element.kind !== "LibraryPanel") || !elementSpec) {
      invalidDashboardField(`spec.elements.${name}`);
    }
    if (element.kind === "Panel") {
      validatePanelSpec(elementSpec, `spec.elements.${name}.spec`);
    } else {
      validateLibraryPanelSpec(elementSpec, `spec.elements.${name}.spec`);
    }
    if (typeof elementSpec.id !== "number") {
      invalidDashboardField(`spec.elements.${name}.spec.id`);
    }
    panelIds.push({ value: elementSpec.id, field: `spec.elements.${name}.spec.id` });
  }
  const references: DashboardDuplicateEntry[] = [];
  validateLayout(spec.layout, "spec.layout", references);
  assertNoNewDashboardDuplicates(references, layoutReferenceEntries(previousSpec?.layout));
  assertNoNewDashboardDuplicates(panelIds, panelIdEntries(previousSpec?.elements));

  validateDashboardTimeSettings(asRecord(spec.timeSettings) ?? {});

  for (const [index, annotation] of ((spec.annotations ?? []) as unknown[]).entries()) {
    const query = asRecord(annotation);
    const querySpec = asRecord(query?.spec);
    if (
      !query ||
      query.kind !== "AnnotationQuery" ||
      !querySpec ||
      typeof querySpec.enable !== "boolean" ||
      typeof querySpec.hide !== "boolean" ||
      typeof querySpec.iconColor !== "string" ||
      typeof querySpec.name !== "string"
    ) {
      invalidDashboardField(`spec.annotations[${index}]`);
    }
    validateDataQuery(querySpec.query, `spec.annotations[${index}].spec.query`);
    if (querySpec.builtIn !== undefined && typeof querySpec.builtIn !== "boolean") {
      invalidDashboardField(`spec.annotations[${index}].spec.builtIn`);
    }
    if (querySpec.placement !== undefined && querySpec.placement !== "inControlsMenu") {
      invalidDashboardField(`spec.annotations[${index}].spec.placement`);
    }
  }
  for (const [index, variable] of ((spec.variables ?? []) as unknown[]).entries()) {
    const item = asRecord(variable);
    if (
      !item ||
      !["QueryVariable", "TextVariable", "ConstantVariable", "DatasourceVariable", "IntervalVariable", "CustomVariable", "GroupByVariable", "AdhocVariable", "SwitchVariable"].includes(item.kind as string) ||
      !asRecord(item.spec)
    ) {
      invalidDashboardField(`spec.variables[${index}]`);
    }
  }
  for (const [index, link] of ((spec.links ?? []) as unknown[]).entries()) {
    const item = asRecord(link);
    if (
      !item ||
      typeof item.title !== "string" ||
      (item.type !== "link" && item.type !== "dashboards") ||
      typeof item.icon !== "string" ||
      typeof item.tooltip !== "string" ||
      (item.tags !== undefined && (!Array.isArray(item.tags) || !item.tags.every((tag) => typeof tag === "string")))
    ) {
      invalidDashboardField(`spec.links[${index}]`);
    }
    for (const key of ["asDropdown", "targetBlank", "includeVars", "keepTime"]) {
      if (item[key] !== undefined && typeof item[key] !== "boolean") {
        invalidDashboardField(`spec.links[${index}].${key}`);
      }
    }
    if (item.url !== undefined && typeof item.url !== "string") {
      invalidDashboardField(`spec.links[${index}].url`);
    }
    if (item.placement !== undefined && item.placement !== "inControlsMenu") {
      invalidDashboardField(`spec.links[${index}].placement`);
    }
    if (item.origin !== undefined) {
      const origin = asRecord(item.origin);
      if (!origin || origin.type !== "datasource" || typeof origin.group !== "string") {
        invalidDashboardField(`spec.links[${index}].origin`);
      }
    }
  }
}

function folderUid(resource: ApiResource): string | undefined {
  const value = resource.metadata.annotations["grafana.app/folder"];
  return value || undefined;
}

function validateFolderReferenceBody(
  store: ResourceStore,
  namespace: string,
  body: Record<string, unknown>,
  definition: ResourceDefinition,
  currentName?: string,
): void {
  const metadata = asRecord(body.metadata);
  const annotations = asRecord(metadata?.annotations);
  const parent = annotations?.["grafana.app/folder"];
  if (parent === undefined || parent === "") {
    return;
  }
  if (typeof parent !== "string") {
    throw new ResourceStoreError(400, "Invalid", "metadata.annotations.grafana.app/folder must be a string", {
      field: "metadata.annotations.grafana.app/folder",
    });
  }
  if (!store.get(folderDefinition, namespace, parent)) {
    throw new ResourceStoreError(404, "NotFound", `Folder ${parent} was not found`, { name: parent });
  }
  if (definition === folderDefinition && currentName) {
    const visited = new Set<string>();
    let ancestor: string | undefined = parent;
    while (ancestor) {
      if (ancestor === currentName || visited.has(ancestor)) {
        throw new ResourceStoreError(400, "Invalid", "A folder cannot be moved beneath itself or one of its descendants", {
          name: currentName,
        });
      }
      visited.add(ancestor);
      const parentFolder = store.get(folderDefinition, namespace, ancestor);
      ancestor = parentFolder ? folderUid(parentFolder) : undefined;
    }
  }
}

export function validateResourceBody(
  store: ResourceStore,
  namespace: string,
  body: Record<string, unknown>,
  definition: ResourceDefinition,
  currentName?: string,
  skipFolderReferenceValidation = false,
): void {
  if (definition.group === advisorCheckDefinition.group) {
    validateAdvisorResourceBody(store, namespace, body, definition);
  } else if (definition === folderDefinition) {
    validateFolder(body);
  } else if (definition === dashboardDefinition) {
    const previous = currentName ? store.get(definition, namespace, currentName) : null;
    validateDashboard(body, previous?.spec);
  } else if (isNotebookDefinition(definition)) {
    validateNotebookResourceBody(body, definition);
  } else if (isVariableDefinition(definition)) {
    validateVariableResourceBody(body, definition);
  } else if (definition === libraryPanelDefinition || definition === libraryPanelAlphaDefinition) {
    validateLibraryPanelResource(body, definition);
  } else if (isAnnotationDefinition(definition)) {
    validateAnnotationResourceBody(store, namespace, body, definition);
  } else if (isPlaylistDefinition(definition)) {
    validatePlaylistResourceBody(body, definition);
  } else if (isShortURLDefinition(definition)) {
    validateShortURLResourceBody(body, definition);
  } else if (isUserStorageDefinition(definition)) {
    validateUserStorageResourceBody(body, definition);
  } else if (isStarsDefinition(definition)) {
    validateStarsResourceBody(body, definition);
  } else if (isPluginDefinition(definition)) {
    validatePluginResourceBody(body);
  } else if (isCorrelationDefinition(definition)) {
    validateCorrelationResourceBody(body, definition);
  } else if (isLogsDrilldownDefinition(definition)) {
    validateLogsDrilldownResourceBody(body, definition);
  } else if (isHistorianDummyDefinition(definition)) {
    validateHistorianDummyResourceBody(body);
  } else if (isProvisioningDefinition(definition)) {
    validateProvisioningResourceBody(body, definition);
  } else if (definition.group === investigationDefinition.group) {
    validateInvestigationResourceBody(body, definition);
  } else if (definition === configDefinition) {
    validateAlertingConfigResourceBody(body);
  } else if (definition.group === notificationConfigDefinition.group) {
    if (definition.resource === "receivers") {
      validateReceiverResourceBody(store, namespace, body, definition, currentName);
    } else {
      validateNotificationResourceBody(store, namespace, body, definition, currentName);
    }
  } else {
    validateAlertingResourceBody(store, namespace, body, definition, currentName);
  }
  if (!skipFolderReferenceValidation) {
    validateFolderReferenceBody(store, namespace, body, definition, currentName);
  }
}

/**
 * Finds the kind of a repository file. Records that belong to one user or that the server manages
 * itself (stars, user storage, preferences, short URLs, snapshots, provisioning objects) are left
 * out, because anyone who can write to a repository could forge them.
 */
export function resolveProvisioningFileResourceDefinition(
  apiVersion: string,
  kind: string,
  encryptionKey?: string,
): ResourceDefinition | undefined {
  const receiver = createReceiverResourceDefinition(encryptionKey);
  const receiverAlpha = createReceiverResourceDefinition(encryptionKey, "v0alpha1");
  const definitions: readonly ResourceDefinition[] = [
    folderDefinition,
    advisorCheckDefinition,
    advisorCheckTypeDefinition,
    dashboardDefinition,
    pluginDefinition,
    notebookDefinition,
    ...variableDefinitions,
    libraryPanelAlphaDefinition,
    libraryPanelDefinition,
    alertRuleDefinition,
    recordingRuleDefinition,
    ruleSequenceDefinition,
    configDefinition,
    ...notificationAlphaResourceDefinitions,
    ...notificationResourceDefinitions,
    receiverAlpha,
    receiver,
    ...annotationResourceDefinitions,
    ...playlistResourceDefinitions,
    correlationDefinition,
    ...logsDrilldownResourceDefinitions,
    investigationDefinition,
    investigationIndexDefinition,
  ];
  return definitions.find((definition) =>
    `${definition.group}/${definition.version}` === apiVersion && definition.kind === kind,
  );
}

function configDatasourceUid(value: ApiResource | Record<string, unknown> | null): string {
  const spec = asRecord(value && "spec" in value ? value.spec : undefined);
  const externalRulerSync = asRecord(spec?.externalRulerSync);
  return typeof externalRulerSync?.datasourceUid === "string" ? externalRulerSync.datasourceUid : "";
}

async function validateConfigWrite(
  definition: ResourceDefinition,
  namespace: string,
  body: Record<string, unknown>,
  previous: ApiResource | null,
  identity: AuthenticatedIdentity,
  config: GrafanaConfig,
  worker?: AlertingConfigSyncWorker,
): Promise<void> {
  if (definition !== configDefinition) {
    return;
  }
  const nextUid = configDatasourceUid(body);
  const previousUid = configDatasourceUid(previous);
  if (!nextUid || nextUid === previousUid) {
    return;
  }
  if (config.alerting?.externalRulerUid) {
    throw new ResourceStoreError(400, "BadRequest", "external ruler UID is managed by the server configuration");
  }
  await worker?.validateConfigWrite(namespace, identity, body, previous);
}

function notifyConfigWrite(
  definition: ResourceDefinition,
  namespace: string,
  previous: ApiResource | null,
  current: ApiResource,
  worker?: AlertingConfigSyncWorker,
): void {
  if (definition === configDefinition) {
    worker?.configWritten(namespace, previous, current);
  }
}

function stampLibraryPanelActor(
  body: Record<string, unknown>,
  definition: ResourceDefinition,
  identity: AuthenticatedIdentity,
  previous?: ApiResource | null,
): void {
  if (definition !== libraryPanelDefinition && definition !== libraryPanelAlphaDefinition) {
    return;
  }
  const metadata = asRecord(body.metadata);
  if (!metadata) {
    return;
  }
  const annotations = { ...(asRecord(metadata.annotations) as Record<string, string> | null ?? {}) };
  const createdBy = previous?.metadata.annotations["grafana.app/createdBy"] || identity.user.uid;
  annotations["grafana.app/createdBy"] = createdBy;
  annotations["grafana.app/updatedBy"] = identity.user.uid;
  annotations["grafana.app/updatedTimestamp"] = new Date().toISOString();
  metadata.annotations = annotations;
}

function receiverTestLabels(value: unknown, field: string): Record<string, string> {
  if (value === undefined) {
    return {};
  }
  const record = asRecord(value);
  if (!record) {
    throw new ResourceStoreError(422, "Invalid", `${field} must be an object of string values`, { field });
  }
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof entry !== "string") {
      throw new ResourceStoreError(422, "Invalid", `${field}.${key} does not match the alert label schema`, {
        field: `${field}.${key}`,
      });
    }
    result[key] = entry;
  }
  return result;
}

function redactReceiverTestError(message: string, secureSettings: Record<string, string>): string {
  const secrets = Object.values(secureSettings).filter(Boolean).sort((left, right) => right.length - left.length);
  return secrets.reduce((result, secret) => result.replaceAll(secret, "[REDACTED]"), message);
}

async function executeReceiverIntegrationTest(
  tester: ReturnType<ReceiverIntegrationTestRegistry["get"]>,
  context: Omit<ReceiverIntegrationTestContext, "signal">,
  registry: ReceiverIntegrationTestRegistry,
): Promise<{ error?: string; duration: string }> {
  const start = Date.now();
  if (!tester) {
    return {
      error: `No receiver test adapter is registered for integration type ${context.integration.type}`,
      duration: "0.000s",
    };
  }
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const timedOut = Symbol("timed out");
    const result = await Promise.race([
      Promise.resolve().then(() => tester.test({ ...context, signal: controller.signal })),
      new Promise<typeof timedOut>((resolve) => {
        timeout = setTimeout(() => resolve(timedOut), registry.timeoutMs);
      }),
    ]);
    if (result === timedOut) {
      controller.abort();
      return {
        error: `Receiver integration test timed out after ${registry.timeoutMs}ms`,
        duration: `${((Date.now() - start) / 1_000).toFixed(3)}s`,
      };
    }
    const rawError = result && typeof result === "object" && "error" in result
      ? (result as { error?: unknown }).error
      : undefined;
    if (rawError !== undefined && typeof rawError !== "string") {
      return {
        error: "The receiver test adapter returned an invalid error value",
        duration: `${((Date.now() - start) / 1_000).toFixed(3)}s`,
      };
    }
    return {
      ...(rawError ? { error: redactReceiverTestError(rawError, context.integration.secureSettings) } : {}),
      duration: `${((Date.now() - start) / 1_000).toFixed(3)}s`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Receiver integration test failed";
    return {
      error: redactReceiverTestError(message, context.integration.secureSettings),
      duration: `${((Date.now() - start) / 1_000).toFixed(3)}s`,
    };
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}

function deleteStatus(resource: ApiResource, definition: ResourceDefinition) {
  return {
    kind: "Status",
    apiVersion: "v1",
    metadata: {},
    status: "Success",
    details: {
      name: resource.metadata.name,
      group: definition.group,
      kind: definition.resource,
      uid: resource.metadata.uid,
    },
  };
}

function encodeDeleteContinue(
  definition: ResourceDefinition,
  namespace: string,
  name: string,
  options: { labelSelector?: string; fieldSelector?: string },
): string {
  return Buffer.from(JSON.stringify({
    group: definition.group,
    resource: definition.resource,
    namespace,
    labelSelector: options.labelSelector ?? "",
    fieldSelector: options.fieldSelector ?? "",
    name,
  }), "utf8").toString("base64url");
}

function decodeDeleteContinue(
  value: string | undefined,
  definition: ResourceDefinition,
  namespace: string,
  options: { labelSelector?: string; fieldSelector?: string },
): string | undefined {
  if (!value) {
    return undefined;
  }
  try {
    const token = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Record<string, unknown>;
    if (
      token.group !== definition.group ||
      token.resource !== definition.resource ||
      token.namespace !== namespace ||
      token.labelSelector !== (options.labelSelector ?? "") ||
      token.fieldSelector !== (options.fieldSelector ?? "") ||
      typeof token.name !== "string"
    ) {
      throw new Error("invalid scope");
    }
    return token.name;
  } catch {
    throw new ResourceStoreError(400, "BadRequest", "The delete continue token is invalid");
  }
}

function registerCollectionRoutes(
  app: FastifyInstance,
  definition: ResourceDefinition,
  store: ResourceStore,
  authentication: AuthenticationService,
  users: UserStore,
  config: GrafanaConfig,
  teams: TeamStore | undefined,
  advisorCheckProvider?: AdvisorCheckProvider,
  alertingConfigSyncWorker?: AlertingConfigSyncWorker,
  quotas?: LegacyQuotaService,
): void {
  const path = `/apis/${definition.group}/${definition.version}/namespaces/:namespace/${definition.resource}`;

  app.get<{ Params: ResourceParams; Querystring: ResourceQuery }>(path, async (request, reply) => {
    const identity = await authorize(
      request,
      reply,
      authentication,
      users,
      config,
      "read",
      isShortURLDefinition(definition) || isUserStorageDefinition(definition) || isStarsDefinition(definition),
    );
    if (!identity) {
      return reply;
    }
    if (isShortURLDefinition(definition) && !isShortURLAdministrator(identity)) {
      return forbidden(reply);
    }
    if (isUserStorageDefinition(definition) && !isUserStorageAdministrator(identity)) {
      return forbidden(reply);
    }
    const scopedStarsList = isStarsDefinition(definition) && !isStarsAdministrator(identity);
    try {
      const limit = parseLimit(request.query.limit);
      const permissionFor = createResourcePermissionResolver(store, teams, identity, folderDefinition, request.params.namespace);
      if (scopedStarsList && request.query.continue) {
        throw new ResourceStoreError(400, "BadRequest", "continue token not supported");
      }
      if (scopedStarsList && request.query.labelSelector) {
        throw new ResourceStoreError(400, "BadRequest", "labelSelector not supported");
      }
      const page = store.list(definition, request.params.namespace, {
        ...(!scopedStarsList && limit !== undefined ? { limit } : {}),
        ...(request.query.continue !== undefined ? { continue: request.query.continue } : {}),
        ...(!scopedStarsList && request.query.labelSelector !== undefined ? { labelSelector: request.query.labelSelector } : {}),
        ...(request.query.fieldSelector !== undefined ? { fieldSelector: request.query.fieldSelector } : {}),
        ...(isFolderPermissionScoped(definition) ? {
          accessFilter: (resource) => permissionAllows(permissionFor(definition, resource), "read"),
          accessScope: `${identity.user.organizationId}:${identity.method}:${identity.user.id}`,
        } : {}),
      });
      const items = isStarsDefinition(definition) && scopedStarsList
        ? page.items.filter((resource) => resource.metadata.name === userStarsName(identity.user.uid)).slice(0, limit || undefined)
        : isAnnotationDefinition(definition)
          ? page.items.filter(annotationReadFilter(store, teams, identity, request.params.namespace))
          : page.items;
      return reply.send({
        kind: `${definition.kind}List`,
        apiVersion: `${definition.group}/${definition.version}`,
        metadata: {
          resourceVersion: page.resourceVersion,
          ...(page.continue ? { continue: page.continue } : {}),
        },
        items: items.map((resource) => withDashboardAccessInfo(
          store,
          teams,
          identity,
          resource,
          request.params.namespace,
          permissionFor,
        )),
      });
    } catch (error) {
      return toErrorResponse(reply, error);
    }
  });

  if (
    definition.group === alertRuleDefinition.group ||
    definition.group === notificationConfigDefinition.group ||
    isHistorianDummyDefinition(definition) ||
    isProvisioningDefinition(definition) ||
    isAnnotationDefinition(definition) ||
    isPlaylistDefinition(definition) ||
      isShortURLDefinition(definition)
  ) {
    app.post<{ Params: ResourceParams; Body: Record<string, unknown> }>(`${path}/search`, async (request, reply) => {
      const identity = await authorize(
        request, reply, authentication, users, config, "read", isShortURLDefinition(definition),
      );
      if (!identity) {
        return reply;
      }
      if (isShortURLDefinition(definition) && !isShortURLAdministrator(identity)) {
        return forbidden(reply);
      }
      try {
        const body = asRecord(request.body);
        if (!body) {
          throw new ResourceStoreError(400, "Invalid", "The search request body must be an object");
        }
        const permissionFor = createResourcePermissionResolver(store, teams, identity, folderDefinition, request.params.namespace);
        return reply.send(searchResources(
          store,
          definition,
          request.params.namespace,
          body,
          isAnnotationDefinition(definition)
            ? annotationReadFilter(store, teams, identity, request.params.namespace)
            : isFolderPermissionScoped(definition)
              ? (resource) => permissionAllows(permissionFor(definition, resource), "read")
              : undefined,
        ));
      } catch (error) {
        return toErrorResponse(reply, error);
      }
    });

  }

  if (
    (definition.group === alertRuleDefinition.group ||
      definition.group === notificationConfigDefinition.group ||
      isAnnotationDefinition(definition) ||
      isPlaylistDefinition(definition) ||
      isShortURLDefinition(definition) ||
      isStarsDefinition(definition) ||
      isUserStorageDefinition(definition) ||
      definition.collectionDelete === true ||
      definition === libraryPanelDefinition ||
      definition === libraryPanelAlphaDefinition) &&
    definition.collectionDelete !== false
  ) {
    app.delete<{ Params: ResourceParams; Querystring: ResourceQuery }>(path, async (request, reply) => {
      const identity = await authorize(
        request, reply, authentication, users, config, "write", isShortURLDefinition(definition),
      );
      if (!identity) {
        return reply;
      }
      if (isPluginDefinition(definition) && !identity.user.serverAdmin && identity.user.organizationRole !== "Admin") {
        return forbidden(reply);
      }
      if (isShortURLDefinition(definition) && !isShortURLAdministrator(identity)) {
        return forbidden(reply);
      }
      if (isUserStorageDefinition(definition) && !isUserStorageAdministrator(identity)) {
        return forbidden(reply);
      }
      if (isStarsDefinition(definition) && !isStarsAdministrator(identity)) {
        return forbidden(reply);
      }
      try {
        const options = {
          ...(request.query.labelSelector !== undefined ? { labelSelector: request.query.labelSelector } : {}),
          ...(request.query.fieldSelector !== undefined ? { fieldSelector: request.query.fieldSelector } : {}),
        };
        const limit = parseLimit(request.query.limit);
        const afterName = decodeDeleteContinue(request.query.continue, definition, request.params.namespace, options);
        const remaining = store.list(definition, request.params.namespace, options).items
          .filter((resource) => !afterName || resource.metadata.name > afterName);
        const selected = limit && limit > 0 ? remaining.slice(0, limit) : remaining;
        const permissionFor = createResourcePermissionResolver(store, teams, identity, folderDefinition, request.params.namespace);
        for (const resource of selected) {
          if (isFolderPermissionScoped(definition) && !permissionAllows(permissionFor(definition, resource), "write")) {
            return forbidden(reply);
          }
          ensureAlertingRuleCanBeDeleted(store, request.params.namespace, definition, resource.metadata.name);
          if (isAnnotationDefinition(definition) && !canAccessAnnotationScope(
            store,
            teams,
            identity,
            request.params.namespace,
            typeof resource.spec.dashboardUID === "string" ? resource.spec.dashboardUID : "",
            "write",
          )) {
            return forbidden(reply);
          }
        }
        store.withTransaction(() => {
          for (const resource of selected) {
            if (isAnnotationDefinition(definition)) {
              store.softDeleteAnnotation(definition, request.params.namespace, resource.metadata.name);
            } else {
              store.delete(definition, request.params.namespace, resource.metadata.name);
            }
          }
        });
        const lastName = selected.at(-1)?.metadata.name;
        const continueToken = lastName && remaining.length > selected.length
          ? encodeDeleteContinue(definition, request.params.namespace, lastName, options)
          : undefined;
        return reply.send({
          kind: "Status",
          apiVersion: "v1",
          metadata: {},
          status: "Success",
          details: {
            group: definition.group,
            kind: definition.kind,
            deleted: selected.length,
            ...(continueToken ? { continue: continueToken } : {}),
          },
        });
      } catch (error) {
        return toErrorResponse(reply, error);
      }
    });
  }

  if (
    (definition.group === alertRuleDefinition.group || definition.group === notificationConfigDefinition.group) &&
    definition.collectionDelete === false
  ) {
    app.delete<{ Params: ResourceParams }>(path, async (request, reply) => {
      if (!await authorize(request, reply, authentication, users, config, "write")) {
        return reply;
      }
      return reply.code(405).send({
        kind: "Status",
        apiVersion: "v1",
        metadata: {},
        status: "Failure",
        reason: "MethodNotAllowed",
        code: 405,
        message: `Collection deletion is not supported for ${definition.kind}`,
      });
    });
  }

  app.post<{ Params: ResourceParams; Body: ResourceBody }>(path, async (request, reply) => {
    const identity = await authorize(
      request,
      reply,
      authentication,
      users,
      config,
      isFolderPermissionScoped(definition) || isShortURLDefinition(definition) || isUserStorageDefinition(definition) || isStarsDefinition(definition)
        ? "read"
        : "write",
      isShortURLDefinition(definition) || isUserStorageDefinition(definition) || isStarsDefinition(definition),
    );
    if (!identity) {
      return reply;
    }
    if (isPluginDefinition(definition) && !identity.user.serverAdmin && identity.user.organizationRole !== "Admin") {
      return forbidden(reply);
    }
    try {
      const body = asRecord(request.body);
      if (!body) {
        throw new ResourceStoreError(400, "Invalid", "The request body must be an object");
      }
      if (isFolderPermissionScoped(definition)) {
        const metadata = asRecord(body.metadata);
        const annotations = asRecord(metadata?.annotations);
        const parentUid = typeof annotations?.["grafana.app/folder"] === "string"
          ? annotations["grafana.app/folder"]
          : "";
        if (parentUid) {
          if (!ensureResourcePermission(
            reply,
            store,
            teams,
            identity,
            folderDefinition,
            request.params.namespace,
            parentUid,
            "write",
          )) {
            return reply;
          }
        } else if (definition === dashboardDefinition) {
          if (!ensureResourcePermission(
            reply,
            store,
            teams,
            identity,
            folderDefinition,
            request.params.namespace,
            "general",
            "write",
          )) {
            return reply;
          }
        } else if (!ensureRootWrite(reply, identity)) {
          return reply;
        }
      }
      stampLibraryPanelActor(body, definition, identity);
      stampAnnotationActor(body, definition, identity);
      validateResourceBody(
        store,
        request.params.namespace,
        body,
        definition,
      );
      await validateConfigWrite(definition, request.params.namespace, body, null, identity, config, alertingConfigSyncWorker);
      if (isUserStorageDefinition(definition)) {
        const metadata = asRecord(body.metadata);
        const name = typeof metadata?.name === "string" ? metadata.name : "";
        if (!canAccessUserStorage(identity, name)) {
          throw new ResourceStoreError(422, "Invalid", "metadata.name must identify UserStorage owned by the authenticated user", {
            field: "metadata.name",
          });
        }
      }
      if (isStarsDefinition(definition)) {
        const metadata = asRecord(body.metadata);
        const name = typeof metadata?.name === "string" ? metadata.name : "";
        if (!canAccessStars(identity, name)) {
          throw new ResourceStoreError(422, "Invalid", "metadata.name must identify Stars owned by the authenticated user", {
            field: "metadata.name",
          });
        }
      }
      const annotationSpec = isAnnotationDefinition(definition) ? asRecord(body.spec) : null;
      if (isAnnotationDefinition(definition) && !canAccessAnnotationScope(
        store,
        teams,
        identity,
        request.params.namespace,
        typeof annotationSpec?.dashboardUID === "string" ? annotationSpec.dashboardUID : "",
        "write",
      )) {
        return forbidden(reply);
      }
      if (definition === dashboardDefinition) {
        const organizationId = namespaceOrganizationId(request.params.namespace);
        if (organizationId !== null) {
          quotas?.assertOrganizationQuotaAvailable(organizationId, "dashboard");
        }
      } else if (definition === alertRuleDefinition) {
        const organizationId = namespaceOrganizationId(request.params.namespace);
        if (organizationId !== null) {
          quotas?.assertOrganizationQuotaAvailable(organizationId, "alert_rule");
        }
      }
      let resource = store.create(definition, request.params.namespace, body);
      notifyConfigWrite(definition, request.params.namespace, null, resource, alertingConfigSyncWorker);
      if (definition === advisorCheckDefinition && advisorCheckProvider) {
        resource = await processAdvisorCheck(store, request.params.namespace, identity, resource, advisorCheckProvider);
      }
      if (isAnnotationDefinition(definition)) {
        store.getLegacyAnnotationId(request.params.namespace, resource.metadata.name);
      }
      if (isPlaylistDefinition(definition)) {
        store.getLegacyPlaylistId(request.params.namespace, resource.metadata.name);
      }
      if (definition === dashboardDefinition) {
        recordDashboardVersion(store, resource, identity);
      }
      return reply.code(201).send(withDashboardAccessInfo(store, teams, identity, resource, request.params.namespace));
    } catch (error) {
      return toErrorResponse(reply, error);
    }
  });
}

function registerNamedRoutes(
  app: FastifyInstance,
  definition: ResourceDefinition,
  store: ResourceStore,
  authentication: AuthenticationService,
  users: UserStore,
  config: GrafanaConfig,
  teams: TeamStore | undefined,
  receiverTestRegistry?: ReceiverIntegrationTestRegistry,
  advisorCheckProvider?: AdvisorCheckProvider,
  alertingConfigSyncWorker?: AlertingConfigSyncWorker,
  quotas?: LegacyQuotaService,
): void {
  const path = `/apis/${definition.group}/${definition.version}/namespaces/:namespace/${definition.resource}/:name`;

  app.get<{ Params: ResourceParams }>(path, async (request, reply) => {
    const identity = await authorize(
      request,
      reply,
      authentication,
      users,
      config,
      "read",
      isShortURLDefinition(definition) || isUserStorageDefinition(definition) || isStarsDefinition(definition),
    );
    if (!identity) {
      return reply;
    }
    if (isStarsDefinition(definition) && !canAccessStars(identity, request.params.name ?? "")) {
      return forbidden(reply);
    }
    if (isUserStorageDefinition(definition) && !canAccessUserStorage(identity, request.params.name ?? "")) {
      return forbidden(reply);
    }
    const resource = store.get(definition, request.params.namespace, request.params.name ?? "");
    if (!resource) {
      return toErrorResponse(reply, new ResourceStoreError(404, "NotFound", `${definition.kind} ${request.params.name} was not found`, {
        name: request.params.name,
      }));
    }
    if (isFolderPermissionScoped(definition) && !ensureResourcePermission(
      reply,
      store,
      teams,
      identity,
      definition,
      request.params.namespace,
      request.params.name ?? "",
      "read",
    )) {
      return reply;
    }
    if (isAnnotationDefinition(definition) && !canAccessAnnotationScope(
      store,
      teams,
      identity,
      request.params.namespace,
      typeof resource.spec.dashboardUID === "string" ? resource.spec.dashboardUID : "",
      "read",
    )) {
      return toErrorResponse(reply, new ResourceStoreError(404, "NotFound", `${definition.kind} ${request.params.name} was not found`, {
        name: request.params.name,
      }));
    }
    if (isAnnotationDefinition(definition) && resource.metadata.deletionTimestamp) {
      return toErrorResponse(reply, new ResourceStoreError(410, "Gone", `annotation \"${resource.metadata.name}\" has been deleted`, {
        name: resource.metadata.name,
      }));
    }
    return reply.send(withDashboardAccessInfo(store, teams, identity, resource, request.params.namespace));
  });

  if (isFolderOrDashboard(definition)) {
    app.get<{ Params: ResourceParams }>(`${path}/access`, async (request, reply) => {
      const identity = await authorize(request, reply, authentication, users, config, "read");
      if (!identity) {
        return reply;
      }
      const name = request.params.name ?? "";
      const resource = definition === folderDefinition
        ? folderResourceOrGeneral(store, request.params.namespace, name)
        : store.get(definition, request.params.namespace, name);
      if (!resource) {
        return toErrorResponse(reply, new ResourceStoreError(404, "NotFound", `${definition.kind} ${name} was not found`, { name }));
      }
      if (!ensureResourcePermission(
        reply,
        store,
        teams,
        identity,
        definition,
        request.params.namespace,
        name,
        "read",
      )) {
        return reply;
      }
      const permissionLevel = resourcePermissionLevel(store, teams, identity, definition, request.params.namespace, name);
      return reply.send(definition === folderDefinition
        ? folderAccessInfo(permissionLevel)
        : dashboardAccessInfo(
          permissionLevel,
          typeof resource.spec.title === "string" ? resource.spec.title : resource.metadata.name,
          resource.metadata.name,
        ));
    });
  }

  app.put<{ Params: ResourceParams; Body: ResourceBody }>(path, async (request, reply) => {
    const identity = await authorizeResourceAction(
      request, reply, authentication, users, teams, store, config, definition, "write",
    );
    if (!identity) {
      return reply;
    }
    try {
      const body = asRecord(request.body);
      if (!body) {
        throw new ResourceStoreError(400, "Invalid", "The request body must be an object");
      }
      const name = request.params.name ?? "";
      const existingResource = store.get(definition, request.params.namespace, name);
      if (isUserStorageDefinition(definition) && !existingResource) {
        throw new ResourceStoreError(404, "NotFound", `${definition.kind} ${name} was not found`, { name });
      }
      if (isShortURLDefinition(definition)) {
        body.status = existingResource?.status ?? { lastSeenAt: 0 };
      }
      if (isAnnotationDefinition(definition) && existingResource?.metadata.deletionTimestamp) {
        throw new ResourceStoreError(410, "Gone", `annotation \"${name}\" has been deleted`, { name });
      }
      if (isFolderPermissionScoped(definition) && !ensureParentFolderWrite(
        reply,
        store,
        teams,
        identity,
        definition,
        request.params.namespace,
        body,
        existingResource,
      )) {
        return reply;
      }
      const previous = definition === libraryPanelDefinition || definition === libraryPanelAlphaDefinition
        ? store.get(definition, request.params.namespace, name)
        : null;
      stampLibraryPanelActor(body, definition, identity, previous);
      if (isAnnotationDefinition(definition)) {
        stampAnnotationActor(body, definition, identity, existingResource);
      }
      validateResourceBody(store, request.params.namespace, body, definition, request.params.name);
      await validateConfigWrite(
        definition,
        request.params.namespace,
        body,
        existingResource,
        identity,
        config,
        alertingConfigSyncWorker,
      );
      if (!existingResource && definition === dashboardDefinition) {
        const organizationId = namespaceOrganizationId(request.params.namespace);
        if (organizationId !== null) {
          quotas?.assertOrganizationQuotaAvailable(organizationId, "dashboard");
        }
      } else if (!existingResource && definition === alertRuleDefinition) {
        const organizationId = namespaceOrganizationId(request.params.namespace);
        if (organizationId !== null) {
          quotas?.assertOrganizationQuotaAvailable(organizationId, "alert_rule");
        }
      }
      if (isAnnotationDefinition(definition) && existingResource) {
        validateAnnotationUpdate(existingResource, body);
      }
      const annotationSpec = isAnnotationDefinition(definition) ? asRecord(body.spec) : null;
      if (isAnnotationDefinition(definition) && (
        (existingResource && !canAccessAnnotationScope(
          store,
          teams,
          identity,
          request.params.namespace,
          typeof existingResource.spec.dashboardUID === "string" ? existingResource.spec.dashboardUID : "",
          "write",
        )) ||
        !canAccessAnnotationScope(
          store,
          teams,
          identity,
          request.params.namespace,
          typeof annotationSpec?.dashboardUID === "string" ? annotationSpec.dashboardUID : "",
          "write",
        )
      )) {
        return forbidden(reply);
      }
      const result = store.replace(definition, request.params.namespace, name, body);
      notifyConfigWrite(definition, request.params.namespace, existingResource, result.resource, alertingConfigSyncWorker);
      const resource = definition === advisorCheckDefinition && advisorCheckProvider &&
        (result.created || existingResource?.metadata.annotations[advisorCheckRetryAnnotation] !==
          result.resource.metadata.annotations[advisorCheckRetryAnnotation])
        ? await processAdvisorCheck(store, request.params.namespace, identity, result.resource, advisorCheckProvider)
        : result.resource;
      if (isAnnotationDefinition(definition)) {
        store.getLegacyAnnotationId(request.params.namespace, result.resource.metadata.name);
      }
      if (isPlaylistDefinition(definition)) {
        store.getLegacyPlaylistId(request.params.namespace, result.resource.metadata.name);
      }
      if (definition === dashboardDefinition) {
        recordDashboardVersion(store, result.resource, identity);
      }
      return reply.code(result.created ? 201 : 200).send(
        withDashboardAccessInfo(store, teams, identity, resource, request.params.namespace),
      );
    } catch (error) {
      return toErrorResponse(reply, error);
    }
  });

  app.patch<{ Params: ResourceParams; Body: ResourceBody }>(path, async (request, reply) => {
    const identity = await authorizeResourceAction(
      request, reply, authentication, users, teams, store, config, definition, "write",
    );
    if (!identity) {
      return reply;
    }
    try {
      const body = asRecord(request.body);
      if (!body) {
        throw new ResourceStoreError(400, "Invalid", "The request body must be an object");
      }
      const name = request.params.name ?? "";
      const existing = store.get(definition, request.params.namespace, name);
      if (!existing && !isStarsDefinition(definition)) {
        throw new ResourceStoreError(404, "NotFound", `${definition.kind} ${request.params.name} was not found`, {
          name: request.params.name,
        });
      }
      if (isAnnotationDefinition(definition) && existing?.metadata.deletionTimestamp) {
        throw new ResourceStoreError(410, "Gone", `annotation \"${existing.metadata.name}\" has been deleted`, {
          name: existing.metadata.name,
        });
      }
      const base = existing ?? {
        apiVersion: `${definition.group}/${definition.version}`,
        kind: definition.kind,
        metadata: { name },
        spec: { resource: [] },
      };
      const candidate = mergeResourcePatch(base as unknown as Record<string, unknown>, body, definition);
      if (existing) {
        stampLibraryPanelActor(candidate, definition, identity, existing);
        stampAnnotationActor(candidate, definition, identity, existing);
        const candidateMetadata = asRecord(candidate.metadata);
        if (candidateMetadata) candidateMetadata.resourceVersion ||= existing.metadata.resourceVersion;
      }
      if (isFolderPermissionScoped(definition) && !ensureParentFolderWrite(
        reply,
        store,
        teams,
        identity,
        definition,
        request.params.namespace,
        candidate,
        existing,
      )) {
        return reply;
      }
      validateResourceBody(store, request.params.namespace, candidate, definition, request.params.name);
      await validateConfigWrite(
        definition,
        request.params.namespace,
        candidate,
        existing,
        identity,
        config,
        alertingConfigSyncWorker,
      );
      if (isAnnotationDefinition(definition) && existing) {
        validateAnnotationUpdate(existing, candidate);
      }
      const annotationSpec = isAnnotationDefinition(definition) ? asRecord(candidate.spec) : null;
      if (isAnnotationDefinition(definition) && existing && (
        !canAccessAnnotationScope(
          store,
          teams,
          identity,
          request.params.namespace,
          typeof existing.spec.dashboardUID === "string" ? existing.spec.dashboardUID : "",
          "write",
        ) ||
        !canAccessAnnotationScope(
          store,
          teams,
          identity,
          request.params.namespace,
          typeof annotationSpec?.dashboardUID === "string" ? annotationSpec.dashboardUID : "",
          "write",
        )
      )) {
        return forbidden(reply);
      }
      if (isShortURLDefinition(definition)) {
        candidate.status = existing?.status ?? { lastSeenAt: 0 };
      }
      const replacement = definition === libraryPanelDefinition || definition === libraryPanelAlphaDefinition || isAnnotationDefinition(definition) || isShortURLDefinition(definition) || isStarsDefinition(definition)
        ? store.replace(definition, request.params.namespace, name, candidate)
        : null;
      let resource = replacement?.resource ?? store.patch(definition, request.params.namespace, name, body);
      notifyConfigWrite(definition, request.params.namespace, existing, resource, alertingConfigSyncWorker);
      if (definition === advisorCheckDefinition && advisorCheckProvider &&
          existing?.metadata.annotations[advisorCheckRetryAnnotation] !== resource.metadata.annotations[advisorCheckRetryAnnotation]) {
        resource = await processAdvisorCheck(store, request.params.namespace, identity, resource, advisorCheckProvider);
      }
      if (definition === starsDefinition && replacement?.created) {
        return reply.code(201).send(withDashboardAccessInfo(store, teams, identity, resource, request.params.namespace));
      }
      if (isAnnotationDefinition(definition)) {
        store.getLegacyAnnotationId(request.params.namespace, resource.metadata.name);
      }
      if (isPlaylistDefinition(definition)) {
        store.getLegacyPlaylistId(request.params.namespace, resource.metadata.name);
      }
      if (definition === dashboardDefinition) {
        recordDashboardVersion(store, resource, identity);
      }
      return reply.send(withDashboardAccessInfo(store, teams, identity, resource, request.params.namespace));
    } catch (error) {
      return toErrorResponse(reply, error);
    }
  });

  app.delete<{ Params: ResourceParams }>(path, async (request, reply) => {
    const identity = await authorizeResourceAction(
      request, reply, authentication, users, teams, store, config, definition, "write",
    );
    if (!identity) {
      return reply;
    }
    try {
      const name = request.params.name ?? "";
      const existing = isAnnotationDefinition(definition) ? store.get(definition, request.params.namespace, name) : null;
      if (existing && !canAccessAnnotationScope(
        store,
        teams,
        identity,
        request.params.namespace,
        typeof existing.spec.dashboardUID === "string" ? existing.spec.dashboardUID : "",
        "write",
      )) {
        return forbidden(reply);
      }
      ensureAlertingRuleCanBeDeleted(store, request.params.namespace, definition, name);
      const resource = store.withTransaction(() => {
        if (definition === folderDefinition) {
          const preferenceName = `folder-${name}`;
          if (store.get(dashboardPreferencesDefinition, request.params.namespace, preferenceName)) {
            store.delete(dashboardPreferencesDefinition, request.params.namespace, preferenceName);
          }
        }
        return isAnnotationDefinition(definition)
          ? store.softDeleteAnnotation(definition, request.params.namespace, name)
          : store.delete(definition, request.params.namespace, name);
      });
      return reply.send(deleteStatus(resource, definition));
    } catch (error) {
      return toErrorResponse(reply, error);
    }
  });

  if (definition.resource === "receivers" && receiverTestRegistry) {
    app.post<{ Params: ResourceParams; Body: Record<string, unknown> }>(`${path}/test`, async (request, reply) => {
      if (!await authorize(request, reply, authentication, users, config, "write")) {
        return reply;
      }
      try {
        const body = asRecord(request.body);
        if (!body) {
          throw new ResourceStoreError(400, "Invalid", "The receiver test body must be an object");
        }
        const integration = asRecord(body.integration);
        const alert = asRecord(body.alert);
        if (!integration || !alert) {
          throw new ResourceStoreError(400, "Invalid", "integration and alert are required objects");
        }
        const labels = receiverTestLabels(alert.labels, "alert.labels");
        const annotations = receiverTestLabels(alert.annotations, "alert.annotations");
        const receiverName = request.params.name ?? "";
        const existing = receiverName === "-"
          ? null
          : store.getWithStoredSpec(definition, request.params.namespace, receiverName);
        if (receiverName !== "-" && !existing) {
          throw new ResourceStoreError(404, "NotFound", `Receiver ${receiverName} was not found`, { name: receiverName });
        }
        const tester = typeof integration.type === "string" ? receiverTestRegistry.get(integration.type) : undefined;
        const resolvedIntegration = resolveReceiverIntegrationForTest(
          integration,
          receiverName,
          existing?.storedSpec,
          config.security.encryptionKey,
          Boolean(tester),
        );
        const testResult = await executeReceiverIntegrationTest(
          tester,
          {
            receiverName: existing ? existing.resource.metadata.name : "test-receiver",
            ...(existing ? { receiver: existing.resource } : {}),
            integration: resolvedIntegration,
            alert: { labels, annotations },
          },
          receiverTestRegistry,
        );
        return reply.send({
          apiVersion: `${definition.group}/${definition.version}`,
          kind: "ReceiverIntegrationTest",
          status: testResult.error ? "failure" : "success",
          duration: testResult.duration,
          ...(testResult.error ? { error: testResult.error } : {}),
        });
      } catch (error) {
        return toErrorResponse(reply, error);
      }
    });
  }

  if (definition.statusSubresource) {
    const statusPath = `${path}/status`;
    app.get<{ Params: ResourceParams }>(statusPath, async (request, reply) => {
      const identity = await authorize(
        request, reply, authentication, users, config, "read", isShortURLDefinition(definition),
      );
      if (!identity) {
        return reply;
      }
      const resource = store.get(definition, request.params.namespace, request.params.name ?? "");
      if (!resource) {
        return toErrorResponse(reply, new ResourceStoreError(404, "NotFound", `${definition.kind} ${request.params.name} was not found`, {
          name: request.params.name,
        }));
      }
      if (isFolderPermissionScoped(definition) && !ensureResourcePermission(
        reply, store, teams, identity, definition, request.params.namespace, resource.metadata.name, "read",
      )) {
        return reply;
      }
      if (isAnnotationDefinition(definition) && !canAccessAnnotationScope(
        store,
        teams,
        identity,
        request.params.namespace,
        typeof resource.spec.dashboardUID === "string" ? resource.spec.dashboardUID : "",
        "read",
      )) {
        return toErrorResponse(reply, new ResourceStoreError(404, "NotFound", `${definition.kind} ${request.params.name} was not found`, {
          name: request.params.name,
        }));
      }
      if (isAnnotationDefinition(definition) && resource.metadata.deletionTimestamp) {
        return toErrorResponse(reply, new ResourceStoreError(410, "Gone", `annotation \"${resource.metadata.name}\" has been deleted`, {
          name: resource.metadata.name,
        }));
      }
      return reply.send(resource);
    });

    app.put<{ Params: ResourceParams; Body: ResourceBody }>(statusPath, async (request, reply) => {
      const identity = await authorize(
        request,
        reply,
        authentication,
        users,
        config,
        isShortURLDefinition(definition) ? "read" : "write",
        isShortURLDefinition(definition),
      );
      if (!identity) {
        return reply;
      }
      if (isPluginDefinition(definition) && !identity.user.serverAdmin && identity.user.organizationRole !== "Admin") {
        return forbidden(reply);
      }
      if (isShortURLDefinition(definition) && !isShortURLAdministrator(identity)) {
        return forbidden(reply);
      }
      if (isFolderPermissionScoped(definition) && !ensureResourcePermission(
        reply, store, teams, identity, definition, request.params.namespace, request.params.name ?? "", "write",
      )) {
        return reply;
      }
      try {
        const body = asRecord(request.body);
        const metadata = asRecord(body?.metadata);
        const status = asRecord(body?.status);
        if (!body || !metadata || !status) {
          throw new ResourceStoreError(400, "Invalid", "metadata and status are required");
        }
        if (definition.group === advisorCheckDefinition.group) {
          validateAdvisorStatus(definition, status);
        } else if (isAnnotationDefinition(definition)) {
          validateAnnotationStatus(status);
        } else if (isPlaylistDefinition(definition)) {
          validatePlaylistStatus(status);
        } else if (isShortURLDefinition(definition)) {
          validateShortURLStatus(status);
        } else if (definition === libraryPanelDefinition || definition === libraryPanelAlphaDefinition) {
          validateLibraryPanelStatus(status, definition);
        } else if (definition.group === notificationConfigDefinition.group) {
          validateNotificationStatus(definition, status);
        } else if (isLogsDrilldownDefinition(definition)) {
          validateLogsDrilldownStatus(status);
        } else if (isHistorianDummyDefinition(definition)) {
          validateHistorianDummyStatus(status);
        } else if (isProvisioningDefinition(definition)) {
          validateProvisioningResourceStatus(status, definition);
        } else if (isPluginDefinition(definition)) {
          validatePluginStatus(status);
        } else if (definition === configDefinition) {
          validateAlertingConfigStatus(status);
        } else {
          validateAlertingStatus(definition, status);
        }
        if (definition.group === advisorCheckDefinition.group) {
          validateAdvisorStatus(definition, status);
        } else if (isAnnotationDefinition(definition)) {
          const existing = store.get(definition, request.params.namespace, request.params.name ?? "");
          if (existing && !canAccessAnnotationScope(
            store,
            teams,
            identity,
            request.params.namespace,
            typeof existing.spec.dashboardUID === "string" ? existing.spec.dashboardUID : "",
            "write",
          )) {
            return forbidden(reply);
          }
        }
        const version = typeof metadata.resourceVersion === "string" ? metadata.resourceVersion : undefined;
        return reply.send(store.updateStatus(definition, request.params.namespace, request.params.name ?? "", status, version));
      } catch (error) {
        return toErrorResponse(reply, error);
      }
    });

    app.patch<{ Params: ResourceParams; Body: ResourceBody }>(statusPath, async (request, reply) => {
      const identity = await authorize(
        request,
        reply,
        authentication,
        users,
        config,
        isShortURLDefinition(definition) ? "read" : "write",
        isShortURLDefinition(definition),
      );
      if (!identity) {
        return reply;
      }
      if (isPluginDefinition(definition) && !identity.user.serverAdmin && identity.user.organizationRole !== "Admin") {
        return forbidden(reply);
      }
      if (isShortURLDefinition(definition) && !isShortURLAdministrator(identity)) {
        return forbidden(reply);
      }
      if (isFolderPermissionScoped(definition) && !ensureResourcePermission(
        reply, store, teams, identity, definition, request.params.namespace, request.params.name ?? "", "write",
      )) {
        return reply;
      }
      try {
        const body = asRecord(request.body);
        if (!body) {
          throw new ResourceStoreError(400, "Invalid", "The request body must be an object");
        }
        const existing = store.get(definition, request.params.namespace, request.params.name ?? "");
        if (!existing) {
          throw new ResourceStoreError(404, "NotFound", `${definition.kind} ${request.params.name} was not found`, {
            name: request.params.name,
          });
        }
        const candidate = mergeResourcePatch(existing as unknown as Record<string, unknown>, body, definition);
        const metadata = asRecord(candidate.metadata);
        const status = asRecord(candidate.status);
        if (!metadata || !status) {
          throw new ResourceStoreError(400, "Invalid", "status must be an object");
        }
        if (isAnnotationDefinition(definition)) {
          validateAnnotationStatus(status);
        } else if (isPlaylistDefinition(definition)) {
          validatePlaylistStatus(status);
        } else if (isShortURLDefinition(definition)) {
          validateShortURLStatus(status);
        } else if (definition === libraryPanelDefinition || definition === libraryPanelAlphaDefinition) {
          validateLibraryPanelStatus(status, definition);
        } else if (definition.group === notificationConfigDefinition.group) {
          validateNotificationStatus(definition, status);
        } else if (isLogsDrilldownDefinition(definition)) {
          validateLogsDrilldownStatus(status);
        } else if (isHistorianDummyDefinition(definition)) {
          validateHistorianDummyStatus(status);
        } else if (isProvisioningDefinition(definition)) {
          validateProvisioningResourceStatus(status, definition);
        } else if (isPluginDefinition(definition)) {
          validatePluginStatus(status);
        } else if (definition === configDefinition) {
          validateAlertingConfigStatus(status);
        } else {
          validateAlertingStatus(definition, status);
        }
        if (isAnnotationDefinition(definition) && !canAccessAnnotationScope(
          store,
          teams,
          identity,
          request.params.namespace,
          typeof existing.spec.dashboardUID === "string" ? existing.spec.dashboardUID : "",
          "write",
        )) {
          return forbidden(reply);
        }
        const version = typeof metadata.resourceVersion === "string" ? metadata.resourceVersion : undefined;
        return reply.send(store.updateStatus(definition, request.params.namespace, request.params.name ?? "", status, version));
      } catch (error) {
        return toErrorResponse(reply, error);
      }
    });
  }
}

interface StarsRouteParams extends ResourceParams {
  group: string;
  kind: string;
  id: string;
}

function isUserStarsName(name: string): boolean {
  return /^user-[A-Za-z0-9_-]+$/.test(name);
}

function updateStarsRecord(
  store: ResourceStore,
  namespace: string,
  name: string,
  item: { group: string; kind: string; id: string },
  remove: boolean,
): void {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const existing = store.get(starsDefinition, namespace, name);
    const spec = updateStarInSpec(existing?.spec ?? { resource: [] }, item.group, item.kind, item.id, remove);
    const resources = Array.isArray(spec.resource) ? spec.resource : [];
    if (remove && resources.length === 0) {
      if (existing) {
        store.delete(starsDefinition, namespace, name);
      }
      return;
    }

    const metadata: Record<string, unknown> = existing
      ? { ...existing.metadata }
      : { name, namespace };
    metadata.name = name;
    metadata.namespace = namespace;
    if (existing) {
      metadata.resourceVersion = existing.metadata.resourceVersion;
    } else {
      delete metadata.resourceVersion;
    }
    try {
      store.replace(starsDefinition, namespace, name, {
        apiVersion: `${starsDefinition.group}/${starsDefinition.version}`,
        kind: starsDefinition.kind,
        metadata,
        spec,
      });
      return;
    } catch (error) {
      if (!(error instanceof ResourceStoreError) || error.statusCode !== 409 || attempt === 2) {
        throw error;
      }
    }
  }
}

function registerStarsCustomRoutes(
  app: FastifyInstance,
  store: ResourceStore,
  authentication: AuthenticationService,
  users: UserStore,
  config: GrafanaConfig,
): void {
  const discoveryPath = `/apis/${starsDefinition.group}/${starsDefinition.version}`;
  const discovery = async () => ({
    apiVersion: "v1",
    kind: "APIResourceList",
    groupVersion: `${starsDefinition.group}/${starsDefinition.version}`,
    resources: [
      {
        name: starsDefinition.resource,
        singularName: "stars",
        namespaced: true,
        kind: starsDefinition.kind,
        verbs: ["create", "delete", "deletecollection", "get", "list", "patch", "update"],
        shortNames: [],
      },
    ],
  });
  app.get(discoveryPath, discovery);

  app.get("/api/user/stars", async (request, reply) => {
    const identity = await authenticateIdentityOnly(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    const existing = store.get(
      starsDefinition,
      resourceNamespace(identity.user.organizationId),
      userStarsName(identity.user.uid),
    );
    const resources = Array.isArray(existing?.spec.resource) ? existing.spec.resource : [];
    const dashboardStars = resources.find((value) => {
      const item = asRecord(value);
      return item?.group === "dashboard.grafana.app" && item.kind === "Dashboard";
    });
    const names = asRecord(dashboardStars)?.names;
    return reply.send(Array.isArray(names) ? names.filter((name): name is string => typeof name === "string") : []);
  });

  const legacyDashboardStar = async (
    request: FastifyRequest<{ Params: { uid: string } }>,
    reply: FastifyReply,
    remove: boolean,
  ) => {
    const identity = await authenticateIdentityOnly(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    const uid = request.params.uid;
    if (!uid) {
      return reply.code(400).send({ message: "Invalid dashboard UID" });
    }
    try {
      updateStarsRecord(
        store,
        resourceNamespace(identity.user.organizationId),
        userStarsName(identity.user.uid),
        { group: "dashboard.grafana.app", kind: "Dashboard", id: uid },
        remove,
      );
      return reply.send({ message: remove ? "Dashboard unstarred" : "Dashboard starred!" });
    } catch (error) {
      return toErrorResponse(reply, error);
    }
  };
  app.post<{ Params: { uid: string } }>("/api/user/stars/dashboard/uid/:uid", (request, reply) => legacyDashboardStar(request, reply, false));
  app.delete<{ Params: { uid: string } }>("/api/user/stars/dashboard/uid/:uid", (request, reply) => legacyDashboardStar(request, reply, true));

  const path = `${discoveryPath}/namespaces/:namespace/${starsDefinition.resource}/:name/update/:group/:kind/:id`;
  const update = async (
    request: FastifyRequest<{ Params: StarsRouteParams }>,
    reply: FastifyReply,
    remove: boolean,
  ) => {
    const identity = await authorize(
      request as FastifyRequest<{ Params: ResourceParams }>,
      reply,
      authentication,
      users,
      config,
      "read",
      true,
    );
    if (!identity) {
      return reply;
    }
    const name = request.params.name ?? "";
    if (!isUserStarsName(name)) {
      return toErrorResponse(reply, new ResourceStoreError(400, "BadRequest", "only works with user stars"));
    }
    if (!canAccessStars(identity, name)) {
      return forbidden(reply);
    }
    try {
      updateStarsRecord(store, request.params.namespace, name, {
        group: request.params.group,
        kind: request.params.kind,
        id: request.params.id,
      }, remove);
      return reply.send({ kind: "Status", apiVersion: "v1", metadata: {}, status: "Success", code: 200 });
    } catch (error) {
      return toErrorResponse(reply, error);
    }
  };
  app.put<{ Params: StarsRouteParams }>(path, (request, reply) => update(request, reply, false));
  app.delete<{ Params: StarsRouteParams }>(path, (request, reply) => update(request, reply, true));
}

function pluginMetaRecord(
  plugin: ApiResource,
  spec?: Record<string, unknown>,
  resolution?: { reason: "NotFound" | "Unavailable"; message: string; retryable: boolean },
): Record<string, unknown> {
  return {
    apiVersion: `${pluginDefinition.group}/${pluginDefinition.version}`,
    kind: "Meta",
    metadata: {
      name: plugin.metadata.name,
      namespace: plugin.metadata.namespace,
    },
    spec: spec ?? {},
    ...(resolution ? { status: { resolution } } : {}),
  };
}

function pluginMetaReference(plugin: ApiResource): {
  id: string;
  version: string;
  parentId?: string;
} {
  return {
    id: typeof plugin.spec.id === "string" ? plugin.spec.id : plugin.metadata.name,
    version: typeof plugin.spec.version === "string" ? plugin.spec.version : "",
    ...(typeof plugin.spec.parentId === "string" ? { parentId: plugin.spec.parentId } : {}),
  };
}

function pluginMetadataIsHidden(spec: Record<string, unknown>): boolean {
  return asRecord(spec.pluginJson)?.state === "alpha";
}

function pluginMetadataUnavailable(): ResourceStoreError {
  return new ResourceStoreError(503, "ServiceUnavailable", "Plugin metadata could not be retrieved from a provider");
}

function legacyPluginListItem(
  plugin: ApiResource,
  metadata: Record<string, unknown>,
  config: GrafanaConfig,
): Record<string, unknown> {
  const reference = pluginMetaReference(plugin);
  const pluginJson = asRecord(metadata.pluginJson) ?? {};
  const signature = asRecord(metadata.signature) ?? {};
  const angular = asRecord(pluginJson.angular);
  const appSubUrl = (() => {
    try {
      return new URL(config.rootUrl ?? "http://grafana.local/").pathname.replace(/\/+$/, "");
    } catch {
      return "";
    }
  })();
  const defaultNavUrl = typeof pluginJson.defaultNavUrl === "string" && pluginJson.defaultNavUrl !== ""
    ? pluginJson.defaultNavUrl
    : `/plugins/${reference.id}/`;

  return {
    id: reference.id,
    name: typeof pluginJson.name === "string" ? pluginJson.name : reference.id,
    type: typeof pluginJson.type === "string" ? pluginJson.type : "",
    enabled: true,
    info: asRecord(pluginJson.info) ?? {},
    dependencies: asRecord(pluginJson.dependencies) ?? {},
    latestVersion: typeof pluginJson.latestVersion === "string" ? pluginJson.latestVersion : "",
    hasUpdate: pluginJson.hasUpdate === true,
    defaultNavUrl: `${appSubUrl}${defaultNavUrl.startsWith("/") ? defaultNavUrl : `/${defaultNavUrl}`}`,
    category: typeof pluginJson.category === "string" ? pluginJson.category : "",
    state: typeof pluginJson.state === "string" ? pluginJson.state : "stable",
    signature: typeof signature.status === "string" ? signature.status : "",
    signatureType: typeof signature.type === "string" ? signature.type : "",
    signatureOrg: typeof signature.org === "string" ? signature.org : "",
    angularDetected: angular?.detected === true,
  };
}

async function mapWithConcurrency<Input, Output>(
  values: readonly Input[],
  concurrency: number,
  operation: (value: Input) => Promise<Output>,
): Promise<Output[]> {
  const results = new Array<Output>(values.length);
  let nextIndex = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= values.length) {
        return;
      }
      results[index] = await operation(values[index]!);
    }
  }));
  return results;
}

function registerPluginMetaRoutes(
  app: FastifyInstance,
  store: ResourceStore,
  authentication: AuthenticationService,
  users: UserStore,
  config: GrafanaConfig,
  provider: PluginMetadataProvider,
): void {
  app.get("/api/plugins", async (request, reply) => {
    const identity = await authenticateIdentityOnly(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    const query = asRecord(request.query) ?? {};
    const typeFilter = typeof query.type === "string" ? query.type : "";
    const enabledFilter = typeof query.enabled === "string" ? query.enabled : "";
    const embeddedFilter = typeof query.embedded === "string" ? query.embedded : "";
    const coreFilter = typeof query.core === "string" ? query.core : "";
    try {
      const plugins = store.list(pluginDefinition, resourceNamespace(identity.user.organizationId)).items;
      const items = await mapWithConcurrency(plugins, 10, async (plugin) => {
        let metadata: Record<string, unknown> = {};
        try {
          metadata = await provider.resolve(pluginMetaReference(plugin)) ?? {};
        } catch {
          metadata = {};
        }
        if (pluginMetadataIsHidden(metadata)) {
          return null;
        }
        const pluginJson = asRecord(metadata.pluginJson) ?? {};
        const item = legacyPluginListItem(plugin, metadata, config);
        const isEmbedded = Boolean(plugin.spec.parentId || pluginJson.includedInAppId);
        const isCore = metadata.class === "core" || pluginJson.core === true;
        if (
          (typeFilter !== "" && item.type !== typeFilter) ||
          (enabledFilter === "1" && item.enabled !== true) ||
          (embeddedFilter === "0" && isEmbedded) ||
          (embeddedFilter.startsWith("include-") && isEmbedded && item.type !== embeddedFilter.slice("include-".length)) ||
          (coreFilter === "0" && isCore) ||
          (coreFilter === "1" && !isCore)
        ) {
          return null;
        }
        return item;
      });
      return reply.send(items.filter((item): item is Record<string, unknown> => item !== null)
        .sort((left, right) => String(left.name).localeCompare(String(right.name))));
    } catch (error) {
      return toErrorResponse(reply, error);
    }
  });

  const path = `/apis/${pluginDefinition.group}/${pluginDefinition.version}/namespaces/:namespace/metas`;

  app.get<{ Params: ResourceParams }>(path, async (request, reply) => {
    const identity = await authorize(request, reply, authentication, users, config, "read");
    if (!identity) {
      return reply;
    }
    try {
      const plugins = store.list(pluginDefinition, request.params.namespace).items;
      const items = await mapWithConcurrency(plugins, 10, async (plugin) => {
        try {
          const spec = await provider.resolve(pluginMetaReference(plugin));
          if (spec && pluginMetadataIsHidden(spec)) {
            return null;
          }
          return spec
            ? pluginMetaRecord(plugin, spec)
            : pluginMetaRecord(plugin, {}, {
              reason: "NotFound",
              message: "plugin metadata was not found by any provider",
              retryable: false,
            });
        } catch {
          return pluginMetaRecord(plugin, {}, {
            reason: "Unavailable",
            message: "plugin metadata could not be retrieved from a provider",
            retryable: true,
          });
        }
      });
      return reply.send({
        apiVersion: `${pluginDefinition.group}/${pluginDefinition.version}`,
        kind: "MetaList",
        metadata: {},
        items: items.filter((item): item is Record<string, unknown> => item !== null),
      });
    } catch (error) {
      return toErrorResponse(reply, error);
    }
  });

  app.get<{ Params: ResourceParams }>(`${path}/:name`, async (request, reply) => {
    const identity = await authorize(request, reply, authentication, users, config, "read");
    if (!identity) {
      return reply;
    }
    const plugin = store.get(pluginDefinition, request.params.namespace, request.params.name ?? "");
    if (!plugin) {
      return toErrorResponse(reply, new ResourceStoreError(404, "NotFound", `Plugin ${request.params.name} was not found`, {
        name: request.params.name,
      }));
    }
    try {
      const spec = await provider.resolve(pluginMetaReference(plugin));
      if (!spec || pluginMetadataIsHidden(spec)) {
        return toErrorResponse(reply, new ResourceStoreError(404, "NotFound", `Plugin metadata for ${plugin.spec.id} was not found`, {
          name: request.params.name,
        }));
      }
      return reply.send(pluginMetaRecord(plugin, spec));
    } catch {
      return toErrorResponse(reply, pluginMetadataUnavailable());
    }
  });
}

function registerHistorianQueryRoutes(
  app: FastifyInstance,
  authentication: AuthenticationService,
  config: GrafanaConfig,
  provider: HistorianQueryProvider,
): void {
  const root = `/apis/${historianDummyDefinition.group}/${historianDummyDefinition.version}`;
  app.get(`${root}/alertstate/history`, async (request, reply) => {
    const identity = await authenticateIdentityOnly(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      const requestURL = new URL(request.raw.url ?? request.url, "http://grafana.local");
      return reply.send(await provider.queryAlertStateHistory({ identity }, requestURL.searchParams));
    } catch (error) {
      return toErrorResponse(reply, error);
    }
  });

  app.post<{ Body: unknown }>(`${root}/notification/query`, async (request, reply) => {
    const identity = await authenticateIdentityOnly(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      const query = validateNotificationQueryRequest(request.body);
      return reply.send(await provider.queryNotifications({ identity }, query));
    } catch (error) {
      return toErrorResponse(reply, error);
    }
  });

  app.post<{ Body: unknown }>(`${root}/notifications/queryalerts`, async (request, reply) => {
    const identity = await authenticateIdentityOnly(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      const query = validateNotificationAlertsRequest(request.body);
      return reply.send(await provider.queryNotificationAlerts({ identity }, query));
    } catch (error) {
      return toErrorResponse(reply, error);
    }
  });
}

export function registerProvisioningQueryRoutes(
  app: FastifyInstance,
  authentication: AuthenticationService,
  users: UserStore,
  config: GrafanaConfig,
  provider?: ProvisioningQueryProvider,
): void {
  for (const version of provisioningVersions) {
    const root = `/apis/${provisioningGroup}/${version}/namespaces/:namespace`;
    app.get<{ Params: ResourceParams }>(`${root}/settings`, async (request, reply) => {
      const identity = await authorize(request, reply, authentication, users, config, "read");
      if (!identity) {
        return reply;
      }
      try {
        if (!provider) {
          throw new ResourceStoreError(503, "ServiceUnavailable", "Provisioning settings are not configured");
        }
        const settings = await provider.getSettings({ identity, namespace: request.params.namespace, version });
        validateProvisioningSettingsResponse(settings);
        return reply.send(settings);
      } catch (error) {
        return toErrorResponse(reply, error);
      }
    });
    app.get<{ Params: ResourceParams }>(`${root}/stats`, async (request, reply) => {
      const identity = await authorize(request, reply, authentication, users, config, "read");
      if (!identity) {
        return reply;
      }
      try {
        if (!provider) {
          throw new ResourceStoreError(503, "ServiceUnavailable", "Provisioning statistics are not configured");
        }
        const stats = await provider.getStats({ identity, namespace: request.params.namespace, version });
        validateProvisioningStatsResponse(stats);
        return reply.send(stats);
      } catch (error) {
        return toErrorResponse(reply, error);
      }
    });
  }
}

function validateProvisioningFileBody(value: string): void {
  let parsed: unknown;
  try {
    parsed = parseYaml(value);
  } catch {
    throw new ResourceStoreError(422, "Invalid", "The repository file body must contain a resource document", { field: "body" });
  }
  const document = asRecord(parsed);
  const isClassicDashboard = Boolean(
    document &&
    !Object.hasOwn(document, "apiVersion") &&
    document.panels !== undefined && document.panels !== null &&
    document.schemaVersion !== undefined && document.schemaVersion !== null &&
    document.tags !== undefined && document.tags !== null,
  );
  const isResourceDocument = Boolean(
    document &&
    typeof document.apiVersion === "string" &&
    typeof document.kind === "string" &&
    asRecord(document.metadata) &&
    asRecord(document.spec),
  );
  if (
    !document ||
    (!isResourceDocument && !isClassicDashboard)
  ) {
    throw new ResourceStoreError(422, "Invalid", "The repository file body must contain a resource document", { field: "body" });
  }
}

export function registerProvisioningActionRoutes(
  app: FastifyInstance,
  authentication: AuthenticationService,
  users: UserStore,
  config: GrafanaConfig,
  provider?: ProvisioningActionProvider,
  store?: ResourceStore,
): void {
  for (const version of provisioningVersions) {
    for (const operation of provisioningActionRoutes) {
      const path = `/apis/${provisioningGroup}/${version}/namespaces/:namespace${operation.path}`;
      const isRepositoryFileWrite = operation.operation === "createRepositoryFilesWithPath" ||
        operation.operation === "replaceRepositoryFilesWithPath";
      const configuredFileSizeLimit = config.provisioning?.maxFileSizeBytes ?? DEFAULT_PROVISIONING_MAX_FILE_SIZE_BYTES;
      const fileWriteBodyLimit = Number.isSafeInteger(configuredFileSizeLimit)
        ? configuredFileSizeLimit > 0 ? configuredFileSizeLimit : Number.MAX_SAFE_INTEGER
        : DEFAULT_PROVISIONING_MAX_FILE_SIZE_BYTES;
      app.route({
        method: operation.method,
        url: path,
        ...(isRepositoryFileWrite ? { bodyLimit: fileWriteBodyLimit } : {}),
        handler: async (request, reply) => {
          const resourceRequest = request as FastifyRequest<{ Params: ResourceParams; Body: unknown }>;
          const identity = await authorize(
            resourceRequest,
            reply,
            authentication,
            users,
            config,
            operation.method === "GET" ? "read" : "write",
          );
          if (!identity) {
            return reply;
          }
          try {
            if (!provider) {
              throw new ResourceStoreError(503, "ServiceUnavailable", "Provisioning repository actions are not configured");
            }
            ensureNestingDepth(request.body);
            if (
              "bodySchema" in operation &&
              operation.bodySchema &&
              (request.body !== undefined || ("bodyRequired" in operation && operation.bodyRequired))
            ) {
              if (isRepositoryFileWrite && typeof request.body === "string") {
                validateProvisioningFileBody(request.body);
              } else {
                validateProvisioningActionBody(request.body, operation.bodySchema);
              }
            } else if (request.body !== undefined) {
              throw new ResourceStoreError(422, "Invalid", "This Provisioning action does not accept a request body", { field: "body" });
            }
            const rawParams = request.params as Record<string, unknown>;
            const params: Record<string, string> = {};
            for (const [key, value] of Object.entries(rawParams)) {
              if (key !== "namespace" && key !== "*") {
                params[key] = String(value);
              }
            }
            if ("wildcardParam" in operation && operation.wildcardParam && typeof rawParams["*"] === "string") {
              params[operation.wildcardParam] = wildcardPath(request);
            }
            const requestUrl = new URL(request.raw.url ?? request.url, "http://grafana.local");
            const result = await provider.execute({
              identity,
              namespace: resourceRequest.params.namespace,
              version,
              operation: operation.operation,
              method: operation.method,
              path: requestUrl.pathname,
              params,
              query: requestUrl.searchParams,
              ...(store ? {
                getSecureValues: (resource: "connections" | "repositories", name: string) => {
                  const definition = provisioningResourceDefinitions.find((candidate) =>
                    candidate.version === version && candidate.resource === resource,
                  );
                  if (!definition) {
                    throw new ResourceStoreError(500, "InternalError", "The Provisioning secure resource definition was not found");
                  }
                  return store.getSecureValueReferences(definition, resourceRequest.params.namespace, name);
                },
              } : {}),
              ...(request.body !== undefined ? { body: request.body } : {}),
            });
            if (!result || typeof result !== "object" || Array.isArray(result)) {
              throw new ResourceStoreError(500, "InternalError", "The provisioning action provider returned an invalid response");
            }
            if (
              result.statusCode !== undefined &&
              (!Number.isInteger(result.statusCode) || result.statusCode < 100 || result.statusCode > 599)
            ) {
              throw new ResourceStoreError(500, "InternalError", "The provisioning action provider returned an invalid status code");
            }
            for (const [name, value] of Object.entries(result.headers ?? {})) {
              if (typeof value !== "string") {
                throw new ResourceStoreError(500, "InternalError", "The provisioning action provider returned an invalid header");
              }
              reply.header(name, value);
            }
            return reply.code(result.statusCode ?? 200).send(result.body);
          } catch (error) {
            return toErrorResponse(reply, error);
          }
        },
      });
    }
  }
}

export async function registerResourceRoutes(
  app: FastifyInstance,
  store: ResourceStore,
  users: UserStore,
  config: GrafanaConfig,
  serviceAccounts?: ServiceAccountStore,
  receiverTestRegistry: ReceiverIntegrationTestRegistry = new ReceiverIntegrationTestRegistry(),
  dataSourceStore?: DataSourceStore,
  teamStore?: TeamStore,
  globalHybridSearchProvider?: GlobalHybridSearchProvider,
  pluginMetadataProvider: PluginMetadataProvider = new PluginMetaRegistry(),
  advisorCheckProvider?: AdvisorCheckProvider,
  alertingConfigSyncWorker?: AlertingConfigSyncWorker,
  historianQueryProvider?: HistorianQueryProvider,
  quotas?: LegacyQuotaService,
): Promise<void> {
  const authentication = new AuthenticationService(users, config.auth, serviceAccounts);
  const receiverDefinition = createReceiverResourceDefinition(config.security.encryptionKey);
  const receiverAlphaDefinition = createReceiverResourceDefinition(config.security.encryptionKey, "v0alpha1");
  const globalSearchDefinitions: readonly ResourceDefinition[] = [
    dashboardDefinition,
    folderDefinition,
    notebookDefinition,
    playlistDefinition,
    variableV2Definition,
  ];
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ResourceStoreError || error instanceof UserStoreError) {
      return toErrorResponse(reply, error);
    }
    const rawStatusCode = error && typeof error === "object" && "statusCode" in error && typeof error.statusCode === "number"
      ? error.statusCode
      : 500;
    const isClientError = rawStatusCode >= 400 && rawStatusCode < 500;
    if (!isClientError) {
      // The message can contain SQL or file paths, so it goes to the log and not to the client.
      request.log.error({ err: error }, "Resource request failed");
    }
    const statusCode = isClientError ? rawStatusCode : 500;
    return reply.code(statusCode).send({
      kind: "Status",
      apiVersion: "v1",
      metadata: {},
      status: "Failure",
      reason: isClientError ? "BadRequest" : "InternalError",
      code: statusCode,
      message: isClientError && error instanceof Error ? error.message : "The resource request could not be completed",
    });
  });
  app.addHook("preHandler", async (request) => ensureNestingDepth(request.body));
  registerCollectionRoutes(app, folderDefinition, store, authentication, users, config, teamStore);
  registerNamedRoutes(app, folderDefinition, store, authentication, users, config, teamStore);
  registerCollectionRoutes(app, advisorCheckDefinition, store, authentication, users, config, teamStore, advisorCheckProvider);
  registerNamedRoutes(app, advisorCheckDefinition, store, authentication, users, config, teamStore, undefined, advisorCheckProvider);
  registerCollectionRoutes(app, advisorCheckTypeDefinition, store, authentication, users, config, teamStore);
  registerNamedRoutes(app, advisorCheckTypeDefinition, store, authentication, users, config, teamStore);
  registerCollectionRoutes(app, dashboardDefinition, store, authentication, users, config, teamStore, undefined, undefined, quotas);
  registerNamedRoutes(app, dashboardDefinition, store, authentication, users, config, teamStore, undefined, undefined, undefined, quotas);
  registerCollectionRoutes(app, pluginDefinition, store, authentication, users, config, teamStore);
  registerNamedRoutes(app, pluginDefinition, store, authentication, users, config, teamStore);
  registerPluginMetaRoutes(app, store, authentication, users, config, pluginMetadataProvider);
  registerCollectionRoutes(app, notebookDefinition, store, authentication, users, config, teamStore);
  registerNamedRoutes(app, notebookDefinition, store, authentication, users, config, teamStore);
  for (const definition of variableDefinitions) {
    registerCollectionRoutes(app, definition, store, authentication, users, config, teamStore);
    registerNamedRoutes(app, definition, store, authentication, users, config, teamStore);
  }
  registerCollectionRoutes(app, libraryPanelAlphaDefinition, store, authentication, users, config, teamStore);
  registerNamedRoutes(app, libraryPanelAlphaDefinition, store, authentication, users, config, teamStore);
  registerCollectionRoutes(app, libraryPanelDefinition, store, authentication, users, config, teamStore);
  registerNamedRoutes(app, libraryPanelDefinition, store, authentication, users, config, teamStore);
  registerLegacyLibraryPanelRoutes(
    app,
    store,
    authentication,
    users,
    config,
    teamStore,
  );
  const listLegacyFolders = async (
    request: FastifyRequest<{ Querystring: LegacyFolderQuery }>,
    reply: FastifyReply,
  ) => {
    const identity = await authorizeLegacyDashboard(request, reply, authentication, users, config, "read");
    if (!identity) {
      return reply;
    }
    const namespace = resourceNamespace(identity.user.organizationId);
    const query = request.query;
    const parentUid = query.parentUid && query.parentUid !== "general" ? query.parentUid : "";
    const permission = query.permission?.toLowerCase() === "edit" ? "write" : "read";
    if (query.parentUid && query.parentUid !== "general") {
      const parent = store.get(folderDefinition, namespace, query.parentUid);
      if (!parent) {
        return toErrorResponse(reply, new ResourceStoreError(404, "NotFound", `Folder ${query.parentUid} was not found`, {
          uid: query.parentUid,
        }));
      }
      if (!ensureResourcePermission(reply, store, teamStore, identity, folderDefinition, namespace, parentUid, permission)) {
        return reply;
      }
    }
    try {
      const parsedLimit = parseLimit(query.limit);
      const parsedPage = parseLimit(query.page);
      const limit = parsedLimit && parsedLimit > 0 ? parsedLimit : 1_000;
      const page = parsedPage && parsedPage > 0 ? parsedPage : 1;
      const offset = limit * (page - 1);
      if (!Number.isSafeInteger(offset)) {
        throw new ResourceStoreError(400, "BadRequest", "page and limit exceed the supported range");
      }
      const permissionFor = createResourcePermissionResolver(store, teamStore, identity, folderDefinition, namespace);
      const items = store.list(folderDefinition, namespace).items
        .filter((folder) => (folder.metadata.annotations["grafana.app/folder"] || "") === parentUid)
        .filter((folder) => permissionAllows(permissionFor(folderDefinition, folder), permission))
        .sort((left, right) => {
          const leftTitle = typeof left.spec.title === "string" ? left.spec.title : left.metadata.name;
          const rightTitle = typeof right.spec.title === "string" ? right.spec.title : right.metadata.name;
          return leftTitle.localeCompare(rightTitle) || left.metadata.name.localeCompare(right.metadata.name);
        })
        .slice(offset, offset + limit);
      const legacyIds = store.listLegacyFolderIds(namespace);
      return reply.send(items.map((folder) => ({
        id: legacyIds.get(folder.metadata.name) ?? store.getLegacyFolderId(namespace, folder.metadata.name),
        uid: folder.metadata.name,
        title: typeof folder.spec.title === "string" ? folder.spec.title : folder.metadata.name,
        ...(folder.metadata.annotations["grafana.app/folder"]
          ? { parentUid: folder.metadata.annotations["grafana.app/folder"] }
          : {}),
      })));
    } catch (error) {
      return toErrorResponse(reply, error);
    }
  };
  app.get<{ Querystring: LegacyFolderQuery }>("/api/folders", listLegacyFolders);
  app.get<{ Params: LegacyFolderParams }>("/api/folders/:uid", async (request, reply) => {
    const identity = await authorizeLegacyDashboard(request, reply, authentication, users, config, "read");
    if (!identity) {
      return reply;
    }
    const namespace = resourceNamespace(identity.user.organizationId);
    const folder = folderResourceOrGeneral(store, namespace, request.params.uid);
    if (!folder) {
      return toErrorResponse(reply, new ResourceStoreError(404, "NotFound", "Folder not found", { uid: request.params.uid }));
    }
    if (!ensureResourcePermission(reply, store, teamStore, identity, folderDefinition, namespace, folder.metadata.name, "read")) {
      return reply;
    }
    return reply.send(legacyFolderResponse(store, teamStore, identity, namespace, folder, true));
  });
  app.get<{ Params: { id: string } }>("/api/folders/id/:id", async (request, reply) => {
    const identity = await authorizeLegacyDashboard(request, reply, authentication, users, config, "read");
    if (!identity) {
      return reply;
    }
    if (!/^-?[0-9]+$/.test(request.params.id) || !Number.isSafeInteger(Number(request.params.id))) {
      return toErrorResponse(reply, new ResourceStoreError(400, "BadRequest", "id is invalid"));
    }
    const namespace = resourceNamespace(identity.user.organizationId);
    const id = Number(request.params.id);
    const uid = id === 0 ? "general" : store.findLegacyFolderUidById(namespace, id);
    const folder = uid ? folderResourceOrGeneral(store, namespace, uid) : null;
    if (!folder) {
      return toErrorResponse(reply, new ResourceStoreError(404, "NotFound", "Folder not found", { id }));
    }
    if (!ensureResourcePermission(reply, store, teamStore, identity, folderDefinition, namespace, folder.metadata.name, "read")) {
      return reply;
    }
    return reply.send(legacyFolderResponse(store, teamStore, identity, namespace, folder, true));
  });
  app.post<{ Body: unknown }>("/api/folders", async (request, reply) => {
    const identity = await authorizeLegacyDashboard(request, reply, authentication, users, config, "write");
    if (!identity) {
      return reply;
    }
    const namespace = resourceNamespace(identity.user.organizationId);
    try {
      const body = withoutNullFields(request.body);
      if (!body || typeof body.title !== "string" || !body.title.trim()) {
        throw new ResourceStoreError(400, "Invalid", "title is required", { field: "title" });
      }
      if (body.uid !== undefined && typeof body.uid !== "string") {
        throw new ResourceStoreError(400, "Invalid", "uid must be a string", { field: "uid" });
      }
      if (body.parentUid !== undefined && typeof body.parentUid !== "string") {
        throw new ResourceStoreError(400, "Invalid", "parentUid must be a string", { field: "parentUid" });
      }
      if (body.description !== undefined && typeof body.description !== "string") {
        throw new ResourceStoreError(400, "Invalid", "description must be a string", { field: "description" });
      }
      const requestedParent = typeof body.parentUid === "string" ? body.parentUid : "";
      const parentUid = requestedParent === "general" ? "" : requestedParent;
      const permissionTarget = parentUid || "general";
      if (!ensureResourcePermission(reply, store, teamStore, identity, folderDefinition, namespace, permissionTarget, "write")) {
        return reply;
      }
      const metadata: Record<string, unknown> = body.uid
        ? { name: body.uid }
        : { generateName: "folder-" };
      if (parentUid) {
        metadata.annotations = { "grafana.app/folder": parentUid };
      }
      stampFolderActor(metadata, identity);
      const resourceBody: Record<string, unknown> = {
        apiVersion: `${folderDefinition.group}/${folderDefinition.version}`,
        kind: folderDefinition.kind,
        metadata,
        spec: {
          title: body.title,
          ...(typeof body.description === "string" ? { description: body.description } : {}),
        },
      };
      validateResourceBody(store, namespace, resourceBody, folderDefinition);
      const folder = store.create(folderDefinition, namespace, resourceBody);
      store.getLegacyFolderId(namespace, folder.metadata.name);
      return reply.send(legacyFolderResponse(store, teamStore, identity, namespace, folder));
    } catch (error) {
      return toErrorResponse(reply, error);
    }
  });
  app.put<{ Params: LegacyFolderParams; Body: unknown }>("/api/folders/:uid", async (request, reply) => {
    const identity = await authorizeLegacyDashboard(request, reply, authentication, users, config, "write");
    if (!identity) {
      return reply;
    }
    const namespace = resourceNamespace(identity.user.organizationId);
    const folder = store.get(folderDefinition, namespace, request.params.uid);
    if (!folder) {
      return toErrorResponse(reply, new ResourceStoreError(404, "NotFound", "Folder not found", { uid: request.params.uid }));
    }
    if (!ensureResourcePermission(reply, store, teamStore, identity, folderDefinition, namespace, folder.metadata.name, "write")) {
      return reply;
    }
    try {
      const body = withoutNullFields(request.body);
      if (!body) {
        throw new ResourceStoreError(400, "Invalid", "The folder update body must be an object");
      }
      if (body.version !== undefined && !Number.isSafeInteger(body.version)) {
        throw new ResourceStoreError(400, "Invalid", "version must be an integer", { field: "version" });
      }
      if (body.overwrite !== undefined && typeof body.overwrite !== "boolean") {
        throw new ResourceStoreError(400, "Invalid", "overwrite must be a boolean", { field: "overwrite" });
      }
      if (body.overwrite !== true && body.version !== folder.metadata.generation) {
        throw new ResourceStoreError(412, "Conflict", "Folder version does not match", {
          version: folder.metadata.generation,
        });
      }
      if (body.title !== undefined && (typeof body.title !== "string" || !body.title.trim())) {
        throw new ResourceStoreError(400, "Invalid", "title must be a non-empty string", { field: "title" });
      }
      if (body.description !== undefined && typeof body.description !== "string") {
        throw new ResourceStoreError(400, "Invalid", "description must be a string", { field: "description" });
      }
      const metadata: Record<string, unknown> = {
        name: folder.metadata.name,
        labels: folder.metadata.labels,
        annotations: folder.metadata.annotations,
        resourceVersion: folder.metadata.resourceVersion,
      };
      stampFolderActor(metadata, identity, folder);
      const resourceBody: Record<string, unknown> = {
        apiVersion: folder.apiVersion,
        kind: folder.kind,
        metadata,
        spec: {
          ...folder.spec,
          ...(typeof body.title === "string" ? { title: body.title } : {}),
          ...(typeof body.description === "string" ? { description: body.description } : {}),
        },
      };
      validateResourceBody(store, namespace, resourceBody, folderDefinition, folder.metadata.name);
      const updated = store.replace(folderDefinition, namespace, folder.metadata.name, resourceBody).resource;
      return reply.send(legacyFolderResponse(store, teamStore, identity, namespace, updated));
    } catch (error) {
      return toErrorResponse(reply, error);
    }
  });
  const deleteLegacyFolder = async (
    request: FastifyRequest<{ Params: LegacyFolderParams; Querystring: LegacyFolderDeleteQuery }>,
    reply: FastifyReply,
  ) => {
    const identity = await authorizeLegacyDashboard(request, reply, authentication, users, config, "write");
    if (!identity) {
      return reply;
    }
    const namespace = resourceNamespace(identity.user.organizationId);
    try {
      const uid = request.params.uid;
      if (uid === "general") {
        throw new ResourceStoreError(400, "BadRequest", "The General folder cannot be deleted", { uid });
      }
      const folder = store.get(folderDefinition, namespace, uid);
      if (!folder) {
        throw new ResourceStoreError(404, "NotFound", "Folder not found", { uid });
      }
      if (!ensureResourcePermission(reply, store, teamStore, identity, folderDefinition, namespace, uid, "write")) {
        return reply;
      }
      const forceDeleteRules = parseLegacyBoolean(request.query.forceDeleteRules);
      deleteLegacyFolderTree(store, namespace, uid, forceDeleteRules);
      return reply.send({ message: "Folder deleted" });
    } catch (error) {
      return toErrorResponse(reply, error);
    }
  };
  app.delete<{ Params: LegacyFolderParams; Querystring: LegacyFolderDeleteQuery }>("/api/folders/:uid", deleteLegacyFolder);
  app.post<{ Params: LegacyFolderParams; Body: unknown }>("/api/folders/:uid/move", async (request, reply) => {
    const identity = await authorizeLegacyDashboard(request, reply, authentication, users, config, "write");
    if (!identity) {
      return reply;
    }
    const namespace = resourceNamespace(identity.user.organizationId);
    const folder = store.get(folderDefinition, namespace, request.params.uid);
    if (!folder) {
      return toErrorResponse(reply, new ResourceStoreError(404, "NotFound", "Folder not found", { uid: request.params.uid }));
    }
    if (!ensureResourcePermission(reply, store, teamStore, identity, folderDefinition, namespace, folder.metadata.name, "write")) {
      return reply;
    }
    try {
      const body = asRecord(request.body);
      // Grafana reads JSON keys without regard to case, and its own frontend sends `parentUID`.
      const requestedParent = body?.parentUid === undefined ? body?.parentUID : body.parentUid;
      if (requestedParent !== null && typeof requestedParent !== "string") {
        throw new ResourceStoreError(400, "Invalid", "parentUid is required", { field: "parentUid" });
      }
      const parentUid = !requestedParent || requestedParent === "general" ? "" : requestedParent;
      const permissionTarget = parentUid || "general";
      if (!ensureResourcePermission(reply, store, teamStore, identity, folderDefinition, namespace, permissionTarget, "write")) {
        return reply;
      }
      const metadata: Record<string, unknown> = {
        name: folder.metadata.name,
        labels: folder.metadata.labels,
        annotations: { ...folder.metadata.annotations },
        resourceVersion: folder.metadata.resourceVersion,
      };
      const annotations = metadata.annotations as Record<string, string>;
      if (parentUid) {
        annotations["grafana.app/folder"] = parentUid;
      } else {
        delete annotations["grafana.app/folder"];
      }
      stampFolderActor(metadata, identity, folder);
      const resourceBody: Record<string, unknown> = {
        apiVersion: folder.apiVersion,
        kind: folder.kind,
        metadata,
        spec: folder.spec,
      };
      validateResourceBody(store, namespace, resourceBody, folderDefinition, folder.metadata.name);
      const moved = store.replace(folderDefinition, namespace, folder.metadata.name, resourceBody).resource;
      return reply.send(legacyFolderResponse(store, teamStore, identity, namespace, moved));
    } catch (error) {
      return toErrorResponse(reply, error);
    }
  });
  app.get("/api/dashboards/tags", async (request, reply) => {
    const identity = await authorizeLegacyDashboard(request, reply, authentication, users, config, "read");
    if (!identity) {
      return reply;
    }
    const namespace = resourceNamespace(identity.user.organizationId);
    const tagCounts = new Map<string, number>();
    const permissionFor = createResourcePermissionResolver(store, teamStore, identity, folderDefinition, namespace);
    for (const dashboard of store.list(dashboardDefinition, namespace).items) {
      if (!permissionAllows(permissionFor(dashboardDefinition, dashboard), "read")) {
        continue;
      }
      const tags = Array.isArray(dashboard.spec.tags)
        ? new Set(dashboard.spec.tags.filter((tag): tag is string => typeof tag === "string"))
        : new Set<string>();
      for (const tag of tags) {
        tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
      }
    }
    return reply.send([...tagCounts.entries()]
      .map(([term, count]) => ({ term, count }))
      .sort((left, right) => right.count - left.count || left.term.localeCompare(right.term)));
  });
  app.get("/api/dashboards/home", async (request, reply) => {
    const identity = await authorizeLegacyDashboard(request, reply, authentication, users, config, "read");
    if (!identity) {
      return reply;
    }
    const organizationId = identity.user.organizationId;
    const namespace = resourceNamespace(organizationId);
    const preferences = getMergedPreferences(
      store,
      namespace,
      identity,
      organizationId,
      config,
      teamStore,
    );
    const dashboardUID = preferences.homeDashboardUID;
    if (typeof dashboardUID === "string" && dashboardUID !== "") {
      const dashboard = store.get(dashboardDefinition, namespace, dashboardUID);
      if (dashboard) {
        const title = typeof dashboard.spec.title === "string" ? dashboard.spec.title : dashboard.metadata.name;
        return reply.send({ redirectUri: `/d/${dashboard.metadata.name}/${dashboardSlug(title)}` });
      }
    } else if (typeof preferences.homeURL === "string" && preferences.homeURL !== "") {
      return reply.send({ redirectUri: preferences.homeURL });
    }

    const defaultHomeDashboardPath = config.dashboards?.defaultHomeDashboardPath;
    if (defaultHomeDashboardPath) {
      let dashboard: unknown;
      try {
        dashboard = JSON.parse(await readFile(defaultHomeDashboardPath, "utf8"));
      } catch {
        return toErrorResponse(reply, new ResourceStoreError(500, "InternalError", "Failed to load home dashboard"));
      }
      const dashboardRecord = asRecord(dashboard);
      const apiVersion = typeof dashboardRecord?.apiVersion === "string" ? dashboardRecord.apiVersion : "";
      const apiVersionSeparator = apiVersion.indexOf("/");
      if (
        apiVersionSeparator > 0 &&
        apiVersion.slice(0, apiVersionSeparator) === dashboardDefinition.group &&
        apiVersion.slice(apiVersionSeparator + 1) !== "" &&
        dashboardRecord?.kind === dashboardDefinition.kind &&
        asRecord(dashboardRecord.spec)
      ) {
        return reply.send({
          ...dashboardRecord,
          access: {
            canSave: false,
            canShare: false,
            canStar: false,
            canEdit: false,
            canDelete: false,
            canAdmin: false,
          },
        });
      }
      return reply.send({
        meta: {
          canEdit: identity.user.serverAdmin ||
            identity.user.organizationRole === "Admin" ||
            identity.user.organizationRole === "Editor",
          folderTitle: "General",
        },
        dashboard,
      });
    }
    return toErrorResponse(reply, new ResourceStoreError(404, "NotFound", "No custom home dashboard configured"));
  });
  app.get<{ Params: { ids: string } }>("/api/dashboards/ids/:ids", async (request, reply) => {
    const identity = await authorizeLegacyDashboard(request, reply, authentication, users, config, "read");
    if (!identity) {
      return reply;
    }
    const namespace = resourceNamespace(identity.user.organizationId);
    const uids: string[] = [];
    for (const value of request.params.ids.split(",")) {
      if (!/^-?[0-9]+$/.test(value)) {
        continue;
      }
      const id = Number(value);
      if (!Number.isSafeInteger(id)) {
        continue;
      }
      const snapshot = store.findClassicDashboardById(namespace, id);
      if (!snapshot) {
        continue;
      }
      const dashboard = store.get(dashboardDefinition, namespace, snapshot.uid);
      if (dashboard && permissionAllows(
        resourcePermissionLevel(store, teamStore, identity, dashboardDefinition, namespace, dashboard.metadata.name),
        "read",
      )) {
        uids.push(snapshot.uid);
      }
    }
    return reply.send(uids);
  });
  app.get("/api/search/sorting", async (request, reply) => {
    if (!await authenticateIdentityOnly(request, reply, authentication, config)) {
      return reply;
    }
    return reply.send({
      sortOptions: [
        {
          name: "alpha-asc",
          displayName: "Alphabetically (A–Z)",
          description: "Sort results in an alphabetically ascending order",
          meta: "",
        },
        {
          name: "alpha-desc",
          displayName: "Alphabetically (Z–A)",
          description: "Sort results in an alphabetically descending order",
          meta: "",
        },
      ],
    });
  });
  const searchLegacyDashboards = async (request: FastifyRequest, reply: FastifyReply) => {
    const identity = await authorizeLegacyDashboard(request, reply, authentication, users, config, "read");
    if (!identity) {
      return reply;
    }
    const query = request.query;
    const namespace = resourceNamespace(identity.user.organizationId);
    const requestedLimit = legacySearchInteger(legacySearchValue(query, "limit"), 1_000);
    if (requestedLimit > 5_000) {
      return reply.code(422).send({
        message: "Limit is above maximum allowed (5000), use page parameter to access hits beyond limit",
      });
    }
    const limit = requestedLimit > 0 ? requestedLimit : 1_000;
    const requestedPage = legacySearchInteger(legacySearchValue(query, "page"), 1);
    const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
    const dashboardIds = legacySearchValues(query, "dashboardIds").flatMap((value) => {
      if (!/^-?\d+$/.test(value)) {
        return [];
      }
      const id = Number(value);
      return Number.isSafeInteger(id) ? [id] : [];
    });
    let dashboardUIDs = legacySearchValues(query, "dashboardUIDs");
    if (dashboardUIDs.length === 0) {
      dashboardUIDs = legacySearchValues(query, "dashboardUID");
    }
    const folderIds = legacySearchValues(query, "folderIds").flatMap((value) => {
      if (!/^-?\d+$/.test(value)) {
        return [];
      }
      const id = Number(value);
      return Number.isSafeInteger(id) ? [id] : [];
    });
    const folderUIDs = legacySearchValues(query, "folderUIDs");
    if ((dashboardIds.length > 0 && dashboardUIDs.length > 0) || (folderIds.length > 0 && folderUIDs.length > 0)) {
      return reply.code(400).send({ message: "search supports UIDs or IDs, not both" });
    }
    const deleted = legacySearchValue(query, "deleted") === "true";
    if (deleted && identity.user.organizationRole !== "Admin") {
      return reply.code(401).send({ message: "Unauthorized" });
    }

    const titleQuery = legacySearchValue(query, "query").toLocaleLowerCase();
    const tags = legacySearchValues(query, "tag");
    const type = legacySearchValue(query, "type");
    const isFolderType = type === "dash-folder" || type === "dash-folder-alerting";
    const isDashboardType = type === "dash-db" || type === "dash-annotation";
    if (type && !isFolderType && !isDashboardType) {
      return reply.code(500).send({ message: "Search failed" });
    }
    const starredOnly = legacySearchValue(query, "starred") === "true";
    const permission = legacySearchValue(query, "permission") === "Edit" ? "write" : "read";
    const sort = legacySearchValue(query, "sort");
    const descending = sort === "alpha-desc";
    const userStars = store.get(starsDefinition, namespace, userStarsName(identity.user.uid));
    const dashboardStars = Array.isArray(userStars?.spec.resource)
      ? userStars.spec.resource.find((value) => {
        const item = asRecord(value);
        return item?.group === "dashboard.grafana.app" && item.kind === "Dashboard";
      })
      : undefined;
    const starredUIDs = new Set(
      Array.isArray(asRecord(dashboardStars)?.names)
        ? (asRecord(dashboardStars)?.names as unknown[]).filter((name): name is string => typeof name === "string")
        : [],
    );
    const requestedFolderUIDs = new Set([
      ...folderUIDs.map((uid) => uid === "general" ? "" : uid),
      ...folderIds.flatMap((id) => {
        if (id === 0) {
          return [""];
        }
        const uid = store.findLegacyFolderUidById(namespace, id);
        return uid ? [uid] : [];
      }),
    ]);
    const hasFolderFilter = folderUIDs.length > 0 || folderIds.length > 0;
    const dashboardUIDFilter = new Set(dashboardUIDs.length > 0
      ? dashboardUIDs
      : dashboardIds.map((id) => store.findClassicDashboardById(namespace, id)?.uid));
    const permissionFor = createResourcePermissionResolver(store, teamStore, identity, folderDefinition, namespace);
    const hasDashboardOnlyFilters = starredOnly || tags.length > 0 || dashboardIds.length > 0 || dashboardUIDs.length > 0 || hasFolderFilter;
    const folders = isDashboardType || hasDashboardOnlyFilters
      ? []
      : store.list(folderDefinition, namespace).items
      .filter((folder) => permissionAllows(permissionFor(folderDefinition, folder), permission))
      .filter((folder) => !titleQuery || String(folder.spec.title ?? folder.metadata.name).toLocaleLowerCase().includes(titleQuery));
    const dashboards = isFolderType
      ? []
      : store.list(dashboardDefinition, namespace, { includeDeleted: deleted }).items
      .filter((dashboard) => Boolean(dashboard.metadata.deletionTimestamp) === deleted)
      .filter((dashboard) => permissionAllows(permissionFor(dashboardDefinition, dashboard), permission))
      .filter((dashboard) => !titleQuery || String(dashboard.spec.title ?? dashboard.metadata.name).toLocaleLowerCase().includes(titleQuery))
      .filter((dashboard) => tags.every((tag) => Array.isArray(dashboard.spec.tags) && dashboard.spec.tags.includes(tag)))
      .filter((dashboard) => dashboardUIDFilter.size === 0 || dashboardUIDFilter.has(dashboard.metadata.name))
      .filter((dashboard) => {
        if (!hasFolderFilter) {
          return true;
        }
        const folderUID = dashboard.metadata.annotations["grafana.app/folder"] ?? "";
        return requestedFolderUIDs.has(folderUID);
      })
      .filter((dashboard) => !starredOnly || starredUIDs.has(dashboard.metadata.name));

    const matches = [
      ...folders.map((resource) => ({ type: "dash-folder", resource })),
      ...dashboards.map((resource) => ({ type: "dash-db", resource })),
    ].map(({ type: hitType, resource }) => ({
      type: hitType,
      resource,
      uid: resource.metadata.name,
      title: typeof resource.spec.title === "string" ? resource.spec.title : resource.metadata.name,
    }));
    matches.sort((left, right) => {
      if (!sort && left.type !== right.type) {
        return left.type === "dash-folder" ? -1 : 1;
      }
      const leftTitle = left.title.toLocaleLowerCase();
      const rightTitle = right.title.toLocaleLowerCase();
      const titleOrder = leftTitle < rightTitle ? -1 : leftTitle > rightTitle ? 1 : 0;
      if (titleOrder !== 0) {
        return descending ? -titleOrder : titleOrder;
      }
      if (left.type !== right.type) {
        return left.type === "dash-folder" ? -1 : 1;
      }
      return left.uid.localeCompare(right.uid);
    });
    const offset = (page - 1) * limit;
    const folderIDs = store.listLegacyFolderIds(namespace);
    const legacyFolderId = (uid: string) => {
      const id = folderIDs.get(uid) ?? store.getLegacyFolderId(namespace, uid);
      folderIDs.set(uid, id);
      return id;
    };
    const dashboardIDs = store.listClassicDashboardIds(namespace);
    const folderTitles = new Map(store.list(folderDefinition, namespace).items.map((folder) => [folder.metadata.name, folder.spec.title]));
    return reply.send(matches.slice(offset, offset + limit).map(({ type: hitType, resource, uid, title }) => {
      const slug = dashboardSlug(title);
      const common = { uid, orgId: identity.user.organizationId, title, uri: `db/${slug}`, slug, type: hitType, sortMeta: 0 };
      if (hitType === "dash-folder") {
        return {
          ...common,
          id: legacyFolderId(uid),
          url: `/dashboards/f/${uid}/${slug}`,
          tags: [],
          isStarred: false,
          isDeleted: false,
        };
      }
      const folderUID = resource.metadata.annotations["grafana.app/folder"] ?? "";
      const storedFolderTitle = folderTitles.get(folderUID);
      const folderTitle = typeof storedFolderTitle === "string" ? storedFolderTitle : "General";
      return {
        ...common,
        id: dashboardIDs.get(uid) ?? 0,
        url: `/d/${uid}/${slug}`,
        tags: Array.isArray(resource.spec.tags)
          ? [...new Set(resource.spec.tags.filter((tag): tag is string => typeof tag === "string"))].sort()
          : [],
        isStarred: starredUIDs.has(uid),
        isDeleted: Boolean(resource.metadata.deletionTimestamp),
        ...(typeof resource.spec.description === "string" && resource.spec.description
          ? { description: resource.spec.description }
          : {}),
        ...(folderUID ? {
          folderId: legacyFolderId(folderUID),
          folderUid: folderUID,
          folderTitle,
          folderUrl: `/dashboards/f/${folderUID}/${dashboardSlug(folderTitle)}`,
        } : {}),
      };
    }));
  };
  app.get("/api/search", searchLegacyDashboards);
  app.get<{ Params: LegacyDashboardParams }>("/api/dashboards/uid/:uid", async (request, reply) => {
    const identity = await authorizeLegacyDashboard(request, reply, authentication, users, config, "read");
    if (!identity) {
      return reply;
    }
    const namespace = resourceNamespace(identity.user.organizationId);
    const dashboard = store.get(dashboardDefinition, namespace, request.params.uid);
    if (!dashboard) {
      return toErrorResponse(reply, new ResourceStoreError(404, "NotFound", "Dashboard not found", { uid: request.params.uid }));
    }
    if (!ensureResourcePermission(
      reply,
      store,
      teamStore,
      identity,
      dashboardDefinition,
      namespace,
      dashboard.metadata.name,
      "read",
    )) {
      return reply;
    }
    const folderUid = dashboard.metadata.annotations["grafana.app/folder"];
    const folder = folderUid ? store.get(folderDefinition, namespace, folderUid) : null;
    const permissionLevel = resourcePermissionLevel(store, teamStore, identity, dashboardDefinition, namespace, dashboard.metadata.name);
    return reply.send(legacyDashboardResponse(
      store,
      namespace,
      dashboard,
      folder,
      permissionLevel,
      dashboardHasAccessControl(store, namespace, dashboard, identity.user.organizationId),
      asRecord(request.query)?.apiVersion,
    ));
  });
  app.delete<{ Params: LegacyDashboardParams }>("/api/dashboards/uid/:uid", async (request, reply) => {
    const identity = await authorizeLegacyDashboard(request, reply, authentication, users, config, "write");
    if (!identity) {
      return reply;
    }
    const namespace = resourceNamespace(identity.user.organizationId);
    const dashboard = store.get(dashboardDefinition, namespace, request.params.uid);
    if (!dashboard) {
      return toErrorResponse(reply, new ResourceStoreError(404, "NotFound", "Dashboard not found", { uid: request.params.uid }));
    }
    if (!ensureResourcePermission(
      reply,
      store,
      teamStore,
      identity,
      dashboardDefinition,
      namespace,
      dashboard.metadata.name,
      "write",
    )) {
      return reply;
    }
    try {
      store.delete(dashboardDefinition, namespace, request.params.uid);
      return reply.send({
        title: typeof dashboard.spec.title === "string" ? dashboard.spec.title : dashboard.metadata.name,
        message: `Dashboard ${typeof dashboard.spec.title === "string" ? dashboard.spec.title : dashboard.metadata.name} deleted`,
        uid: dashboard.metadata.name,
      });
    } catch (error) {
      return toErrorResponse(reply, error);
    }
  });

  app.get<{
    Params: LegacyDashboardParams;
    Querystring: { limit?: string; start?: string; continueToken?: string };
  }>("/api/dashboards/uid/:uid/versions", async (request, reply) => {
    const identity = await authorizeLegacyDashboard(request, reply, authentication, users, config, "write");
    if (!identity) {
      return reply;
    }
    const namespace = resourceNamespace(identity.user.organizationId);
    const dashboard = store.get(dashboardDefinition, namespace, request.params.uid);
    if (!dashboard) {
      return toErrorResponse(reply, new ResourceStoreError(404, "NotFound", "Dashboard not found", { uid: request.params.uid }));
    }
    if (!ensureResourcePermission(
      reply, store, teamStore, identity, dashboardDefinition, namespace, dashboard.metadata.name, "write",
    )) {
      return reply;
    }
    try {
      const limit = request.query.limit === undefined ? undefined : parseLimit(request.query.limit);
      const start = request.query.start === undefined ? 0 : parseLimit(request.query.start);
      if (start === undefined) {
        throw new ResourceStoreError(400, "BadRequest", "start must be a non-negative integer");
      }
      const result = store.listDashboardVersions(namespace, dashboard.metadata.name, {
        ...(limit !== undefined ? { limit } : {}),
        start,
        ...(request.query.continueToken ? { continueToken: request.query.continueToken } : {}),
      });
      return reply.send({
        versions: result.versions.map((version) => dashboardVersionMeta(version, true)),
        continueToken: result.continueToken,
      });
    } catch (error) {
      return toErrorResponse(reply, error);
    }
  });

  app.get<{ Params: { uid: string; id: string } }>("/api/dashboards/uid/:uid/versions/:id", async (request, reply) => {
    const identity = await authorizeLegacyDashboard(request, reply, authentication, users, config, "write");
    if (!identity) {
      return reply;
    }
    const namespace = resourceNamespace(identity.user.organizationId);
    const dashboard = store.get(dashboardDefinition, namespace, request.params.uid);
    if (!dashboard) {
      return toErrorResponse(reply, new ResourceStoreError(404, "NotFound", "Dashboard not found", { uid: request.params.uid }));
    }
    if (!ensureResourcePermission(
      reply, store, teamStore, identity, dashboardDefinition, namespace, dashboard.metadata.name, "write",
    )) {
      return reply;
    }
    if (!/^[1-9][0-9]*$/.test(request.params.id) || !Number.isSafeInteger(Number(request.params.id))) {
      return toErrorResponse(reply, new ResourceStoreError(400, "BadRequest", "Dashboard version id is invalid"));
    }
    const version = store.getDashboardVersion(namespace, dashboard.metadata.name, Number(request.params.id));
    if (!version) {
      return toErrorResponse(reply, new ResourceStoreError(404, "NotFound", `Dashboard version ${request.params.id} was not found`, {
        version: Number(request.params.id),
      }));
    }
    return reply.send(dashboardVersionMeta(version, false));
  });

  app.post<{ Params: LegacyDashboardParams; Body: unknown }>("/api/dashboards/uid/:uid/restore", async (request, reply) => {
    const identity = await authorizeLegacyDashboard(request, reply, authentication, users, config, "write");
    if (!identity) {
      return reply;
    }
    const namespace = resourceNamespace(identity.user.organizationId);
    const dashboard = store.get(dashboardDefinition, namespace, request.params.uid);
    if (!dashboard) {
      return toErrorResponse(reply, new ResourceStoreError(404, "NotFound", "Dashboard not found", { uid: request.params.uid }));
    }
    if (!ensureResourcePermission(
      reply, store, teamStore, identity, dashboardDefinition, namespace, dashboard.metadata.name, "write",
    )) {
      return reply;
    }
    try {
      const body = asRecord(request.body);
      if (!body || !Number.isSafeInteger(body.version) || (body.version as number) < 1) {
        throw new ResourceStoreError(400, "Invalid", "version must be a positive integer", { field: "version" });
      }
      const targetVersion = body.version as number;
      const version = store.getDashboardVersion(namespace, dashboard.metadata.name, targetVersion);
      if (!version) {
        throw new ResourceStoreError(404, "NotFound", `Dashboard version ${targetVersion} was not found`, {
          version: targetVersion,
        });
      }
      if (stableDashboardJson(version.data) === stableDashboardJson(dashboard.spec)) {
        throw new ResourceStoreError(400, "Invalid", "The requested dashboard version is already current", {
          version: targetVersion,
        });
      }
      const folderUid = dashboard.metadata.annotations["grafana.app/folder"] ?? "";
      const annotations = {
        ...dashboard.metadata.annotations,
        "grafana.app/message": `Restored from version ${targetVersion}`,
      };
      const resourceBody: Record<string, unknown> = {
        apiVersion: dashboardDefinition.group + "/" + dashboardDefinition.version,
        kind: dashboardDefinition.kind,
        metadata: {
          name: dashboard.metadata.name,
          labels: dashboard.metadata.labels,
          annotations,
          resourceVersion: dashboard.metadata.resourceVersion,
        },
        spec: version.data,
      };
      validateResourceBody(store, namespace, resourceBody, dashboardDefinition, dashboard.metadata.name);
      const saved = store.replace(dashboardDefinition, namespace, dashboard.metadata.name, resourceBody).resource;
      const classicSnapshot = store.getClassicDashboardSnapshot(namespace, saved.metadata.name);
      const legacyId = store.saveClassicDashboardSnapshot(
        namespace,
        saved.metadata.name,
        saved.metadata.generation,
        {
          ...v2DashboardToClassicSpec(saved.spec),
          uid: saved.metadata.name,
          version: saved.metadata.generation,
        },
        classicSnapshot?.id,
      );
      recordDashboardVersion(store, saved, identity, legacyId);
      return reply.send(legacyDashboardSaveResponse(saved, folderUid, legacyId));
    } catch (error) {
      return toErrorResponse(reply, error);
    }
  });

  for (const { definition, path } of [
    { definition: dashboardDefinition, path: "/api/dashboards/uid/:uid/permissions" },
    { definition: folderDefinition, path: "/api/folders/:uid/permissions" },
  ]) {
    const getPermissions = async (request: FastifyRequest<{ Params: { uid: string } }>, reply: FastifyReply) => {
      const identity = await authorizeLegacyDashboard(request, reply, authentication, users, config, "read");
      if (!identity) {
        return reply;
      }
      const namespace = resourceNamespace(identity.user.organizationId);
      const resource = definition === folderDefinition
        ? folderResourceOrGeneral(store, namespace, request.params.uid)
        : store.get(definition, namespace, request.params.uid);
      if (!resource) {
        return toErrorResponse(reply, new ResourceStoreError(404, "NotFound", `${definition.kind} not found`, {
          uid: request.params.uid,
        }));
      }
      if (!ensureResourcePermission(
        reply,
        store,
        teamStore,
        identity,
        definition,
        namespace,
        resource.metadata.name,
        "admin",
      )) {
        return reply;
      }
      return reply.send(legacyPermissionRows(
        store,
        users,
        teamStore,
        definition,
        resource,
        namespace,
        identity.user.organizationId,
      ));
    };
    const updatePermissions = async (
      request: FastifyRequest<{ Params: { uid: string }; Body: unknown }>,
      reply: FastifyReply,
    ) => {
      const identity = await authorizeLegacyDashboard(request, reply, authentication, users, config, "write");
      if (!identity) {
        return reply;
      }
      const namespace = resourceNamespace(identity.user.organizationId);
      const resource = definition === folderDefinition
        ? folderResourceOrGeneral(store, namespace, request.params.uid)
        : store.get(definition, namespace, request.params.uid);
      if (!resource) {
        return toErrorResponse(reply, new ResourceStoreError(404, "NotFound", `${definition.kind} not found`, {
          uid: request.params.uid,
        }));
      }
      if (!ensureResourcePermission(
        reply,
        store,
        teamStore,
        identity,
        definition,
        namespace,
        resource.metadata.name,
        "admin",
      )) {
        return reply;
      }
      try {
        const grants = parseResourceAccessGrants(request.body, users, teamStore, identity.user.organizationId);
        store.replaceAccessGrants(definition, namespace, resource.metadata.name, identity.user.organizationId, grants);
        return reply.send({ message: `${definition.kind} permissions updated` });
      } catch (error) {
        return toErrorResponse(reply, error);
      }
    };
    app.get(path, getPermissions);
    app.post(path, updatePermissions);
  }

  app.post<{ Body: LegacyDashboardSaveBody }>("/api/dashboards/db", async (request, reply) => {
    const identity = await authorizeLegacyDashboard(request, reply, authentication, users, config, "write");
    if (!identity) {
      return reply;
    }
    try {
      const body = withoutNullFields(request.body);
      const dashboard = asRecord(body?.dashboard);
      if (!body || !dashboard) {
        throw new ResourceStoreError(400, "Invalid", "dashboard must be an object");
      }
      if ((dashboard.kind ?? undefined) !== undefined && dashboard.kind !== "Dashboard") {
        throw new ResourceStoreError(400, "Invalid", "dashboard kind must be Dashboard", { field: "dashboard.kind" });
      }
      if (body.overwrite !== undefined && typeof body.overwrite !== "boolean") {
        throw new ResourceStoreError(400, "Invalid", "overwrite must be a boolean", { field: "overwrite" });
      }
      if (body.folderUid !== undefined && typeof body.folderUid !== "string") {
        throw new ResourceStoreError(400, "Invalid", "folderUid must be a string", { field: "folderUid" });
      }
      if (body.message !== undefined && typeof body.message !== "string") {
        throw new ResourceStoreError(400, "Invalid", "message must be a string", { field: "message" });
      }

      if ((dashboard.apiVersion ?? undefined) === undefined) {
        const uidValue = dashboard.uid ?? undefined;
        const idValue = dashboard.id ?? undefined;
        const versionValue = dashboard.version ?? undefined;
        if (uidValue !== undefined && typeof uidValue !== "string") {
          throw new ResourceStoreError(400, "Invalid", "dashboard.uid must be a string", { field: "dashboard.uid" });
        }
        if (idValue !== undefined && (typeof idValue !== "number" || !Number.isSafeInteger(idValue))) {
          throw new ResourceStoreError(400, "Invalid", "dashboard.id must be an integer", { field: "dashboard.id" });
        }
        if (versionValue !== undefined && (typeof versionValue !== "number" || !Number.isSafeInteger(versionValue))) {
          throw new ResourceStoreError(400, "Invalid", "dashboard.version must be an integer", {
            field: "dashboard.version",
          });
        }

        const namespace = resourceNamespace(identity.user.organizationId);
        const requestedId = typeof idValue === "number" && idValue > 0 ? idValue : undefined;
        const mappedId = requestedId === undefined ? null : store.findClassicDashboardById(namespace, requestedId);
        const suppliedUid = typeof uidValue === "string" ? uidValue : "";
        if (mappedId && suppliedUid && mappedId.uid !== suppliedUid) {
          throw new ResourceStoreError(409, "Conflict", "Dashboard uid and id refer to different dashboards", {
            id: requestedId,
            uid: suppliedUid,
          });
        }
        if (requestedId !== undefined && !mappedId && !suppliedUid) {
          throw new ResourceStoreError(404, "NotFound", "Dashboard not found", { id: requestedId });
        }
        const name = suppliedUid || mappedId?.uid || randomUUID().replaceAll("-", "").slice(0, 12);
        const existing = store.get(dashboardDefinition, namespace, name);
        const existingSnapshot = store.getClassicDashboardSnapshot(namespace, name);
        if (requestedId !== undefined && existingSnapshot && existingSnapshot.id !== requestedId) {
          throw new ResourceStoreError(409, "Conflict", "Dashboard id does not match the stored dashboard id", {
            id: requestedId,
            uid: name,
          });
        }
        if (existing && !body.overwrite && versionValue !== existing.metadata.generation) {
          throw new ResourceStoreError(409, "Conflict", "Dashboard already exists. Use overwrite flag to update.", {
            uid: name,
            version: existing.metadata.generation,
          });
        }

        let folderUid = typeof body.folderUid === "string" ? body.folderUid : existing?.metadata.annotations["grafana.app/folder"] ?? "";
        if (folderUid === "general") folderUid = "";
        if (existing && !ensureResourcePermission(
          reply,
          store,
          teamStore,
          identity,
          dashboardDefinition,
          namespace,
          existing.metadata.name,
          "write",
        )) {
          return reply;
        }
        if (folderUid) {
          if (!ensureResourcePermission(
            reply,
            store,
            teamStore,
            identity,
            folderDefinition,
            namespace,
            folderUid,
            "write",
          )) {
            return reply;
          }
        } else if ((!existing || existing.metadata.annotations["grafana.app/folder"]) && !ensureResourcePermission(
          reply,
          store,
          teamStore,
          identity,
          folderDefinition,
          namespace,
          "general",
          "write",
        )) {
          return reply;
        }
        const resourceBody: Record<string, unknown> = {
          apiVersion: "dashboard.grafana.app/v2",
          kind: "Dashboard",
          metadata: legacyDashboardMetadata(existing, { name }, folderUid, body.message),
          spec: classicDashboardToV2Spec(
            dashboard,
            dataSourceStore?.list(identity.user.organizationId),
            store.list(libraryPanelDefinition, namespace).items.flatMap((resource): ClassicDashboardLibraryPanel[] => {
              const panel = asRecord(resource.spec.panel);
              return panel ? [{ uid: resource.metadata.name, panel }] : [];
            }),
          ),
        };
        const legacyId = existingSnapshot?.id ?? requestedId;
        if (legacyId !== undefined) {
          const idOwner = store.findClassicDashboardById(namespace, legacyId);
          if (idOwner && idOwner.uid !== name) {
            throw new ResourceStoreError(409, "AlreadyExists", `Legacy dashboard id ${legacyId} already exists`, {
              id: legacyId,
            });
          }
        }
        validateResourceBody(store, namespace, resourceBody, dashboardDefinition, existing?.metadata.name);
        if (!existing) {
          quotas?.assertOrganizationQuotaAvailable(identity.user.organizationId, "dashboard");
        }
        const saved = existing
          ? store.replace(dashboardDefinition, namespace, existing.metadata.name, resourceBody).resource
          : store.create(dashboardDefinition, namespace, resourceBody);
        const snapshotData = {
          ...structuredClone(dashboard),
          uid: saved.metadata.name,
          version: saved.metadata.generation,
        };
        const savedLegacyId = store.saveClassicDashboardSnapshot(
          namespace,
          saved.metadata.name,
          saved.metadata.generation,
          snapshotData,
          legacyId,
        );
        recordDashboardVersion(store, saved, identity, savedLegacyId);
        return reply.send(legacyDashboardSaveResponse(saved, folderUid, savedLegacyId));
      }

      if (dashboard.apiVersion !== "dashboard.grafana.app/v2") {
        throw new ResourceStoreError(400, "Invalid", "dashboard apiVersion must be dashboard.grafana.app/v2", {
          field: "dashboard.apiVersion",
        });
      }
      const metadata = asRecord(dashboard.metadata);
      const incomingSpec = asRecord(dashboard.spec);
      if (!metadata || !incomingSpec) {
        throw new ResourceStoreError(400, "Invalid", "dashboard must be a resource with metadata and spec");
      }

      const spec = { ...incomingSpec };
      spec.version ??= undefined;
      spec.id ??= undefined;
      const specUid = typeof spec.uid === "string" ? spec.uid : "";
      const specVersion = spec.version;
      const internalId = spec.id;
      if (specVersion !== undefined && (typeof specVersion !== "number" || !Number.isSafeInteger(specVersion))) {
        throw new ResourceStoreError(400, "Invalid", "dashboard.spec.version must be an integer", {
          field: "dashboard.spec.version",
        });
      }
      if (spec.id !== undefined && (typeof spec.id !== "number" || !Number.isSafeInteger(spec.id))) {
        throw new ResourceStoreError(400, "Invalid", "dashboard.spec.id must be an integer", {
          field: "dashboard.spec.id",
        });
      }
      delete spec.uid;
      delete spec.version;
      delete spec.id;

      const metadataName = metadata.name ?? undefined;
      if (metadataName !== undefined && typeof metadataName !== "string") {
        throw new ResourceStoreError(400, "Invalid", "dashboard.metadata.name must be a string", {
          field: "dashboard.metadata.name",
        });
      }
      const namespace = resourceNamespace(identity.user.organizationId);
      const mappedId = typeof internalId === "number" && internalId > 0
        ? store.findClassicDashboardById(namespace, internalId)
        : null;
      const suppliedName = typeof metadataName === "string" && metadataName ? metadataName : specUid;
      if (mappedId && suppliedName && mappedId.uid !== suppliedName) {
        throw new ResourceStoreError(409, "Conflict", "Dashboard uid and id refer to different dashboards", {
          id: internalId,
          uid: suppliedName,
        });
      }
      const name = suppliedName || mappedId?.uid || "";
      const existing = name ? store.get(dashboardDefinition, namespace, name) : null;
      if (typeof internalId === "number" && internalId > 0 && !name) {
        throw new ResourceStoreError(404, "NotFound", "Dashboard not found", { id: internalId });
      }
      if (existing && !body.overwrite && specVersion !== existing.metadata.generation) {
        throw new ResourceStoreError(409, "Conflict", "Dashboard already exists. Use overwrite flag to update.", {
          uid: existing.metadata.name,
          version: existing.metadata.generation,
        });
      }

      let folderUid = typeof body.folderUid === "string"
        ? body.folderUid
        : existing?.metadata.annotations["grafana.app/folder"] ?? "";
      if (folderUid === "general") {
        folderUid = "";
      }
      if (existing && !ensureResourcePermission(
        reply,
        store,
        teamStore,
        identity,
        dashboardDefinition,
        namespace,
        existing.metadata.name,
        "write",
      )) {
        return reply;
      }
      if (folderUid) {
        if (!ensureResourcePermission(
          reply,
          store,
          teamStore,
          identity,
          folderDefinition,
          namespace,
          folderUid,
          "write",
        )) {
          return reply;
        }
      } else if ((!existing || existing.metadata.annotations["grafana.app/folder"]) && !ensureResourcePermission(
        reply,
        store,
        teamStore,
        identity,
        folderDefinition,
        namespace,
        "general",
        "write",
      )) {
        return reply;
      }
      const resourceBody: Record<string, unknown> = {
        apiVersion: "dashboard.grafana.app/v2",
        kind: "Dashboard",
        metadata: legacyDashboardMetadata(existing, name ? { name } : { generateName: "a" }, folderUid, body.message),
        spec,
      };
      const existingLegacySnapshot = name ? store.getClassicDashboardSnapshot(namespace, name) : null;
      const requestedLegacyId = typeof internalId === "number" && internalId > 0 ? internalId : undefined;
      if (requestedLegacyId !== undefined && existingLegacySnapshot && existingLegacySnapshot.id !== requestedLegacyId) {
        throw new ResourceStoreError(409, "Conflict", "Dashboard id does not match the stored dashboard id", {
          id: requestedLegacyId,
          uid: name,
        });
      }
      if (requestedLegacyId !== undefined && !existingLegacySnapshot) {
        const idOwner = store.findClassicDashboardById(namespace, requestedLegacyId);
        if (idOwner && idOwner.uid !== name) {
          throw new ResourceStoreError(409, "AlreadyExists", `Legacy dashboard id ${requestedLegacyId} already exists`, {
            id: requestedLegacyId,
          });
        }
      }
      validateResourceBody(store, namespace, resourceBody, dashboardDefinition, existing?.metadata.name);
      if (!existing) {
        quotas?.assertOrganizationQuotaAvailable(identity.user.organizationId, "dashboard");
      }
      const saved = existing
        ? store.replace(dashboardDefinition, namespace, existing.metadata.name, resourceBody).resource
        : store.create(dashboardDefinition, namespace, resourceBody);
      if (requestedLegacyId !== undefined && !existingLegacySnapshot) {
        store.saveClassicDashboardSnapshot(
          namespace,
          saved.metadata.name,
          saved.metadata.generation,
          { __dashboardFormat: "dashboard.grafana.app/v2" },
          requestedLegacyId,
        );
      }
      recordDashboardVersion(store, saved, identity, store.getClassicDashboardSnapshot(namespace, saved.metadata.name)?.id);
      const legacyId = store.getClassicDashboardSnapshot(namespace, saved.metadata.name)?.id ?? 0;
      return reply.send(legacyDashboardSaveResponse(saved, folderUid, legacyId));
    } catch (error) {
      return toErrorResponse(reply, error);
    }
  });
  registerCollectionRoutes(app, alertRuleDefinition, store, authentication, users, config, teamStore, undefined, undefined, quotas);
  registerNamedRoutes(app, alertRuleDefinition, store, authentication, users, config, teamStore, undefined, undefined, undefined, quotas);
  registerCollectionRoutes(app, recordingRuleDefinition, store, authentication, users, config, teamStore);
  registerNamedRoutes(app, recordingRuleDefinition, store, authentication, users, config, teamStore);
  registerCollectionRoutes(app, ruleSequenceDefinition, store, authentication, users, config, teamStore);
  registerNamedRoutes(app, ruleSequenceDefinition, store, authentication, users, config, teamStore);
  registerCollectionRoutes(app, configDefinition, store, authentication, users, config, teamStore, undefined, alertingConfigSyncWorker);
  registerNamedRoutes(app, configDefinition, store, authentication, users, config, teamStore, undefined, undefined, alertingConfigSyncWorker);
  registerLegacyAlertingSearchRoutes(app, store, authentication, users, config, teamStore);
  for (const definition of [...notificationResourceDefinitions, ...notificationAlphaResourceDefinitions]) {
    registerCollectionRoutes(app, definition, store, authentication, users, config, teamStore);
    registerNamedRoutes(app, definition, store, authentication, users, config, teamStore);
  }
  registerCollectionRoutes(app, receiverAlphaDefinition, store, authentication, users, config, teamStore);
  registerNamedRoutes(app, receiverAlphaDefinition, store, authentication, users, config, teamStore, receiverTestRegistry);
  for (const definition of annotationResourceDefinitions) {
    registerCollectionRoutes(app, definition, store, authentication, users, config, teamStore);
    registerNamedRoutes(app, definition, store, authentication, users, config, teamStore);
  }
  for (const definition of playlistResourceDefinitions) {
    registerCollectionRoutes(app, definition, store, authentication, users, config, teamStore);
    registerNamedRoutes(app, definition, store, authentication, users, config, teamStore);
  }
  registerCollectionRoutes(app, shortURLDefinition, store, authentication, users, config, teamStore);
  registerNamedRoutes(app, shortURLDefinition, store, authentication, users, config, teamStore);
  registerShortURLRoutes(app, store, authentication, users, config);
  registerCollectionRoutes(app, userStorageDefinition, store, authentication, users, config, teamStore);
  registerNamedRoutes(app, userStorageDefinition, store, authentication, users, config, teamStore);
  registerUserStorageDiscovery(app);
  registerCollectionRoutes(app, correlationDefinition, store, authentication, users, config, teamStore);
  registerNamedRoutes(app, correlationDefinition, store, authentication, users, config, teamStore);
  registerCorrelationDiscovery(app);
  for (const definition of logsDrilldownResourceDefinitions) {
    registerCollectionRoutes(app, definition, store, authentication, users, config, teamStore);
    registerNamedRoutes(app, definition, store, authentication, users, config, teamStore);
  }
  registerLogsDrilldownDiscovery(app);
  for (const definition of [investigationDefinition, investigationIndexDefinition]) {
    registerCollectionRoutes(app, definition, store, authentication, users, config, teamStore);
    registerNamedRoutes(app, definition, store, authentication, users, config, teamStore);
  }
  registerInvestigationsDiscovery(app);
  for (const definition of provisioningResourceDefinitions) {
    registerCollectionRoutes(app, definition, store, authentication, users, config, teamStore);
    registerNamedRoutes(app, definition, store, authentication, users, config, teamStore);
  }
  if (historianQueryProvider) {
    registerCollectionRoutes(app, historianDummyDefinition, store, authentication, users, config, teamStore);
    registerNamedRoutes(app, historianDummyDefinition, store, authentication, users, config, teamStore);
    registerHistorianDiscovery(app);
    registerHistorianQueryRoutes(app, authentication, config, historianQueryProvider);
  }
  const advisorGroupPath = `/apis/${advisorCheckDefinition.group}/${advisorCheckDefinition.version}`;
  const advisorGroupDocument = async (_request: FastifyRequest, reply: FastifyReply) => reply.send({
    apiVersion: "v1",
    kind: "APIResourceList",
    groupVersion: `${advisorCheckDefinition.group}/${advisorCheckDefinition.version}`,
    resources: [advisorCheckDefinition, advisorCheckTypeDefinition].flatMap((definition) => [
      {
        name: definition.resource,
        singularName: definition.resource === "checks" ? "check" : "checktype",
        namespaced: true,
        kind: definition.kind,
        verbs: ["create", "delete", "deletecollection", "get", "list", "patch", "update"],
        shortNames: [],
      },
      {
        name: `${definition.resource}/status`,
        singularName: "",
        namespaced: true,
        kind: definition.kind,
        verbs: ["get", "patch", "update"],
        shortNames: [],
      },
    ]),
  });
  app.get(advisorGroupPath, advisorGroupDocument);
  app.post<{ Params: ResourceParams }>(
    `${advisorGroupPath}/namespaces/:namespace/register`,
    async (request, reply) => {
      const identity = await authorize(request, reply, authentication, users, config, "write");
      if (!identity) {
        return reply;
      }
      if (!advisorCheckProvider) {
        return toErrorResponse(reply, new ResourceStoreError(503, "ServiceUnavailable", "Advisor check execution is not configured"));
      }
      try {
        const definitions = await advisorCheckProvider.getCheckTypes({ namespace: request.params.namespace, identity });
        const registered = new Set<string>();
        for (const type of definitions) {
          if (registered.has(type.id)) {
            throw new ResourceStoreError(422, "Invalid", `check type ${type.id} is registered more than once`, { checkType: type.id });
          }
          registered.add(type.id);
          const body = advisorCheckTypeBody(request.params.namespace, type);
          validateAdvisorResourceBody(store, request.params.namespace, body, advisorCheckTypeDefinition);
          const existing = store.get(advisorCheckTypeDefinition, request.params.namespace, type.id);
          const metadata = asRecord(body.metadata)!;
          if (existing) {
            body.metadata = {
              ...metadata,
              resourceVersion: existing.metadata.resourceVersion,
              labels: existing.metadata.labels,
              annotations: { ...existing.metadata.annotations, ...(asRecord(metadata.annotations) ?? {}) },
            };
          }
          store.replace(advisorCheckTypeDefinition, request.params.namespace, type.id, body);
        }
        for (const existing of store.list(advisorCheckTypeDefinition, request.params.namespace).items) {
          if (!registered.has(existing.metadata.name)) {
            store.delete(advisorCheckTypeDefinition, request.params.namespace, existing.metadata.name);
          }
        }
        return reply.send({
          apiVersion: `${advisorCheckDefinition.group}/${advisorCheckDefinition.version}`,
          message: "Check types registered successfully",
        });
      } catch (error) {
        return toErrorResponse(reply, error);
      }
    },
  );
  app.get<{ Params: ResourceParams; Querystring: { lang?: string } }>(
    `${advisorGroupPath}/namespaces/:namespace/translations`,
    async (request, reply) => {
      if (!await authorize(request, reply, authentication, users, config, "read")) {
        return reply;
      }
      try {
        return reply.send({
          apiVersion: `${advisorCheckDefinition.group}/${advisorCheckDefinition.version}`,
          translations: getAdvisorTranslations(request.query.lang || "en-US"),
        });
      } catch (error) {
        return toErrorResponse(reply, error);
      }
    },
  );
  const quotasGroup = "quotas.grafana.app";
  const quotasVersion = "v0alpha1";
  const quotasGroupDocument = async (_request: FastifyRequest, reply: FastifyReply) => reply.send({
    apiVersion: "v1",
    kind: "APIResourceList",
    groupVersion: `${quotasGroup}/${quotasVersion}`,
    resources: [],
  });
  app.get(`/apis/${quotasGroup}/${quotasVersion}`, quotasGroupDocument);
  app.get<{ Params: ResourceParams; Querystring: QuotaUsageQuery }>(
    `/apis/${quotasGroup}/${quotasVersion}/namespaces/:namespace/usage`,
    async (request, reply) => {
      const identity = await authorize(request, reply, authentication, users, config, "read");
      if (!identity) {
        return reply;
      }
      if (!request.query.group) {
        return toErrorResponse(reply, new ResourceStoreError(400, "BadRequest", "query parameter group is required", {
          parameter: "group",
        }));
      }
      if (!request.query.resource) {
        return toErrorResponse(reply, new ResourceStoreError(400, "BadRequest", "query parameter resource is required", {
          parameter: "resource",
        }));
      }

      const group = request.query.group;
      const resource = request.query.resource;
      const limit = config.quotas?.overrides[request.params.namespace]?.quotas[group + "/" + resource]?.limit ?? 1_000;
      return reply.send({
        apiVersion: "quotas.grafana.com/v0alpha1",
        kind: "Quotas",
        namespace: request.params.namespace,
        group,
        resource,
        usage: store.count(group, resource, request.params.namespace),
        limit,
      });
    },
  );
  registerCollectionRoutes(app, starsDefinition, store, authentication, users, config, teamStore);
  registerNamedRoutes(app, starsDefinition, store, authentication, users, config, teamStore);
  registerStarsCustomRoutes(app, store, authentication, users, config);
  registerAnnotationCustomRoutes(app, store, authentication, users, config, teamStore);
  registerLegacyAnnotationRoutes(app, store, authentication, users, config, teamStore);
  registerLegacyPlaylistRoutes(app, store, authentication, users, config);
  registerCollectionRoutes(app, receiverDefinition, store, authentication, users, config, teamStore);
  registerNamedRoutes(app, receiverDefinition, store, authentication, users, config, teamStore, receiverTestRegistry);

  const globalHybridSearchEnabled = Boolean(config.search?.globalHybridSearchEnabled && globalHybridSearchProvider);
  app.get<{ Params: ResourceParams; Querystring: Record<string, unknown> }>(
    `/apis/${alertRuleDefinition.group}/v0alpha1/namespaces/:namespace/search/hybrid`,
    async (request, reply) => {
      if (!config.search?.alertingHybridSearchEnabled) {
        return toErrorResponse(reply, new ResourceStoreError(404, "NotFound", "Alert-rule hybrid search was not found"));
      }
      const identity = await authorize(request, reply, authentication, users, config, "read");
      if (!identity) {
        return reply;
      }
      if (!globalHybridSearchProvider) {
        return toErrorResponse(reply, new ResourceStoreError(503, "ServiceUnavailable", "Alert-rule hybrid search is not configured"));
      }
      try {
        const parameter = (name: string): string | undefined => {
          const value = request.query[name];
          return typeof value === "string" ? value : Array.isArray(value) && typeof value[0] === "string" ? value[0] : undefined;
        };
        const rawLimit = parameter("limit");
        const parsedLimit = rawLimit === undefined ? Number.NaN : Number.parseInt(rawLimit, 10);
        const limit = Number.isSafeInteger(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 200) : 50;
        const folder = parameter("folder");
        const query = parseGlobalHybridSearchQuery({
          apiVersion: "search.grafana.app/v0alpha1",
          kind: "HybridSearchQuery",
          query: parameter("query"),
          limit,
          resources: [{ group: "assistant.alertrules.ext.grafana.app", resource: "alertrules" }],
          ...(parameter("semanticQuery") !== undefined ? { semanticQuery: parameter("semanticQuery") } : {}),
          ...(folder ? { filters: [{ field: "folder", values: [folder] }] } : {}),
          ...(parameter("minRelevance") !== undefined ? { minRelevance: parameter("minRelevance") } : {}),
          skipRerank: parameter("skipRerank") === "true",
        });
        const items = await globalHybridSearchProvider.search({ namespace: request.params.namespace, identity }, query);
        const resourceKey = "assistant.alertrules.ext.grafana.app/alertrules";
        return reply.send({
          results: items.slice(0, query.limit).map((item) => ({
            key: {
              namespace: request.params.namespace,
              group: item.resource.group,
              resource: item.resource.resource,
              name: item.resource.name,
            },
            title: item.title,
            folder: item.folder,
            score: item.score,
            chunks: item.chunks,
            ...(item.folderTitle ? { folderTitle: item.folderTitle } : {}),
            ...(item.managedBy ? { managedByKind: item.managedBy.kind, managedById: item.managedBy.id } : {}),
            ...(item.tags ? { tags: item.tags } : {}),
          })),
          kinds: { [resourceKey]: "AlertRule" },
        });
      } catch (error) {
        return toErrorResponse(reply, error);
      }
    },
  );
  if (config.search?.globalSearchEnabled || globalHybridSearchEnabled) {
    const globalSearchGroup = "search.grafana.app";
    const globalSearchVersion = "v0alpha1";
    const groupDocument = async (_request: FastifyRequest, reply: FastifyReply) => reply.send({
      apiVersion: "v1",
      kind: "APIResourceList",
      groupVersion: `${globalSearchGroup}/${globalSearchVersion}`,
      resources: [],
    });
    app.get(`/apis/${globalSearchGroup}/${globalSearchVersion}`, groupDocument);
    if (config.search?.globalSearchEnabled) {
      app.post<{ Params: ResourceParams; Body: unknown }>(
        `/apis/${globalSearchGroup}/${globalSearchVersion}/namespaces/:namespace/global/search`,
        async (request, reply) => {
          const identity = await authorize(request, reply, authentication, users, config, "read");
          if (!identity) {
            return reply;
          }
          try {
            const resourcePermission = createResourcePermissionResolver(
              store, teamStore, identity, folderDefinition, request.params.namespace,
            );
            const canRead = (definition: ResourceDefinition, resource: ApiResource) =>
              !isFolderPermissionScoped(definition) || permissionAllows(resourcePermission(definition, resource), "read");
            const accessFor = (
              definition: ResourceDefinition,
              resource: ApiResource,
              verbs: readonly string[],
            ): Record<string, boolean> => {
              const access: Record<string, boolean> = {};
              if (isFolderPermissionScoped(definition)) {
                const level = resourcePermission(definition, resource);
                for (const verb of verbs) {
                  if (verb === "update" || verb === "delete") access[verb] = permissionAllows(level, "write");
                  if (verb === "set_permissions") access[verb] = permissionAllows(level, "admin");
                }
              } else {
                const canWrite = identity.user.serverAdmin || identity.user.organizationRole === "Admin" ||
                  identity.user.organizationRole === "Editor";
                for (const verb of verbs) {
                  if (verb === "update" || verb === "delete") access[verb] = canWrite;
                }
              }
              return access;
            };
            const result = globalSearchResources(store, globalSearchDefinitions, request.params.namespace, request.body, {
              canRead,
              accessFor,
            });
            const resultItems = Array.isArray(result.items) ? result.items : [];
            const folderPaths: Record<string, Array<{ name: string; title?: string; detached?: boolean }>> = {};
            for (const itemValue of resultItems) {
              const item = asRecord(itemValue);
              const fields = asRecord(item?.fields);
              const folderName = fields?.folder;
              if (typeof folderName !== "string" || !folderName || folderName === "general" || folderPaths[folderName]) {
                continue;
              }
              const path: Array<{ name: string; title?: string; detached?: boolean }> = [];
              const visited = new Set<string>();
              let currentName = folderName;
              while (currentName && currentName !== "general" && !visited.has(currentName)) {
                visited.add(currentName);
                const folder = store.get(folderDefinition, request.params.namespace, currentName);
                if (!folder || !permissionAllows(resourcePermission(folderDefinition, folder), "read")) {
                  path.unshift({ name: currentName, detached: true });
                  break;
                }
                path.unshift({
                  name: currentName,
                  ...(typeof folder.spec.title === "string" ? { title: folder.spec.title } : {}),
                });
                currentName = folder.metadata.annotations["grafana.app/folder"] ?? "general";
              }
              if (path.length > 0) {
                folderPaths[folderName] = path;
              }
            }
            return reply.send({ ...result, ...(Object.keys(folderPaths).length > 0 ? { folderPaths } : {}) });
          } catch (error) {
            return toErrorResponse(reply, error);
          }
        },
      );
    }
    if (globalHybridSearchEnabled && globalHybridSearchProvider) {
      app.post<{ Params: ResourceParams; Body: unknown }>(
        `/apis/${globalSearchGroup}/${globalSearchVersion}/namespaces/:namespace/global/search/hybrid`,
        async (request, reply) => {
          const identity = await authorize(request, reply, authentication, users, config, "read");
          if (!identity) {
            return reply;
          }
          try {
            let query = parseGlobalHybridSearchQuery(request.body);
            if (!query.resources?.length) {
              const defaultResources = globalHybridSearchProvider.defaultResources ?? [];
              if (defaultResources.length === 0) {
                throw new ResourceStoreError(422, "Invalid", "resources must contain at least one resource type", { field: "resources" });
              }
              query = parseGlobalHybridSearchQuery({ ...query, resources: defaultResources });
            }
            const items = await globalHybridSearchProvider.search({ namespace: request.params.namespace, identity }, query);
            return reply.send({
              apiVersion: "search.grafana.app/v0alpha1",
              kind: "HybridSearchResults",
              items: items.slice(0, query.limit),
            });
          } catch (error) {
            return toErrorResponse(reply, error);
          }
        },
      );
    }
  }

  for (const version of ["v0alpha1", receiverDefinition.version]) {
    app.get<{ Params: ResourceParams }>(
      `/apis/${receiverDefinition.group}/${version}/namespaces/:namespace/integrationtypeschemas`,
      async (request, reply) => {
        if (!await authorize(request, reply, authentication, users, config, "read")) {
          return reply;
        }
        return reply.send(integrationTypeSchemaList(request.params.namespace, version));
      },
    );
  }

  app.get(`/apis/${alertRuleDefinition.group}/${alertRuleDefinition.version}/`, async (_request, reply) => reply.send({
    apiVersion: "v1",
    kind: "APIResourceList",
    groupVersion: `${alertRuleDefinition.group}/${alertRuleDefinition.version}`,
    resources: [alertRuleDefinition, recordingRuleDefinition, ruleSequenceDefinition].flatMap((definition) => [
      {
        name: definition.resource,
        singularName: definition.resource.replace(/s$/, ""),
        namespaced: true,
        kind: definition.kind,
        verbs: ["create", "delete", "deletecollection", "get", "list", "patch", "update"],
        shortNames: [],
      },
      ...(definition.statusSubresource ? [{
        name: `${definition.resource}/status`,
        singularName: "",
        namespaced: true,
        kind: definition.kind,
        verbs: ["get", "patch", "update"],
        shortNames: [],
      }] : []),
    ]),
  }));
  for (const [version, receiver] of [["v0alpha1", receiverAlphaDefinition], [receiverDefinition.version, receiverDefinition]] as const) {
    const definitions = version === "v0alpha1"
      ? [...notificationAlphaResourceDefinitions, receiver]
      : [...notificationResourceDefinitions, receiver];
    const groupPath = `/apis/${notificationConfigDefinition.group}/${version}`;
    const groupDocument = async (_request: FastifyRequest, reply: FastifyReply) => reply.send({
        apiVersion: "v1",
        kind: "APIResourceList",
        groupVersion: `${notificationConfigDefinition.group}/${version}`,
        resources: definitions.flatMap((definition) => [
        {
          name: definition.resource,
          singularName: definition.resource.replace(/s$/, ""),
          namespaced: true,
          kind: definition.kind,
          verbs: [
            "create", "delete", "get", "list", "patch", "update",
            ...(definition.collectionDelete === false ? [] : ["deletecollection"]),
            ...(definition.resource === "receivers" ? ["connect"] : []),
          ],
          shortNames: [],
        },
        ...(definition.statusSubresource ? [{
          name: `${definition.resource}/status`,
          singularName: "",
          namespaced: true,
          kind: definition.kind,
          verbs: ["get", "patch", "update"],
          shortNames: [],
        }] : []),
        ]).concat([{
          name: "integrationtypeschemas",
          singularName: "integrationtypeschema",
          namespaced: true,
          kind: "IntegrationTypeSchema",
          verbs: ["get", "list"],
          shortNames: [],
        }]),
      });
    app.get(groupPath, groupDocument);
  }

  for (const definition of annotationResourceDefinitions) {
    const path = `/apis/${definition.group}/${definition.version}`;
    const listResources = async (_request: FastifyRequest, reply: FastifyReply) => reply.send({
      apiVersion: "v1",
      kind: "APIResourceList",
      groupVersion: `${definition.group}/${definition.version}`,
      resources: [
        {
          name: definition.resource,
          singularName: "annotation",
          namespaced: true,
          kind: definition.kind,
          verbs: ["create", "delete", "deletecollection", "get", "list", "patch", "update"],
          shortNames: [],
        },
        {
          name: `${definition.resource}/status`,
          singularName: "",
          namespaced: true,
          kind: definition.kind,
          verbs: ["get", "patch", "update"],
          shortNames: [],
        },
      ],
    });
    app.get(path, listResources);
  }

  for (const definition of playlistResourceDefinitions) {
    const path = `/apis/${definition.group}/${definition.version}`;
    const listResources = async (_request: FastifyRequest, reply: FastifyReply) => reply.send({
      apiVersion: "v1",
      kind: "APIResourceList",
      groupVersion: `${definition.group}/${definition.version}`,
      resources: [
        {
          name: definition.resource,
          singularName: "playlist",
          namespaced: true,
          kind: definition.kind,
          verbs: ["create", "delete", "deletecollection", "get", "list", "patch", "update"],
          shortNames: [],
        },
        {
          name: `${definition.resource}/status`,
          singularName: "",
          namespaced: true,
          kind: definition.kind,
          verbs: ["get", "patch", "update"],
          shortNames: [],
        },
      ],
    });
    app.get(path, listResources);
  }

  for (const definition of [libraryPanelAlphaDefinition, libraryPanelDefinition]) {
    const path = `/apis/${definition.group}/${definition.version}`;
    const listResources = async (_request: FastifyRequest, reply: FastifyReply) => reply.send({
      apiVersion: "v1",
      kind: "APIResourceList",
      groupVersion: `${definition.group}/${definition.version}`,
      resources: [
        {
          name: definition.resource,
          singularName: "librarypanel",
          namespaced: true,
          kind: definition.kind,
          verbs: ["create", "delete", "deletecollection", "get", "list", "patch", "update"],
          shortNames: [],
        },
        {
          name: `${definition.resource}/status`,
          singularName: "",
          namespaced: true,
          kind: definition.kind,
          verbs: ["get", "patch", "update"],
          shortNames: [],
        },
        ...(definition === libraryPanelAlphaDefinition ? [
          {
            name: snapshotDefinition.resource,
            singularName: "snapshot",
            namespaced: true,
            kind: snapshotDefinition.kind,
            verbs: ["delete", "get", "list"],
            shortNames: [],
          },
          {
            name: `${snapshotDefinition.resource}/dashboard`,
            singularName: "",
            namespaced: true,
            kind: "Dashboard",
            verbs: ["get"],
            shortNames: [],
          },
          {
            name: `${snapshotDefinition.resource}/deletekey`,
            singularName: "",
            namespaced: true,
            kind: "DashboardSnapshotWithDeleteKey",
            verbs: ["get"],
            shortNames: [],
          },
        ] : []),
      ],
    });
    app.get(path, listResources);
  }

  const pluginGroupPath = `/apis/${pluginDefinition.group}/${pluginDefinition.version}`;
  const pluginGroupDocument = async (_request: FastifyRequest, reply: FastifyReply) => reply.send({
    apiVersion: "v1",
    kind: "APIResourceList",
    groupVersion: `${pluginDefinition.group}/${pluginDefinition.version}`,
    resources: [
      {
        name: "metas",
        singularName: "meta",
        namespaced: true,
        kind: "Meta",
        verbs: ["get", "list"],
        shortNames: [],
      },
      {
        name: pluginDefinition.resource,
        singularName: "plugin",
        namespaced: true,
        kind: pluginDefinition.kind,
        verbs: ["create", "delete", "deletecollection", "get", "list", "patch", "update", "watch"],
        shortNames: [],
      },
      {
        name: `${pluginDefinition.resource}/status`,
        singularName: "",
        namespaced: true,
        kind: pluginDefinition.kind,
        verbs: ["get", "patch", "update"],
        shortNames: [],
      },
    ],
  });
  app.get(pluginGroupPath, pluginGroupDocument);

  app.get(`/apis/${folderDefinition.group}/${folderDefinition.version}/`, async (_request, reply) => reply.send({
    apiVersion: "v1",
    kind: "APIResourceList",
    groupVersion: `${folderDefinition.group}/${folderDefinition.version}`,
    resources: [{
      name: folderDefinition.resource,
      singularName: "folder",
      namespaced: true,
      kind: folderDefinition.kind,
      verbs: ["create", "delete", "get", "list", "patch", "update"],
      shortNames: [],
    }],
  }));
  app.get(`/apis/${dashboardDefinition.group}/${dashboardDefinition.version}/`, async (_request, reply) => reply.send({
    apiVersion: "v1",
    kind: "APIResourceList",
    groupVersion: `${dashboardDefinition.group}/${dashboardDefinition.version}`,
    resources: [dashboardDefinition, variableV2Definition].map((definition) => ({
      name: definition.resource,
      singularName: definition.resource === "dashboards" ? "dashboard" : "variable",
      namespaced: true,
      kind: definition.kind,
      verbs: ["create", "delete", "get", "list", "patch", "update"],
      shortNames: [],
    })),
  }));
  app.get(`/apis/${notebookDefinition.group}/${notebookDefinition.version}/`, async (_request, reply) => reply.send({
    apiVersion: "v1",
    kind: "APIResourceList",
    groupVersion: `${notebookDefinition.group}/${notebookDefinition.version}`,
    resources: [dashboardDefinition, variableDefinitions[0], notebookDefinition, dashboardPreferencesDefinition].map((definition) => ({
      name: definition.resource,
      singularName: definition.resource === "notebooks"
        ? "notebook"
        : definition.resource === "variables"
          ? "variable"
          : definition.resource === "dashboards"
            ? "dashboard"
            : "dashboardpreference",
      namespaced: true,
      kind: definition.kind,
      verbs: ["create", "delete", "get", "list", "patch", "update"],
      shortNames: [],
    })),
  }));
  registerApiVersionAlias(app, dashboardDefinition.group, "v2alpha1", dashboardDefinition.version, {
    paths: ["/", ...dashboardResourceAliasPaths],
    allowedMethodsForPath: dashboardV2alpha1AllowedMethods,
    transformRequest: dashboardV2alpha1RequestTransform,
    transformPatch: dashboardV2alpha1PatchTransform,
    transformResponse: dashboardV2alpha1ResponseTransform,
  });
  registerApiVersionAlias(app, dashboardDefinition.group, "v2beta1", dashboardDefinition.version, {
    paths: dashboardResourceAliasPaths,
    allowedMethodsForPath: dashboardV2alpha1AllowedMethods,
    transformRequest: dashboardV2beta1RequestTransform,
    transformResponse: dashboardV2beta1ResponseTransform,
  });
  registerApiVersionAlias(app, folderDefinition.group, "v1beta1", folderDefinition.version, {
    allowedMethodsForPath: folderV1beta1AllowedMethods,
  });
  registerApiVersionAlias(app, alertRuleDefinition.group, "v0alpha1", alertRuleDefinition.version, {
    paths: rulesAlertingV0alpha1AliasPaths,
    allowedMethodsForPath: rulesAlertingV0alpha1AllowedMethods,
    transformRequest: rulesAlertingV0alpha1RequestTransform,
    transformPatch: rulesAlertingV0alpha1PatchTransform,
    transformResponse: rulesAlertingV0alpha1ResponseTransform,
  });
}

export { dashboardDefinition, folderDefinition, libraryPanelAlphaDefinition, libraryPanelDefinition };
