import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";

import type { GrafanaConfig } from "../config.js";
import { AuthenticationService, type AuthenticatedIdentity } from "../identity/authentication.js";
import { wildcardPath } from "../request-parameters.js";
import type { UserStore } from "../identity/user-store.js";
import type { TeamStore } from "../identity/team-store.js";
import type { ServiceAccountStore } from "../identity/service-account-store.js";
import type { LegacyQuotaService } from "../identity/quota-service.js";
import {
  type DataFrame,
  type DataFrameField,
  DataSourceQueryRegistry,
  type DataSourceQuery,
  type DataSourceQueryExecutionResult,
} from "./query.js";
import { DataSourceHealthRegistry, type DataSourceHealthCheckResult } from "./health.js";
import { DataSourceResourceRegistry, type DataSourceResourceResponse } from "./plugin-resources.js";
import { DataSourceProxyRegistry } from "./proxy.js";
import { DataSourcePluginRegistry } from "./plugins.js";
import {
  dataSourceAccessAllowed,
  dataSourcePermissionActions,
  dataSourcePermissionRank,
  effectiveDataSourcePermission,
  type DataSourceAccessAction,
} from "./permissions.js";
import {
  DataSourceStore,
  DataSourceStoreError,
  type DataSourceAccessGrant,
  type DataSourceAccessGrantInput,
  type DataSourceAccessSubject,
  type DataSourceInput,
  type DataSourcePermission,
  type DataSourceRecord,
} from "./store.js";

export { dataSourceAccessAllowed, type DataSourceAccessAction } from "./permissions.js";

interface DataSourceParams {
  uid?: string;
  name?: string;
  datasourceName?: string;
  id?: string;
  builtInRoleName?: string;
  "*"?: string;
}

interface DataSourceNamespaceParams {
  namespace: string;
}

interface DataSourceConnectionQueryParams {
  name?: string;
  limit?: string;
  continue?: string;
}

interface DataSourceResourceParams {
  namespace: string;
  name?: string;
}

interface DataSourceResourceQueryParams {
  limit?: string;
  continue?: string;
  labelSelector?: string;
  fieldSelector?: string;
}

type PlannedDataSourceQuery = {
  dataSource: DataSourceRecord;
  executor: NonNullable<ReturnType<DataSourceQueryRegistry["get"]>>;
  query: DataSourceQuery;
};

const MAX_DATA_SOURCE_CONNECTION_PAGE_SIZE = 5_000;
const DATA_SOURCE_PROXY_TIMEOUT_MS = 30_000;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function requestedDataSourceType(request: FastifyRequest): string | undefined {
  const query = asRecord(request.query);
  return typeof query?.ds_type === "string" ? query.ds_type : undefined;
}

function unauthorized(reply: FastifyReply, basicAuthEnabled: boolean) {
  if (basicAuthEnabled) {
    reply.header("WWW-Authenticate", 'Basic realm="Grafana"');
  }
  return reply.code(401).send({ message: "Unauthorized" });
}

function forbidden(reply: FastifyReply) {
  return reply.code(403).send({ message: "Access denied" });
}

async function dataSourceAccess(
  request: FastifyRequest,
  reply: FastifyReply,
  authentication: AuthenticationService,
  users: UserStore,
  config: GrafanaConfig,
  permission: "read" | "create",
): Promise<{ identity: AuthenticatedIdentity; organizationId: number } | null> {
  const identity = await authentication.authenticateRequest(request);
  if (!identity) {
    unauthorized(reply, config.auth.basicAuthEnabled);
    return null;
  }
  if (permission === "create" && !identity.user.serverAdmin && identity.user.organizationRole !== "Admin") {
    forbidden(reply);
    return null;
  }
  return { identity, organizationId: identity.user.organizationId };
}

function dataSourceResponse(dataSource: DataSourceRecord) {
  return {
    id: dataSource.id,
    uid: dataSource.uid,
    orgId: dataSource.organizationId,
    name: dataSource.name,
    type: dataSource.type,
    typeLogoUrl: dataSource.typeLogoUrl,
    access: dataSource.access,
    url: dataSource.url,
    password: "",
    user: dataSource.user,
    database: dataSource.database,
    basicAuth: dataSource.basicAuth,
    basicAuthUser: dataSource.basicAuthUser,
    basicAuthPassword: "",
    withCredentials: dataSource.withCredentials,
    isDefault: dataSource.isDefault,
    jsonData: dataSource.jsonData,
    secureJsonFields: dataSource.secureJsonFields,
    version: dataSource.version,
    readOnly: dataSource.readOnly,
  };
}

function requireDataSourceAccess(
  reply: FastifyReply,
  dataSources: DataSourceStore,
  teams: TeamStore | undefined,
  identity: AuthenticatedIdentity,
  dataSource: DataSourceRecord,
  action: DataSourceAccessAction,
): boolean {
  if (dataSourceAccessAllowed(dataSources, teams, identity, dataSource, action)) return true;
  forbidden(reply);
  return false;
}

function dataSourcePermissionRow(
  grant: DataSourceAccessGrant,
  users: UserStore,
  teams: TeamStore | undefined,
  serviceAccounts: ServiceAccountStore | undefined,
): Record<string, unknown> {
  const row: Record<string, unknown> = {
    id: grant.id,
    roleName: grant.subjectKind === "role"
      ? grant.isManaged
        ? `managed:builtins:${String(grant.subjectId).toLowerCase()}:permissions`
        : `basic:${String(grant.subjectId).toLowerCase()}`
      : grant.subjectKind === "team"
        ? `managed:teams:${grant.subjectId}:permissions`
        : `managed:users:${grant.subjectId}:permissions`,
    isManaged: grant.isManaged,
    isInherited: false,
    isServiceAccount: grant.subjectKind === "serviceAccount",
    actions: dataSourcePermissionActions(grant.permission),
    permission: grant.permission,
  };
  if (grant.subjectKind === "role") {
    row.builtInRole = grant.subjectId;
  } else if (grant.subjectKind === "user") {
    const profile = users.getProfile(grant.subjectId);
    row.userId = grant.subjectId;
    if (profile?.uid) row.userUid = profile.uid;
    if (profile?.login) row.userLogin = profile.login;
    if (profile?.email) {
      row.userAvatarUrl = `/avatar/${createHash("md5").update(profile.email.toLowerCase()).digest("hex")}`;
    }
  } else if (grant.subjectKind === "serviceAccount") {
    const serviceAccount = serviceAccounts?.getById(grant.subjectId, grant.organizationId);
    row.userId = grant.subjectId;
    if (serviceAccount?.uid) row.userUid = serviceAccount.uid;
    if (serviceAccount?.login) row.userLogin = serviceAccount.login;
  } else {
    const team = teams?.getTeamById(grant.organizationId, grant.subjectId);
    row.teamId = grant.subjectId;
    if (team?.uid) row.teamUid = team.uid;
    if (team?.email) {
      row.teamAvatarUrl = `/avatar/${createHash("md5").update(team.email.toLowerCase()).digest("hex")}`;
    }
    if (team?.title) row.team = team.title;
  }
  return row;
}

function dataSourceError(reply: FastifyReply, error: unknown) {
  if (error instanceof DataSourceStoreError) {
    return reply.code(error.statusCode).send({ message: error.message, ...(error.details ? { details: error.details } : {}) });
  }
  if (error instanceof TypeError) {
    return reply.code(400).send({ message: error.message });
  }
  throw error;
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

function resourceStatus(reply: FastifyReply, statusCode: number, reason: string, message: string) {
  return reply.code(statusCode).send({
    kind: "Status",
    apiVersion: "v1",
    metadata: {},
    status: "Failure",
    reason,
    code: statusCode,
    message,
  });
}

async function dataSourceNamespaceAccess(
  request: FastifyRequest<{ Params: DataSourceNamespaceParams }>,
  reply: FastifyReply,
  authentication: AuthenticationService,
  users: UserStore,
  config: GrafanaConfig,
  permission: "read" | "create" = "read",
): Promise<{ identity: AuthenticatedIdentity; organizationId: number } | null> {
  const identity = await authentication.authenticateRequest(request);
  if (!identity) {
    unauthorized(reply, config.auth.basicAuthEnabled);
    return null;
  }
  const organizationId = namespaceOrganizationId(request.params.namespace);
  if (!organizationId || !users.hasOrganization(organizationId)) {
    resourceStatus(reply, 404, "NotFound", `Organization namespace ${request.params.namespace} was not found`);
    return null;
  }
  if (organizationId !== identity.user.organizationId) {
    resourceStatus(reply, 403, "Forbidden", "Access denied to this organization");
    return null;
  }
  if (permission === "create" && !identity.user.serverAdmin && identity.user.organizationRole !== "Admin") {
    resourceStatus(reply, 403, "Forbidden", "Access denied");
    return null;
  }
  return { identity, organizationId };
}

function parseConnectionLimit(value: string | undefined): number {
  if (value === undefined || value === "") {
    return MAX_DATA_SOURCE_CONNECTION_PAGE_SIZE;
  }
  if (!/^\+?\d+$/.test(value)) {
    throw new TypeError("limit must be a non-negative integer");
  }
  const limit = Number(value);
  if (!Number.isSafeInteger(limit)) {
    throw new TypeError("limit must be a non-negative integer");
  }
  return Math.min(limit || MAX_DATA_SOURCE_CONNECTION_PAGE_SIZE, MAX_DATA_SOURCE_CONNECTION_PAGE_SIZE);
}

function encodeConnectionContinueToken(offset: number): string {
  return `v1_${offset}`;
}

function decodeConnectionContinueToken(token: string | undefined): number {
  if (!token) {
    return 0;
  }
  const match = /^v1_(\d+)$/.exec(token);
  if (!match) {
    throw new TypeError("The continue token is invalid");
  }
  const offset = Number(match[1]);
  if (!Number.isSafeInteger(offset)) {
    throw new TypeError("The continue token is invalid");
  }
  return offset;
}

function selectorExpressions(value: string | undefined, field: string): string[] {
  if (!value?.trim()) {
    return [];
  }
  const expressions: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] === "(") depth += 1;
    if (value[index] === ")") depth -= 1;
    if (depth < 0) {
      throw new DataSourceStoreError(400, "BadRequest", `The ${field} selector is invalid`, { selector: value });
    }
    if (value[index] === "," && depth === 0) {
      expressions.push(value.slice(start, index).trim());
      start = index + 1;
    }
  }
  if (depth !== 0) {
    throw new DataSourceStoreError(400, "BadRequest", `The ${field} selector is invalid`, { selector: value });
  }
  expressions.push(value.slice(start).trim());
  if (expressions.some((expression) => !expression)) {
    throw new DataSourceStoreError(400, "BadRequest", `The ${field} selector is invalid`, { selector: value });
  }
  return expressions;
}

function matchesDataSourceLabelSelector(labels: Record<string, string>, selector: string | undefined): boolean {
  return selectorExpressions(selector, "label").every((expression) => {
    const setMatch = /^(.+?)\s+(in|notin)\s*\(([^()]*)\)$/.exec(expression);
    if (setMatch) {
      const key = setMatch[1]?.trim() ?? "";
      const values = setMatch[3]?.split(",").map((entry) => entry.trim()) ?? [];
      if (!key || values.some((entry) => !entry)) {
        throw new DataSourceStoreError(400, "BadRequest", "The label selector is invalid", { selector });
      }
      const present = Object.hasOwn(labels, key) && values.includes(labels[key]!);
      return setMatch[2] === "in" ? present : !present;
    }
    if (expression.startsWith("!")) {
      return !Object.hasOwn(labels, expression.slice(1).trim());
    }
    const operator = expression.includes("!=") ? "!=" : expression.includes("==") ? "==" : expression.includes("=") ? "=" : undefined;
    if (!operator) {
      return Object.hasOwn(labels, expression);
    }
    const position = expression.indexOf(operator);
    const key = expression.slice(0, position).trim();
    const value = expression.slice(position + operator.length).trim();
    if (!key) {
      throw new DataSourceStoreError(400, "BadRequest", "The label selector is invalid", { selector });
    }
    if (operator === "!=") {
      return !Object.hasOwn(labels, key) || labels[key] !== value;
    }
    return labels[key] === value;
  });
}

function dataSourceFieldValue(dataSource: DataSourceRecord, namespace: string, field: string): unknown {
  const fields: Record<string, unknown> = {
    "metadata.name": dataSource.uid,
    "metadata.namespace": namespace,
    "spec.title": dataSource.name,
    "spec.access": dataSource.access,
    "spec.url": dataSource.url,
    "spec.user": dataSource.user,
    "spec.database": dataSource.database,
    "spec.basicAuth": dataSource.basicAuth,
    "spec.basicAuthUser": dataSource.basicAuthUser,
    "spec.withCredentials": dataSource.withCredentials,
    "spec.readOnly": dataSource.readOnly,
  };
  if (!Object.hasOwn(fields, field)) {
    throw new DataSourceStoreError(400, "BadRequest", `The field selector ${field} is not supported`, { field });
  }
  return fields[field];
}

function matchesDataSourceFieldSelector(dataSource: DataSourceRecord, namespace: string, selector: string | undefined): boolean {
  return selectorExpressions(selector, "field").every((expression) => {
    const operator = expression.includes("!=") ? "!=" : expression.includes("==") ? "==" : expression.includes("=") ? "=" : undefined;
    if (!operator) {
      throw new DataSourceStoreError(400, "BadRequest", "The field selector is invalid", { selector });
    }
    const position = expression.indexOf(operator);
    const field = expression.slice(0, position).trim();
    const value = expression.slice(position + operator.length).trim();
    const actual = String(dataSourceFieldValue(dataSource, namespace, field));
    return operator === "!=" ? actual !== value : actual === value;
  });
}

function encodeDataSourceContinueToken(offset: number, scope: string): string {
  return Buffer.from(JSON.stringify({ offset, scope }), "utf8").toString("base64url");
}

function decodeDataSourceContinueToken(token: string | undefined, scope: string): number {
  if (!token) {
    return 0;
  }
  try {
    const decoded = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as { offset?: unknown; scope?: unknown };
    if (decoded.scope !== scope || !Number.isSafeInteger(decoded.offset) || Number(decoded.offset) < 0) {
      throw new Error("invalid token");
    }
    return Number(decoded.offset);
  } catch {
    throw new DataSourceStoreError(400, "BadRequest", "The continue token is invalid");
  }
}

function mergeDataSourcePatch(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const result = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete result[key];
    } else if (asRecord(value) && asRecord(result[key])) {
      result[key] = mergeDataSourcePatch(asRecord(result[key])!, asRecord(value)!);
    } else {
      result[key] = value;
    }
  }
  return result;
}

function nativeDataSourceError(reply: FastifyReply, error: unknown) {
  if (error instanceof DataSourceStoreError) {
    return resourceStatus(reply, error.statusCode, error.reason, error.message);
  }
  if (error instanceof TypeError) {
    return resourceStatus(reply, 400, "BadRequest", error.message);
  }
  throw error;
}

function registerDataSourcePluginRoutes(
  app: FastifyInstance,
  pluginId: string,
  store: DataSourceStore,
  authentication: AuthenticationService,
  users: UserStore,
  teams: TeamStore | undefined,
  config: GrafanaConfig,
  queryExecutors: DataSourceQueryRegistry,
  healthCheckers: DataSourceHealthRegistry,
  resourceHandlers: DataSourceResourceRegistry,
  proxyRegistry: DataSourceProxyRegistry,
  pluginRegistry: DataSourcePluginRegistry,
): void {
  const apiVersion = nativeDataSourceApiVersion(pluginId);
  const group = dataSourceApiGroup(pluginId);
  const versionPath = `/apis/${group}/v0alpha1`;
  const collectionPath = `${versionPath}/namespaces/:namespace/datasources`;
  const namedPath = `${collectionPath}/:name`;
  const resources: Array<Record<string, unknown>> = [{
    name: "datasources",
    singularName: "datasource",
    namespaced: true,
    kind: "DataSource",
    verbs: ["create", "delete", "deletecollection", "get", "list", "patch", "update"],
    shortNames: [],
  }];
  resources.push({ name: "datasources/access", singularName: "", namespaced: true, kind: "DatasourceAccessInfo", verbs: ["get"], shortNames: [] });
  if (queryExecutors.get(pluginId)) {
    resources.push({ name: "datasources/query", singularName: "", namespaced: true, kind: "QueryDataResponse", verbs: ["create"], shortNames: [] });
  }
  if (healthCheckers.get(pluginId)) {
    resources.push({ name: "datasources/health", singularName: "", namespaced: true, kind: "HealthCheckResult", verbs: ["get"], shortNames: [] });
  }
  if (resourceHandlers.get(pluginId)) {
    resources.push({ name: "datasources/resources", singularName: "", namespaced: true, kind: "Status", verbs: ["connect"], shortNames: [] });
  }
  if (proxyRegistry.hasConfiguredRoutes(pluginId)) {
    resources.push({ name: "datasources/proxy", singularName: "", namespaced: true, kind: "Status", verbs: ["connect"], shortNames: [] });
  }
  resources.push({ name: "queryconvert", singularName: "queryconvert", namespaced: true, kind: "QueryDataRequest", verbs: ["connect"], shortNames: [] });
  const discovery = async (_request: FastifyRequest, reply: FastifyReply) => reply.send({
    apiVersion: "v1",
    kind: "APIResourceList",
    groupVersion: apiVersion,
    resources,
  });
  app.get(versionPath, discovery);

  app.get<{ Params: DataSourceResourceParams }>(`${namedPath}/access`, async (request, reply) => {
    const access = await dataSourceNamespaceAccess(request, reply, authentication, users, config);
    if (!access) return reply;
    const name = request.params.name ?? "";
    const dataSource = store.getByUidAndType(name, access.organizationId, pluginId);
    if (!dataSource || dataSource.type !== pluginId) {
      return resourceStatus(reply, 404, "NotFound", `DataSource ${name} was not found`);
    }
    if (!requireDataSourceAccess(reply, store, teams, access.identity, dataSource, "query")) return reply;
    const permissionLevel = effectiveDataSourcePermission(store, teams, access.identity, dataSource);
    const isAdmin = access.identity.user.serverAdmin || access.identity.user.organizationRole === "Admin";
    const canManageDataSource = permissionLevel >= dataSourcePermissionRank.Edit && !dataSource.readOnly;
    return reply.send({
      apiVersion,
      kind: "DatasourceAccessInfo",
      permissions: {
        ...(permissionLevel >= dataSourcePermissionRank.Query ? { "datasources:read": true, "datasources.id:read": true } : {}),
        ...(permissionLevel >= dataSourcePermissionRank.Query && queryExecutors.get(pluginId) ? { "datasources:query": true } : {}),
        ...(isAdmin ? {
          "datasources:create": true,
        } : {}),
        ...(permissionLevel >= dataSourcePermissionRank.Admin ? {
          "datasources.permissions:read": true,
          "datasources.permissions:write": true,
        } : {}),
        ...(canManageDataSource ? { "datasources:write": true, "datasources:delete": true } : {}),
      },
    });
  });

  if (queryExecutors.get(pluginId)) {
    app.post<{ Params: DataSourceResourceParams; Body: unknown }>(`${namedPath}/query`, async (request, reply) => {
      const access = await dataSourceNamespaceAccess(request, reply, authentication, users, config);
      if (!access) return reply;
      const name = request.params.name ?? "";
      const dataSource = store.getByUidAndType(name, access.organizationId, pluginId);
      if (!dataSource || dataSource.type !== pluginId) {
        return resourceStatus(reply, 404, "NotFound", `DataSource ${name} was not found`);
      }
      if (!requireDataSourceAccess(reply, store, teams, access.identity, dataSource, "query")) return reply;
      try {
        const body = nativePluginQueryBody(request.body, dataSource.uid, dataSource.type, dataSource.id);
        return handleDataSourceQueries(body, reply, store, queryExecutors, access.organizationId, {
          useLocalTimeRange: true,
          includeTypeMeta: true,
          responseApiVersion: apiVersion,
          identity: access.identity,
          teams,
        });
      } catch (error) {
        return nativeDataSourceError(reply, error);
      }
    });
  }

  if (healthCheckers.get(pluginId)) {
    app.get<{ Params: DataSourceResourceParams }>(`${namedPath}/health`, async (request, reply) => {
      const access = await dataSourceNamespaceAccess(request, reply, authentication, users, config);
      if (!access) return reply;
      const name = request.params.name ?? "";
      const dataSource = store.getByUidAndType(name, access.organizationId, pluginId);
      if (!dataSource || dataSource.type !== pluginId) {
        return resourceStatus(reply, 404, "NotFound", `DataSource ${name} was not found`);
      }
      if (!requireDataSourceAccess(reply, store, teams, access.identity, dataSource, "query")) return reply;
      return handleDataSourceHealthCheck(name, reply, store, healthCheckers, access.organizationId, apiVersion, pluginId);
    });
  }

  app.post<{ Params: DataSourceNamespaceParams; Body: unknown }>(`${versionPath}/namespaces/:namespace/queryconvert/name`, async (request, reply) => {
    const access = await dataSourceNamespaceAccess(request, reply, authentication, users, config);
    if (!access) return reply;
    try {
      const body = asRecord(request.body);
      if (!body || !Array.isArray(body.queries) || body.queries.length === 0) {
        throw new TypeError("The request body must include at least one query");
      }
      const firstQuery = asRecord(body.queries[0]);
      const dataSource = asRecord(firstQuery?.datasource);
      const uid = typeof dataSource?.uid === "string" ? dataSource.uid : "";
      const type = typeof dataSource?.type === "string" ? dataSource.type : "";
      if (!firstQuery || !uid || !type) {
        throw new TypeError("queries[0].datasource must include a data-source UID and type");
      }
      const configuredDataSource = store.getByUidAndType(uid, access.organizationId, type);
      if (!configuredDataSource || configuredDataSource.type !== type || !pluginRegistry.has(type)) {
        throw new DataSourceStoreError(404, "NotFound", `DataSource ${uid} was not found`);
      }
      if (!dataSourceAccessAllowed(store, teams, access.identity, configuredDataSource, "query")) {
        return resourceStatus(reply, 403, "Forbidden", "Access denied");
      }
      return reply.send({
        apiVersion,
        kind: "QueryDataRequest",
        queries: body.queries,
      });
    } catch (error) {
      return nativeDataSourceError(reply, error);
    }
  });

  if (resourceHandlers.get(pluginId)) {
    const resourceRequest = async (
      request: FastifyRequest<{ Params: DataSourceResourceParams & { "*"?: string }; Querystring: unknown; Body: unknown }>,
      reply: FastifyReply,
    ) => {
      const access = await dataSourceNamespaceAccess(request, reply, authentication, users, config);
      if (!access) return reply;
      const name = request.params.name ?? "";
      const dataSource = store.getByUidAndType(name, access.organizationId, pluginId);
      if (!dataSource || dataSource.type !== pluginId) {
        return resourceStatus(reply, 404, "NotFound", `DataSource ${name} was not found`);
      }
      if (!requireDataSourceAccess(reply, store, teams, access.identity, dataSource, "query")) return reply;
      return handleDataSourceResourceRequest(request, reply, store, resourceHandlers, access.organizationId, pluginId);
    };
    app.all<{ Params: DataSourceResourceParams; Querystring: unknown; Body: unknown }>(
      `${namedPath}/resources`,
      { config: { keepRepeatedQueryParameters: true } },
      resourceRequest,
    );
    app.all<{ Params: DataSourceResourceParams & { "*"?: string }; Querystring: unknown; Body: unknown }>(
      `${namedPath}/resources/*`,
      { config: { keepRepeatedQueryParameters: true } },
      resourceRequest,
    );
  }

  if (proxyRegistry.hasConfiguredRoutes(pluginId)) {
    const proxyRequest = async (
      request: FastifyRequest<{ Params: DataSourceResourceParams & { "*"?: string } }>,
      reply: FastifyReply,
    ) => {
      const access = await dataSourceNamespaceAccess(request, reply, authentication, users, config);
      if (!access) return reply;
      const name = request.params.name ?? "";
      const dataSource = store.getByUidAndType(name, access.organizationId, pluginId);
      if (!dataSource || dataSource.type !== pluginId) {
        return resourceStatus(reply, 404, "NotFound", `DataSource ${name} was not found`);
      }
      if (!requireDataSourceAccess(reply, store, teams, access.identity, dataSource, "query")) return reply;
      return handleDataSourceProxyRequest(request, reply, store, proxyRegistry, access.organizationId, pluginId);
    };
    registerProxyRoutes(app, (proxyApp) => {
      proxyApp.all<{ Params: DataSourceResourceParams }>(`${namedPath}/proxy`, proxyRequest);
      proxyApp.all<{ Params: DataSourceResourceParams & { "*"?: string } }>(`${namedPath}/proxy/*`, proxyRequest);
    });
  }

  const selectDataSources = (
    organizationId: number,
    namespace: string,
    query: DataSourceResourceQueryParams,
    identity?: AuthenticatedIdentity,
  ) => store.list(organizationId)
    .filter((dataSource) => dataSource.type === pluginId)
    .filter((dataSource) => !identity || dataSourceAccessAllowed(store, teams, identity, dataSource, "read"))
    .filter((dataSource) => matchesDataSourceLabelSelector(nativeDataSourceLabels(dataSource), query.labelSelector))
    .filter((dataSource) => matchesDataSourceFieldSelector(dataSource, namespace, query.fieldSelector));

  app.get<{ Params: DataSourceResourceParams; Querystring: DataSourceResourceQueryParams }>(collectionPath, async (request, reply) => {
    const access = await dataSourceNamespaceAccess(request, reply, authentication, users, config);
    if (!access) return reply;
    try {
      const scope = JSON.stringify({
        organizationId: access.organizationId,
        pluginId,
        namespace: request.params.namespace,
        labelSelector: request.query.labelSelector ?? "",
        fieldSelector: request.query.fieldSelector ?? "",
      });
      const offset = decodeDataSourceContinueToken(request.query.continue, scope);
      const limit = parseConnectionLimit(request.query.limit);
      const items = selectDataSources(access.organizationId, request.params.namespace, request.query, access.identity);
      const page = items.slice(offset, offset + limit);
      const nextOffset = offset + page.length;
      return reply.send({
        apiVersion,
        kind: "DataSourceList",
        metadata: {
          resourceVersion: "0",
          ...(nextOffset < items.length ? { continue: encodeDataSourceContinueToken(nextOffset, scope) } : {}),
        },
        items: page.map((dataSource) => nativeDataSourceResource(dataSource, request.params.namespace, pluginId)),
      });
    } catch (error) {
      return nativeDataSourceError(reply, error);
    }
  });

  app.post<{ Params: DataSourceResourceParams; Body: unknown }>(collectionPath, async (request, reply) => {
    const access = await dataSourceNamespaceAccess(request, reply, authentication, users, config, "create");
    if (!access) return reply;
    try {
      const input = nativeDataSourceInput(request.body, pluginId, request.params.namespace);
      const created = store.create(access.organizationId, input);
      return reply.code(201).send(nativeDataSourceResource(created, request.params.namespace, pluginId));
    } catch (error) {
      return nativeDataSourceError(reply, error);
    }
  });

  app.delete<{ Params: DataSourceResourceParams; Querystring: DataSourceResourceQueryParams }>(collectionPath, async (request, reply) => {
    const access = await dataSourceNamespaceAccess(request, reply, authentication, users, config);
    if (!access) return reply;
    try {
      const matches = selectDataSources(access.organizationId, request.params.namespace, request.query, access.identity);
      if (matches.some((dataSource) => !dataSourceAccessAllowed(store, teams, access.identity, dataSource, "delete"))) {
        return resourceStatus(reply, 403, "Forbidden", "Access denied");
      }
      store.deleteCollection(matches.map((dataSource) => dataSource.id), access.organizationId);
      return reply.send({ apiVersion: "v1", kind: "Status", status: "Success", code: 200, metadata: {} });
    } catch (error) {
      return nativeDataSourceError(reply, error);
    }
  });

  app.get<{ Params: DataSourceResourceParams }>(namedPath, async (request, reply) => {
    const access = await dataSourceNamespaceAccess(request, reply, authentication, users, config);
    if (!access) return reply;
    const dataSource = store.getByUidAndType(request.params.name ?? "", access.organizationId, pluginId);
    if (!dataSource || dataSource.type !== pluginId) {
      return resourceStatus(reply, 404, "NotFound", `DataSource ${request.params.name} was not found`);
    }
    if (!requireDataSourceAccess(reply, store, teams, access.identity, dataSource, "read")) return reply;
    return reply.send(nativeDataSourceResource(dataSource, request.params.namespace, pluginId));
  });

  app.post<{ Params: DataSourceResourceParams; Body: unknown }>(namedPath, async (request, reply) => {
    const access = await dataSourceNamespaceAccess(request, reply, authentication, users, config);
    if (!access) return reply;
    return resourceStatus(reply, 405, "MethodNotAllowed", "POST is supported on the data-source collection");
  });

  app.put<{ Params: DataSourceResourceParams; Body: unknown }>(namedPath, async (request, reply) => {
    const access = await dataSourceNamespaceAccess(request, reply, authentication, users, config);
    if (!access) return reply;
    const name = request.params.name ?? "";
    const existing = store.getByUidAndType(name, access.organizationId, pluginId);
    if (!existing || existing.type !== pluginId) {
      return resourceStatus(reply, 404, "NotFound", `DataSource ${name} was not found`);
    }
    if (!requireDataSourceAccess(reply, store, teams, access.identity, existing, "write")) return reply;
    try {
      const input = nativeDataSourceInput(request.body, pluginId, request.params.namespace, existing);
      if (input.version === undefined || input.version !== existing.version) {
        return resourceStatus(reply, 409, "Conflict", "The data source resourceVersion does not match the current version");
      }
      const updated = store.update(name, access.organizationId, input, existing.version, pluginId);
      return reply.send(nativeDataSourceResource(updated, request.params.namespace, pluginId));
    } catch (error) {
      return nativeDataSourceError(reply, error);
    }
  });

  app.patch<{ Params: DataSourceResourceParams; Body: unknown }>(namedPath, async (request, reply) => {
    const access = await dataSourceNamespaceAccess(request, reply, authentication, users, config);
    if (!access) return reply;
    const name = request.params.name ?? "";
    const existing = store.getByUidAndType(name, access.organizationId, pluginId);
    if (!existing || existing.type !== pluginId) {
      return resourceStatus(reply, 404, "NotFound", `DataSource ${name} was not found`);
    }
    if (!requireDataSourceAccess(reply, store, teams, access.identity, existing, "write")) return reply;
    try {
      const patch = asRecord(request.body);
      if (!patch) {
        throw new DataSourceStoreError(400, "BadRequest", "The patch must be an object");
      }
      const base = nativeDataSourceResource(existing, request.params.namespace, pluginId) as unknown as Record<string, unknown>;
      const candidate = mergeDataSourcePatch(base, patch);
      const metadata = asRecord(candidate.metadata);
      if (metadata && metadata.resourceVersion === undefined) {
        metadata.resourceVersion = String(existing.version);
      }
      const input = nativeDataSourceInput(candidate, pluginId, request.params.namespace, existing);
      if (input.version !== existing.version) {
        return resourceStatus(reply, 409, "Conflict", "The data source resourceVersion does not match the current version");
      }
      const updated = store.update(name, access.organizationId, input, existing.version, pluginId);
      return reply.send(nativeDataSourceResource(updated, request.params.namespace, pluginId));
    } catch (error) {
      return nativeDataSourceError(reply, error);
    }
  });

  app.delete<{ Params: DataSourceResourceParams }>(namedPath, async (request, reply) => {
    const access = await dataSourceNamespaceAccess(request, reply, authentication, users, config);
    if (!access) return reply;
    const dataSource = store.getByUidAndType(request.params.name ?? "", access.organizationId, pluginId);
    if (!dataSource || dataSource.type !== pluginId) {
      return resourceStatus(reply, 404, "NotFound", `DataSource ${request.params.name} was not found`);
    }
    if (!requireDataSourceAccess(reply, store, teams, access.identity, dataSource, "delete")) return reply;
    try {
      store.delete(dataSource.uid, access.organizationId, pluginId);
      return reply.send({ apiVersion: "v1", kind: "Status", status: "Success", code: 200, metadata: {} });
    } catch (error) {
      return nativeDataSourceError(reply, error);
    }
  });
}

function dataSourceApiGroup(pluginId: string): string {
  return `${pluginId}.datasource.grafana.app`;
}

function nativeDataSourceApiVersion(pluginId: string): string {
  return `${dataSourceApiGroup(pluginId)}/v0alpha1`;
}

function nativeDataSourceResourceUid(namespace: string, name: string, pluginId: string): string {
  const hash = createHash("sha256")
    .update(`${dataSourceApiGroup(pluginId)}|DataSource|${namespace}|${name}`)
    .digest("base64");
  return hash.replace(/[^A-Za-z0-9]/g, "X");
}

function nativeSecureValueName(uid: string, key: string): string {
  return `lds-sv-${createHash("sha256").update(uid).update("|").update(key).digest("hex")}`;
}

function nativeDataSourceLabels(dataSource: DataSourceRecord): Record<string, string> {
  const labels = { ...dataSource.labels };
  delete labels["grafana.app/deprecatedInternalID"];
  labels["grafana.app/deprecatedInternalID"] = String(dataSource.id);
  if (dataSource.isDefault) {
    labels.default = "true";
  } else {
    delete labels.default;
  }
  return labels;
}

function nativeDataSourceAnnotations(dataSource: DataSourceRecord): Record<string, string> {
  const annotations = { ...dataSource.annotations };
  const updatedTimestampKey = "grafana.app/updatedTimestamp";
  delete annotations[updatedTimestampKey];
  const createdAt = Date.parse(dataSource.createdAt);
  const updatedAt = Date.parse(dataSource.updatedAt);
  if (Number.isFinite(createdAt) && Number.isFinite(updatedAt) && updatedAt - createdAt > 1_500) {
    annotations[updatedTimestampKey] = new Date(updatedAt).toISOString();
  }
  return annotations;
}

function nativeDataSourceResource(dataSource: DataSourceRecord, namespace: string, pluginId: string) {
  return {
    apiVersion: nativeDataSourceApiVersion(pluginId),
    kind: "DataSource",
    metadata: {
      name: dataSource.uid,
      namespace,
      uid: nativeDataSourceResourceUid(namespace, dataSource.uid, pluginId),
      creationTimestamp: dataSource.createdAt,
      resourceVersion: String(dataSource.version),
      generation: dataSource.version,
      labels: nativeDataSourceLabels(dataSource),
      annotations: nativeDataSourceAnnotations(dataSource),
    },
    spec: {
      title: dataSource.name,
      access: dataSource.access,
      readOnly: dataSource.readOnly,
      url: dataSource.url,
      user: dataSource.user,
      database: dataSource.database,
      basicAuth: dataSource.basicAuth,
      basicAuthUser: dataSource.basicAuthUser,
      withCredentials: dataSource.withCredentials,
      jsonData: dataSource.jsonData,
    },
    secure: Object.fromEntries(Object.keys(dataSource.secureJsonFields).map((key) => [
      key,
      { name: nativeSecureValueName(dataSource.uid, key) },
    ])),
  };
}

function nativeStringMap(value: unknown, field: string): Record<string, string> {
  if (value === undefined) {
    return {};
  }
  const source = asRecord(value);
  if (!source) {
    throw new DataSourceStoreError(400, "BadRequest", `${field} must be an object`, { field });
  }
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(source)) {
    if (typeof entry !== "string") {
      throw new DataSourceStoreError(400, "BadRequest", `${field}.${key} must be a string`, { field: `${field}.${key}` });
    }
    result[key] = entry;
  }
  return result;
}

function nativeDataSourceInput(
  value: unknown,
  pluginId: string,
  namespace: string,
  existing?: DataSourceRecord,
): DataSourceInput {
  const body = asRecord(value);
  if (!body) {
    throw new DataSourceStoreError(400, "BadRequest", "The request body must be an object");
  }
  if (body.apiVersion !== nativeDataSourceApiVersion(pluginId) || body.kind !== "DataSource") {
    throw new DataSourceStoreError(400, "BadRequest", `The request body must be a ${nativeDataSourceApiVersion(pluginId)} DataSource`);
  }
  const metadata = asRecord(body.metadata);
  const spec = asRecord(body.spec);
  if (!metadata || !spec) {
    throw new DataSourceStoreError(400, "BadRequest", "metadata and spec must be objects");
  }
  if (typeof spec.title !== "string") {
    throw new DataSourceStoreError(400, "BadRequest", "spec.title must be a string", { field: "spec.title" });
  }
  const name = typeof metadata.name === "string" ? metadata.name : existing?.uid;
  if (!name) {
    throw new DataSourceStoreError(400, "BadRequest", "metadata.name is required", { field: "metadata.name" });
  }
  if (metadata.namespace !== undefined && metadata.namespace !== namespace) {
    throw new DataSourceStoreError(400, "BadRequest", "metadata.namespace must match the request namespace", { field: "metadata.namespace" });
  }
  if (existing && name !== existing.uid) {
    throw new DataSourceStoreError(400, "BadRequest", "metadata.name must match the data-source name in the URL", { field: "metadata.name" });
  }
  if (metadata.uid !== undefined && typeof metadata.uid !== "string") {
    throw new DataSourceStoreError(400, "BadRequest", "metadata.uid must be a string", { field: "metadata.uid" });
  }
  if (existing && typeof metadata.uid === "string" && metadata.uid !== nativeDataSourceResourceUid(namespace, existing.uid, pluginId)) {
    throw new DataSourceStoreError(409, "Conflict", "metadata.uid must match the data source in the URL", { field: "metadata.uid" });
  }

  const labels = metadata.labels === undefined ? existing?.labels ?? {} : nativeStringMap(metadata.labels, "metadata.labels");
  delete labels["grafana.app/deprecatedInternalID"];
  const annotations = metadata.annotations === undefined
    ? existing?.annotations ?? {}
    : nativeStringMap(metadata.annotations, "metadata.annotations");
  const secure = body.secure === undefined ? {} : asRecord(body.secure);
  if (!secure) {
    throw new DataSourceStoreError(400, "BadRequest", "secure must be an object", { field: "secure" });
  }
  const secureJsonData: Record<string, string> = {};
  const removeSecureJsonData: string[] = [];
  for (const [key, rawValue] of Object.entries(secure)) {
    const value = asRecord(rawValue);
    if (!value) {
      throw new DataSourceStoreError(400, "BadRequest", `secure.${key} must be an object`, { field: `secure.${key}` });
    }
    for (const field of Object.keys(value)) {
      if (!["name", "create", "remove"].includes(field)) {
        throw new DataSourceStoreError(400, "BadRequest", `secure.${key}.${field} is not supported`, { field: `secure.${key}.${field}` });
      }
    }
    if (value.name !== undefined && value.name !== nativeSecureValueName(name, key)) {
      throw new DataSourceStoreError(400, "BadRequest", `secure.${key}.name is invalid`, { field: `secure.${key}.name` });
    }
    if (value.create !== undefined) {
      if (typeof value.create !== "string") {
        throw new DataSourceStoreError(400, "BadRequest", `secure.${key}.create must be a string`, { field: `secure.${key}.create` });
      }
      if (value.create.length > 0) {
        secureJsonData[key] = value.create;
      }
    }
    if (value.remove !== undefined && typeof value.remove !== "boolean") {
      throw new DataSourceStoreError(400, "BadRequest", `secure.${key}.remove must be a boolean`, { field: `secure.${key}.remove` });
    }
    if (value.remove === true) {
      if (secureJsonData[key] !== undefined) {
        throw new DataSourceStoreError(400, "BadRequest", `secure.${key} cannot be created and removed in one request`, { field: `secure.${key}` });
      }
      removeSecureJsonData.push(key);
    }
  }

  const readOnly = spec.readOnly;
  if (readOnly !== undefined && typeof readOnly !== "boolean") {
    throw new DataSourceStoreError(400, "BadRequest", "spec.readOnly must be a boolean", { field: "spec.readOnly" });
  }
  for (const field of ["access", "url", "user", "database", "basicAuthUser"] as const) {
    if (spec[field] !== undefined && typeof spec[field] !== "string") {
      throw new DataSourceStoreError(400, "BadRequest", `spec.${field} must be a string`, { field: `spec.${field}` });
    }
  }
  for (const field of ["basicAuth", "withCredentials"] as const) {
    if (spec[field] !== undefined && typeof spec[field] !== "boolean") {
      throw new DataSourceStoreError(400, "BadRequest", `spec.${field} must be a boolean`, { field: `spec.${field}` });
    }
  }
  if (spec.isDefault !== undefined && typeof spec.isDefault !== "boolean") {
    throw new DataSourceStoreError(400, "BadRequest", "spec.isDefault must be a boolean", { field: "spec.isDefault" });
  }
  if (metadata.resourceVersion !== undefined &&
      (typeof metadata.resourceVersion !== "string" || !/^\d+$/.test(metadata.resourceVersion))) {
    throw new DataSourceStoreError(400, "BadRequest", "metadata.resourceVersion must be a decimal string", { field: "metadata.resourceVersion" });
  }
  return {
    uid: name,
    name: spec.title,
    type: pluginId,
    access: typeof spec.access === "string" ? spec.access : existing?.access ?? "proxy",
    url: typeof spec.url === "string" ? spec.url : existing?.url ?? "",
    user: typeof spec.user === "string" ? spec.user : existing?.user ?? "",
    database: typeof spec.database === "string" ? spec.database : existing?.database ?? "",
    basicAuth: typeof spec.basicAuth === "boolean" ? spec.basicAuth : existing?.basicAuth ?? false,
    basicAuthUser: typeof spec.basicAuthUser === "string" ? spec.basicAuthUser : existing?.basicAuthUser ?? "",
    withCredentials: typeof spec.withCredentials === "boolean" ? spec.withCredentials : existing?.withCredentials ?? false,
    readOnly: readOnly ?? existing?.readOnly ?? false,
    isDefault: spec.isDefault === true || labels.default === "true",
    jsonData: spec.jsonData ?? existing?.jsonData ?? {},
    secureJsonData,
    removeSecureJsonData,
    labels,
    annotations,
    ...(metadata.resourceVersion === undefined ? {} : { version: Number(metadata.resourceVersion) }),
  };
}

function nativePluginQueryBody(value: unknown, uid: string, type: string, internalId: number): unknown {
  const body = asRecord(value);
  if (!body || !Array.isArray(body.queries)) {
    return value;
  }
  const queries = body.queries.map((queryValue) => {
    const query = asRecord(queryValue);
    if (!query) {
      return queryValue;
    }
    const dataSource = asRecord(query.datasource);
    const queryUid = typeof dataSource?.uid === "string"
      ? dataSource.uid
      : typeof query.datasource === "string" ? query.datasource : undefined;
    if (queryUid && queryUid !== uid) {
      throw new DataSourceStoreError(400, "BadRequest", "Every query must use the data source named in the request path");
    }
    if (query.datasourceId !== undefined && Number(query.datasourceId) !== internalId) {
      throw new DataSourceStoreError(400, "BadRequest", "Every query must use the data source named in the request path");
    }
    return { ...query, datasource: { type, uid } };
  });
  return { ...body, queries };
}

function requestBody(value: unknown): DataSourceInput {
  const body = asRecord(value);
  if (!body) {
    throw new TypeError("The request body must be an object");
  }
  // Only provisioning can mark a data source read-only. Grafana ignores the field here, because a client that
  // echoes it back would otherwise lock itself out of editing or deleting the data source.
  const { readOnly: _readOnly, ...input } = body;
  return input as unknown as DataSourceInput;
}

function writeResponse(reply: FastifyReply, dataSource: DataSourceRecord, message: string) {
  return reply.send({ message, id: dataSource.id, name: dataSource.name, datasource: dataSourceResponse(dataSource) });
}

const RELATIVE_TIME_UNITS_MS: ReadonlyMap<string, number> = new Map([
  ["ms", 1],
  ["s", 1_000],
  ["m", 60_000],
  ["h", 3_600_000],
  ["d", 86_400_000],
  ["w", 604_800_000],
]);

function addTimeUnits(date: Date, amount: number, unit: string): void {
  if (unit !== "M" && unit !== "y") {
    date.setTime(date.getTime() + amount * RELATIVE_TIME_UNITS_MS.get(unit)!);
    return;
  }
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + amount * (unit === "y" ? 12 : 1));
  // One month before March 31 is the last day of February.
  date.setUTCDate(Math.min(day, new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate()));
}

function startOfTimeUnit(date: Date, unit: string): void {
  switch (unit) {
    case "s": date.setUTCMilliseconds(0); return;
    case "m": date.setUTCSeconds(0, 0); return;
    case "h": date.setUTCMinutes(0, 0, 0); return;
  }
  date.setUTCHours(0, 0, 0, 0);
  switch (unit) {
    case "w": date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7); return;
    case "M": date.setUTCDate(1); return;
    case "y": date.setUTCMonth(0, 1); return;
  }
}

/**
 * Reads Grafana's relative times, such as `now-5m`, `now-1M`, and `now-1d/d`, in UTC. Rounding goes to the
 * start of the unit, or to its last millisecond with `roundUp`, which is how Grafana reads the end of a range.
 */
function parseRelativeTime(source: string, now: number, roundUp: boolean): number | null {
  if (!/^now(?:[+-]\d{1,9}(?:ms|[smhdwMy])|\/[smhdwMy]){0,20}$/.test(source)) {
    return null;
  }
  const date = new Date(now);
  for (const [, operator, digits, unit] of source.matchAll(/([+\-/])(\d*)(ms|[smhdwMy])/g)) {
    if (operator !== "/") {
      addTimeUnits(date, operator === "-" ? -Number(digits) : Number(digits), unit!);
      continue;
    }
    startOfTimeUnit(date, unit!);
    if (roundUp) {
      addTimeUnits(date, 1, unit!);
      date.setTime(date.getTime() - 1);
    }
  }
  return Number.isNaN(date.getTime()) ? null : date.getTime();
}

function parseTime(value: unknown, field: "from" | "to", now: number): number {
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return value;
  }
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(`${field} must be a time in milliseconds, an ISO date, or a relative time such as now-5m`);
  }
  const source = value.trim();
  if (/^-?\d+$/.test(source)) {
    const epoch = Number(source);
    if (Number.isSafeInteger(epoch)) {
      return epoch;
    }
  }
  const relative = parseRelativeTime(source, now, field === "to");
  if (relative !== null) {
    return relative;
  }
  const timestamp = Date.parse(source);
  if (Number.isFinite(timestamp)) {
    return timestamp;
  }
  throw new TypeError(`${field} must be a time in milliseconds, an ISO date, or a relative time such as now-5m`);
}

function queryNumber(value: unknown, field: string, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${field} must be a positive integer`);
  }
  return value;
}

function parseQuery(value: unknown, from: unknown, to: unknown, now: number, useLocalTimeRange: boolean): DataSourceQuery & { dataSourceUid?: string; dataSourceId?: number } {
  const source = asRecord(value);
  if (!source) {
    throw new TypeError("Each query must be an object");
  }
  const rawDataSource = source.datasource;
  const dataSource = asRecord(rawDataSource);
  const dataSourceUid = typeof dataSource?.uid === "string"
    ? dataSource.uid
    : typeof rawDataSource === "string" ? rawDataSource : undefined;
  const dataSourceType = dataSource?.type;
  if (dataSourceType !== undefined && (typeof dataSourceType !== "string" || !dataSourceType.trim())) {
    throw new TypeError("datasource.type must be a non-empty string");
  }
  const rawDataSourceId = source.datasourceId;
  const dataSourceId = rawDataSourceId === undefined ? undefined : Number(rawDataSourceId);
  if (dataSourceId !== undefined && (!Number.isSafeInteger(dataSourceId) || dataSourceId <= 0)) {
    throw new TypeError("datasourceId must be a positive integer");
  }
  if (!dataSourceUid && dataSourceId === undefined) {
    throw new TypeError("Query does not contain a valid data source identifier");
  }

  const refId = source.refId === undefined ? "A" : source.refId;
  if (typeof refId !== "string" || !refId.trim()) {
    throw new TypeError("refId must be a non-empty string");
  }
  const queryType = source.queryType === undefined ? "" : source.queryType;
  if (typeof queryType !== "string") {
    throw new TypeError("queryType must be a string");
  }
  const timeRange = useLocalTimeRange && source.timeRange !== undefined ? asRecord(source.timeRange) : null;
  if (useLocalTimeRange && source.timeRange !== undefined && !timeRange) {
    throw new TypeError("timeRange must be an object with from and to fields");
  }
  const queryFrom = timeRange ? timeRange.from : from;
  const queryTo = timeRange ? timeRange.to : to;
  const rangeStart = parseTime(queryFrom, "from", now);
  const rangeEnd = parseTime(queryTo, "to", now);
  if (rangeStart > rangeEnd) {
    throw new TypeError("from must be earlier than or equal to to");
  }
  const model = { ...source };
  delete model.timeRange;

  return {
    refId: refId.trim(),
    queryType,
    maxDataPoints: queryNumber(source.maxDataPoints, "maxDataPoints", 100),
    intervalMs: queryNumber(source.intervalMs, "intervalMs", 1_000),
    from: rangeStart,
    to: rangeEnd,
    model,
    ...(dataSourceUid ? { dataSourceUid } : {}),
    ...(typeof dataSourceType === "string" ? { dataSourceType } : {}),
    ...(dataSourceId !== undefined ? { dataSourceId } : {}),
  };
}

function normalizedFrames(frames: DataFrame[], refId: string): DataFrame[] {
  if (!Array.isArray(frames)) {
    throw new TypeError("A query executor must return a frames array");
  }
  return frames.map((frame) => {
    if (!frame || !frame.schema || !Array.isArray(frame.schema.fields) || !frame.data || !Array.isArray(frame.data.values)) {
      throw new TypeError("A query executor returned an invalid data frame");
    }
    if (frame.data.values.length !== frame.schema.fields.length || frame.data.values.some((column) => !Array.isArray(column))) {
      throw new TypeError("A data frame must provide one value column for each field");
    }
    const rowCount = frame.data.values[0]?.length;
    if (rowCount !== undefined && frame.data.values.some((column) => column.length !== rowCount)) {
      throw new TypeError("Data frame value columns must have matching lengths");
    }
    return { ...frame, schema: { ...frame.schema, refId } };
  });
}

function queryResult(result: DataSourceQueryExecutionResult, refId: string) {
  return {
    frames: normalizedFrames(result.frames, refId),
    ...(result.error ? { error: result.error } : {}),
    ...(result.errorSource ? { errorSource: result.errorSource } : {}),
    ...(result.status !== undefined ? { status: result.status } : {}),
  };
}

interface SQLSchemaColumn {
  name: string;
  mysqlType: string;
  nullable: boolean;
  dataFrameFieldType: string;
}

interface SQLSchemaInfo {
  columns?: SQLSchemaColumn[];
  sampleRows?: unknown[][];
  error?: string;
}

function fieldFrameType(field: DataFrameField): string {
  if (field.typeInfo?.frame) {
    return field.typeInfo.frame;
  }
  switch (field.type) {
    case "time": return "time.Time";
    case "number": return "float64";
    case "boolean": return "bool";
    case "enum": return "enum";
    case "json": return "json.RawMessage";
    default: return "string";
  }
}

function sqlColumn(field: DataFrameField, name: string): SQLSchemaColumn {
  const rawFrameType = fieldFrameType(field);
  const nullable = field.typeInfo?.nullable ?? rawFrameType.startsWith("*");
  const frameType = rawFrameType.replace(/^\*/, "");
  const mysqlTypes: Record<string, string> = {
    int8: "TINYINT",
    uint8: "TINYINT UNSIGNED",
    int16: "SMALLINT",
    uint16: "SMALLINT UNSIGNED",
    int32: "INT",
    uint32: "INT UNSIGNED",
    int64: "BIGINT",
    uint64: "BIGINT UNSIGNED",
    float32: "FLOAT",
    float64: "DOUBLE",
    string: "TEXT",
    bool: "BOOLEAN",
    "time.Time": "TIMESTAMP",
    enum: "TEXT",
    "json.RawMessage": "JSON",
  };
  return {
    name,
    mysqlType: mysqlTypes[frameType] ?? "JSON",
    nullable,
    dataFrameFieldType: nullable ? `*${frameType}` : frameType,
  };
}

function uniqueSQLColumnNames(fields: DataFrameField[]): string[] {
  const names = new Set(fields.map((field) => field.name.toLowerCase()));
  const seen = new Set<string>();
  return fields.map((field) => {
    const normalized = field.name.toLowerCase();
    let name = field.name;
    if (seen.has(normalized)) {
      let suffix = 2;
      while (names.has(`${field.name}_${suffix}`.toLowerCase())) {
        suffix += 1;
      }
      name = `${field.name}_${suffix}`;
      names.add(name.toLowerCase());
    }
    seen.add(name.toLowerCase());
    return name;
  });
}

function sampleFieldValue(field: DataFrameField, value: unknown): unknown {
  if (value === undefined) {
    return null;
  }
  if (field.type === "time" && typeof value === "number") {
    try {
      return new Date(value).toISOString();
    } catch {
      return null;
    }
  }
  if (field.type === "enum" && typeof value === "number") {
    const typeConfig = asRecord(field.config?.typeConfig);
    const enumConfig = asRecord(typeConfig?.enum);
    const text = enumConfig?.text;
    if (Number.isInteger(value)) {
      return Array.isArray(text) && typeof text[value] === "string" ? text[value] : String(value);
    }
  }
  return value;
}

function sqlSchemaFromFrame(frame: DataFrame): SQLSchemaInfo {
  const names = uniqueSQLColumnNames(frame.schema.fields);
  const columns = frame.schema.fields.map((field, index) => sqlColumn(field, names[index] ?? field.name));
  const rowCount = Math.min(3, frame.data.values[0]?.length ?? 0);
  const sampleRows = Array.from({ length: rowCount }, (_unused, rowIndex) =>
    frame.schema.fields.map((field, fieldIndex) => sampleFieldValue(field, frame.data.values[fieldIndex]?.[rowIndex])),
  );
  return { columns, sampleRows };
}

function failedQueryResult(error: unknown): DataSourceQueryExecutionResult {
  return {
    frames: [],
    error: error instanceof Error ? error.message : "Data-source query failed",
    errorSource: "plugin",
    status: 500,
  };
}

function redactSecureValues(message: string, secureJsonData: Record<string, string>): string {
  let redacted = message;
  for (const secret of Object.values(secureJsonData)) {
    if (secret) {
      redacted = redacted.split(secret).join("[redacted]");
    }
  }
  return redacted;
}

function apiQueryResponseStatus(results: Array<{ refId: string; result: DataSourceQueryExecutionResult }>): number {
  const ordered = [...results].sort((left, right) => left.refId.localeCompare(right.refId));
  let downstreamStatus: number | undefined;
  for (const { result } of ordered) {
    if (!result.error) {
      continue;
    }
    if (result.errorSource === "downstream") {
      downstreamStatus ??= result.status;
      continue;
    }
    return result.status && result.status >= 400 && result.status < 600 ? result.status : 400;
  }
  return downstreamStatus && downstreamStatus >= 400 && downstreamStatus < 500 ? downstreamStatus : downstreamStatus ? 400 : 200;
}

async function executeQueries(
  parsedQueries: PlannedDataSourceQuery[],
  store: DataSourceStore,
  signal: AbortSignal,
): Promise<Array<{ refId: string; result: DataSourceQueryExecutionResult }>> {
  const output = new Array<{ refId: string; result: DataSourceQueryExecutionResult }>(parsedQueries.length);
  let nextIndex = 0;
  const workerCount = Math.min(parsedQueries.length, 8);
  const worker = async (): Promise<void> => {
    while (!signal.aborted) {
      const index = nextIndex;
      nextIndex += 1;
      const item = parsedQueries[index];
      if (!item) {
        return;
      }
      let secureJsonData: Record<string, string> = {};
      try {
        secureJsonData = store.decryptedSecureJsonData(item.dataSource.uid, item.dataSource.organizationId, item.dataSource.type);
        const result = await item.executor.execute({
          dataSource: item.dataSource,
          query: item.query,
          secureJsonData,
          signal,
        });
        if (!result || typeof result !== "object") {
          throw new TypeError("A query executor must return a query result");
        }
        if (result.error !== undefined && typeof result.error !== "string") {
          throw new TypeError("A query executor error must be a string");
        }
        if (result.errorSource !== undefined && typeof result.errorSource !== "string") {
          throw new TypeError("A query executor error source must be a string");
        }
        if (result.status !== undefined && (!Number.isSafeInteger(result.status) || result.status < 100 || result.status > 599)) {
          throw new TypeError("A query executor status must be an HTTP status code");
        }
        output[index] = {
          refId: item.query.refId,
          result: result.error ? { ...result, error: redactSecureValues(result.error, secureJsonData) } : result,
        };
      } catch (error) {
        output[index] = {
          refId: item.query.refId,
          result: {
            frames: [],
            error: redactSecureValues(error instanceof Error ? error.message : "Data-source query failed", secureJsonData),
            errorSource: "plugin",
            status: error instanceof DataSourceStoreError ? error.statusCode : 500,
          },
        };
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return output;
}

async function handleDataSourceQueries(
  bodyValue: unknown,
  reply: FastifyReply,
  store: DataSourceStore,
  queryExecutors: DataSourceQueryRegistry,
  organizationId: number,
  options: {
    useLocalTimeRange: boolean;
    includeTypeMeta?: boolean;
    strictTopLevel?: boolean;
    sqlSchemas?: boolean;
    responseApiVersion?: string;
    identity?: AuthenticatedIdentity;
    teams?: TeamStore | undefined;
  },
) {
  const body = asRecord(bodyValue);
  if (!body) {
    return reply.code(400).send({ message: "The request body must be an object" });
  }
  if (options.strictTopLevel) {
    const allowedFields = new Set(["$schema", "debug", "from", "queries", "to"]);
    const unknownField = Object.keys(body).find((field) => !allowedFields.has(field));
    if (unknownField) {
      return reply.code(400).send({ message: `Unknown query request field ${unknownField}` });
    }
    if (body.debug !== undefined && typeof body.debug !== "boolean") {
      return reply.code(400).send({ message: "debug must be a boolean" });
    }
    if (body.$schema !== undefined && typeof body.$schema !== "string") {
      return reply.code(400).send({ message: "$schema must be a string" });
    }
  }
  if (!Array.isArray(body.queries) || body.queries.length === 0) {
    return reply.code(400).send({ message: "No queries found" });
  }

  let queries: Array<DataSourceQuery & { dataSourceUid?: string; dataSourceId?: number }>;
  try {
    const now = Date.now();
    queries = body.queries.map((query) => parseQuery(query, body.from, body.to, now, options.useLocalTimeRange));
    const refIds = new Set<string>();
    for (const query of queries) {
      if (refIds.has(query.refId)) {
        throw new TypeError(`Duplicate refId ${query.refId}`);
      }
      refIds.add(query.refId);
    }
  } catch (error) {
    return reply.code(400).send({ message: error instanceof Error ? error.message : "Invalid query request" });
  }

  const planned: PlannedDataSourceQuery[] = [];
  for (const query of queries) {
    const dataSource = query.dataSourceUid
      ? store.getByUidAndType(query.dataSourceUid, organizationId, query.dataSourceType)
      : store.getById(query.dataSourceId ?? 0, organizationId);
    if (!dataSource) {
      return reply.code(404).send({ message: "Data source not found" });
    }
    if (options.identity && !dataSourceAccessAllowed(store, options.teams, options.identity, dataSource, "query")) {
      return options.includeTypeMeta
        ? resourceStatus(reply, 403, "Forbidden", "Access denied")
        : forbidden(reply);
    }
    const executor = queryExecutors.get(dataSource.type);
    if (!executor) {
      return reply.code(404).send({ message: `Query executor for data-source type ${dataSource.type} was not found` });
    }
    planned.push({ dataSource, executor, query });
  }

  const controller = new AbortController();
  const cancel = () => controller.abort();
  reply.raw.once("close", cancel);
  const completed = await executeQueries(planned, store, controller.signal)
    .finally(() => reply.raw.off("close", cancel));
  if (controller.signal.aborted) return reply;
  const results: Record<string, ReturnType<typeof queryResult>> = Object.create(null) as Record<string, ReturnType<typeof queryResult>>;
  const normalized: Array<{ refId: string; result: DataSourceQueryExecutionResult }> = [];
  for (const item of completed) {
    let result = item.result;
    try {
      results[item.refId] = queryResult(result, item.refId);
    } catch (error) {
      result = failedQueryResult(error);
      results[item.refId] = queryResult(result, item.refId);
    }
    normalized.push({ refId: item.refId, result });
  }
  if (options.sqlSchemas) {
    const sqlSchemas: Record<string, SQLSchemaInfo> = Object.create(null) as Record<string, SQLSchemaInfo>;
    for (const item of normalized) {
      if (item.result.error) {
        sqlSchemas[item.refId] = { error: item.result.error };
        continue;
      }
      const frames = results[item.refId]?.frames;
      if (!frames || frames.length === 0) {
        sqlSchemas[item.refId] = { error: "no data" };
        continue;
      }
      sqlSchemas[item.refId] = sqlSchemaFromFrame(frames[0]!);
    }
    return reply.code(200).send({
      apiVersion: "datasource.grafana.app/v0alpha1",
      kind: "QueryResponseSQLSchemas",
      sqlSchemas,
    });
  }
  const statusCode = options.includeTypeMeta ? apiQueryResponseStatus(normalized) : normalized.some((item) => item.result.error) ? 400 : 200;
  return reply.code(statusCode).send({
    ...(options.includeTypeMeta ? { apiVersion: options.responseApiVersion ?? "datasource.grafana.app/v0alpha1", kind: "QueryDataResponse" } : {}),
    results,
  });
}

function validatedDataSourceHealthResult(value: unknown): DataSourceHealthCheckResult {
  const result = asRecord(value);
  if (!result || typeof result.status !== "string" || !result.status || typeof result.message !== "string") {
    throw new TypeError("A health checker must return a status and message");
  }
  if (result.details !== undefined && !asRecord(result.details)) {
    throw new TypeError("A health checker details value must be an object");
  }
  return {
    status: result.status,
    message: result.message,
    ...(result.details !== undefined ? { details: result.details as Record<string, unknown> } : {}),
  };
}

async function handleDataSourceHealthCheck(
  dataSourceUid: string,
  reply: FastifyReply,
  store: DataSourceStore,
  healthCheckers: DataSourceHealthRegistry,
  organizationId: number,
  responseApiVersion?: string,
  dataSourceType?: string,
): Promise<FastifyReply> {
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(dataSourceUid)) {
    return reply.code(400).send({ message: "UID is invalid" });
  }
  const dataSource = store.getByUidAndType(dataSourceUid, organizationId, dataSourceType);
  if (!dataSource) {
    return reply.code(404).send({ message: "Data source not found" });
  }
  const checker = healthCheckers.get(dataSource.type);
  if (!checker) {
    return reply.code(500).send({ message: `Health checks are not implemented for data-source type ${dataSource.type}` });
  }
  let secureJsonData: Record<string, string> = {};
  try {
    secureJsonData = store.decryptedSecureJsonData(dataSource.uid, organizationId, dataSource.type);
    const result = validatedDataSourceHealthResult(await checker.check({ dataSource, secureJsonData }));
    return reply.code(result.status === "OK" ? 200 : 400).send({
      ...(responseApiVersion ? { apiVersion: responseApiVersion, kind: "HealthCheckResult" } : {}),
      ...(responseApiVersion ? { code: result.status === "OK" ? 1 : result.status === "ERROR" ? 2 : 0 } : {}),
      status: result.status,
      message: result.message,
      ...(result.details ? { details: result.details } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Data-source health check failed";
    return reply.code(500).send({ message: redactSecureValues(message, secureJsonData) });
  }
}

function sanitizedResourceRequestHeaders(headers: FastifyRequest["headers"]): Record<string, string | string[] | undefined> {
  const excluded = new Set([
    "authorization",
    "connection",
    "content-length",
    "cookie",
    "host",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
  ]);
  const result: Record<string, string | string[] | undefined> = {};
  for (const [name, value] of Object.entries(headers)) {
    const normalized = name.toLowerCase();
    if (!excluded.has(normalized) && !normalized.startsWith("x-forwarded-")) {
      result[normalized] = value;
    }
  }
  return result;
}

function validatedDataSourceResourceResponse(value: unknown): DataSourceResourceResponse {
  const result = asRecord(value);
  if (!result) {
    throw new TypeError("A resource handler must return a response object");
  }
  if (result.status !== undefined && (!Number.isSafeInteger(result.status) || (result.status as number) < 100 || (result.status as number) > 599)) {
    throw new TypeError("A resource handler status must be an HTTP status code");
  }
  const headers = result.headers === undefined ? undefined : asRecord(result.headers);
  if (result.headers !== undefined && !headers) {
    throw new TypeError("A resource handler headers value must be an object");
  }
  if (headers && Object.entries(headers).some(([_name, headerValue]) =>
    typeof headerValue !== "string" && (!Array.isArray(headerValue) || headerValue.some((item) => typeof item !== "string")))) {
    throw new TypeError("Resource response header values must be strings");
  }
  return {
    ...(result.status !== undefined ? { status: result.status as number } : {}),
    ...(headers ? { headers: headers as Record<string, string | string[]> } : {}),
    ...(Object.hasOwn(result, "body") ? { body: result.body } : {}),
  };
}

async function handleDataSourceResourceRequest(
  request: FastifyRequest<{ Params: DataSourceParams; Querystring: unknown; Body: unknown }>,
  reply: FastifyReply,
  store: DataSourceStore,
  resourceHandlers: DataSourceResourceRegistry,
  organizationId: number,
  dataSourceType?: string,
  stripDataSourceType = false,
): Promise<FastifyReply> {
  const dataSourceUid = request.params.uid ?? request.params.name ?? "";
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(dataSourceUid)) {
    return reply.code(400).send({ message: "UID is invalid" });
  }
  const dataSource = store.getByUidAndType(dataSourceUid, organizationId, dataSourceType);
  if (!dataSource) {
    return reply.code(404).send({ message: "Data source not found" });
  }
  const handler = resourceHandlers.get(dataSource.type);
  if (!handler) {
    return reply.code(500).send({ message: `Resource calls are not implemented for data-source type ${dataSource.type}` });
  }
  let secureJsonData: Record<string, string> = {};
  try {
    secureJsonData = store.decryptedSecureJsonData(dataSource.uid, organizationId, dataSource.type);
    const query = { ...(asRecord(request.query) ?? {}) };
    if (stripDataSourceType) delete query.ds_type;
    const result = validatedDataSourceResourceResponse(await handler.call({
      dataSource,
      method: request.method,
      path: wildcardPath(request),
      query,
      headers: sanitizedResourceRequestHeaders(request.headers),
      body: request.body,
      secureJsonData,
    }));
    for (const [name, value] of Object.entries(result.headers ?? {})) {
      if (name.toLowerCase() !== "set-cookie") {
        reply.header(name, value);
      }
    }
    isolateUpstreamResponse(reply);
    return reply.code(result.status ?? 200).send(result.body);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Data-source resource request failed";
    return reply.code(500).send({ message: redactSecureValues(message, secureJsonData) });
  }
}

/**
 * Returns the still-encoded part of a request path that the route's `*` matched. The decoded parameter
 * cannot be used to build another URL, because decoding turns `%2F` into a separator and `%252e` into `%2e`.
 */
function rawWildcardPath(request: FastifyRequest): string {
  const route = request.routeOptions.url ?? "";
  if (!route.endsWith("/*")) {
    return "";
  }
  const path = (request.raw.url ?? request.url).split(/[?#]/, 1)[0] ?? "";
  return path.split("/").slice(route.split("/").length - 1).join("/");
}

/** Whether a path could climb out of its parent once an upstream server has decoded it, however many times. */
function hasTraversalSegment(encodedPath: string): boolean {
  let path = encodedPath;
  while (true) {
    // URL parsers drop tabs and line breaks, so `.<tab>.` means `..` to them.
    if (/[\\\0\t\r\n]/.test(path) || path.split("/").some((segment) => segment === "." || segment === "..")) {
      return true;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(path);
    } catch {
      return false;
    }
    if (decoded === path) {
      return false;
    }
    path = decoded;
  }
}

function dataSourceProxyTarget(
  baseUrl: string,
  encodedPath: string,
  incomingUrl: string,
  stripDataSourceType = false,
): { url: URL; path: string } {
  if (hasTraversalSegment(encodedPath)) {
    throw new TypeError("The proxy path is invalid");
  }
  const target = new URL(baseUrl);
  if ((target.protocol !== "http:" && target.protocol !== "https:") || !target.hostname || target.username || target.password) {
    throw new TypeError("The data-source URL must be an HTTP or HTTPS URL without embedded credentials");
  }
  const basePath = target.pathname.replace(/\/+$/, "");
  const proxyPath = encodedPath.replace(/^\/+/, "");
  target.pathname = proxyPath ? `${basePath}/${proxyPath}` : basePath || "/";
  if (proxyPath && !target.pathname.startsWith(`${basePath}/`)) {
    throw new TypeError("The proxy path is invalid");
  }
  const path = decodeURIComponent(target.pathname.slice(basePath.length));
  const incoming = new URL(incomingUrl, "http://grafana.local");
  for (const [name, value] of incoming.searchParams) {
    if (stripDataSourceType && name === "ds_type") continue;
    target.searchParams.append(name, value);
  }
  return { url: target, path };
}

function dataSourceProxyRequestHeaders(
  request: FastifyRequest,
  dataSource: DataSourceRecord,
  secureJsonData: Record<string, string>,
): Headers {
  const excluded = new Set([
    "authorization",
    "connection",
    "content-length",
    "cookie",
    "host",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "x-ds-authorization",
  ]);
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    const normalized = name.toLowerCase();
    if (excluded.has(normalized) || normalized.startsWith("x-forwarded-") || normalized.startsWith("x-grafana-")) {
      continue;
    }
    if (typeof value === "string") {
      headers.set(normalized, value);
    } else if (Array.isArray(value)) {
      headers.set(normalized, value.join(", "));
    }
  }
  if (dataSource.basicAuth) {
    const credentials = Buffer.from(`${dataSource.basicAuthUser}:${secureJsonData.basicAuthPassword ?? ""}`, "utf8").toString("base64");
    headers.set("authorization", `Basic ${credentials}`);
  }
  const dataSourceAuthorization = request.headers["x-ds-authorization"];
  if (typeof dataSourceAuthorization === "string" && dataSourceAuthorization.trim()) {
    headers.set("authorization", dataSourceAuthorization);
  }
  return headers;
}

function dataSourceProxyResponseHeaders(headers: Headers): Record<string, string> {
  const excluded = new Set([
    "connection",
    "content-encoding",
    "content-length",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "set-cookie",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
  ]);
  const result: Record<string, string> = {};
  for (const [name, value] of headers) {
    if (!excluded.has(name.toLowerCase())) {
      result[name] = value;
    }
  }
  return result;
}

/** Responses from a data source must not be able to run scripts or change cookies in Grafana's own origin. */
function isolateUpstreamResponse(reply: FastifyReply): void {
  reply.header("content-security-policy", "sandbox");
  reply.header("x-content-type-options", "nosniff");
}

function dataSourceProxyRequestBody(request: FastifyRequest): BodyInit | undefined {
  return Buffer.isBuffer(request.body) && request.body.byteLength > 0 ? new Uint8Array(request.body) : undefined;
}

/**
 * Registers proxy routes that forward request bodies byte for byte. Clients send formats this server
 * does not parse, such as form-encoded PromQL and newline-delimited Elasticsearch searches.
 */
function registerProxyRoutes(app: FastifyInstance, register: (proxyApp: FastifyInstance) => void): void {
  app.register(async (proxyApp) => {
    proxyApp.removeAllContentTypeParsers();
    proxyApp.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) => done(null, body));
    register(proxyApp);
  });
}

async function handleDataSourceProxyRequest(
  request: FastifyRequest<{ Params: DataSourceParams }>,
  reply: FastifyReply,
  store: DataSourceStore,
  proxyRegistry: DataSourceProxyRegistry,
  organizationId: number,
  dataSourceType?: string,
  stripDataSourceType = false,
): Promise<FastifyReply> {
  const dataSourceUid = request.params.uid ?? request.params.name ?? "";
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(dataSourceUid)) {
    return reply.code(400).send({ message: "UID is invalid" });
  }
  const dataSource = store.getByUidAndType(dataSourceUid, organizationId, dataSourceType);
  if (!dataSource) {
    return reply.code(404).send({ message: "Data source not found" });
  }
  let target: { url: URL; path: string };
  try {
    target = dataSourceProxyTarget(dataSource.url, rawWildcardPath(request), request.raw.url ?? request.url, stripDataSourceType);
  } catch (error) {
    return reply.code(400).send({ message: error instanceof Error ? error.message : "The data-source URL is invalid" });
  }
  if (!proxyRegistry.allows(dataSource.type, request.method, target.path)) {
    return reply.code(403).send({ message: "The request method is not allowed for this data-source route" });
  }

  const body = dataSourceProxyRequestBody(request);
  if ((request.method === "GET" || request.method === "HEAD") && body !== undefined) {
    return reply.code(400).send({ message: `${request.method} proxy requests cannot include a body` });
  }
  let secureJsonData: Record<string, string>;
  try {
    secureJsonData = store.decryptedSecureJsonData(dataSource.uid, organizationId, dataSource.type);
  } catch {
    return reply.code(500).send({ message: "Unable to load data-source credentials" });
  }

  // The timeout covers the wait for a response, not the time a long response takes to stream.
  const cancellation = new AbortController();
  const timeout = setTimeout(
    () => cancellation.abort(new DOMException("The data source did not respond in time", "TimeoutError")),
    DATA_SOURCE_PROXY_TIMEOUT_MS,
  );
  reply.raw.once("close", () => cancellation.abort());
  try {
    const upstream = await fetch(target.url, {
      method: request.method,
      headers: dataSourceProxyRequestHeaders(request, dataSource, secureJsonData),
      ...(body !== undefined ? { body } : {}),
      redirect: "manual",
      signal: cancellation.signal,
    });
    if (upstream.status === 401) {
      void upstream.body?.cancel().catch(() => undefined);
      return reply.code(400).send({ message: "Authentication to data source failed" });
    }
    reply.headers(dataSourceProxyResponseHeaders(upstream.headers));
    isolateUpstreamResponse(reply);
    return reply.code(upstream.status).send(upstream.body ? Readable.fromWeb(upstream.body as WebReadableStream) : undefined);
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return reply.code(timedOut ? 504 : 502).send({ message: timedOut ? "The data-source request timed out" : "Failed to reach the data source" });
  } finally {
    clearTimeout(timeout);
  }
}

export function registerDataSourceRoutes(
  app: FastifyInstance,
  store: DataSourceStore,
  users: UserStore,
  authentication: AuthenticationService,
  config: GrafanaConfig,
  queryExecutors: DataSourceQueryRegistry,
  healthCheckers: DataSourceHealthRegistry,
  resourceHandlers: DataSourceResourceRegistry,
  proxyRegistry: DataSourceProxyRegistry,
  pluginRegistry: DataSourcePluginRegistry,
  teams?: TeamStore,
  serviceAccounts?: ServiceAccountStore,
  quotas?: LegacyQuotaService,
): void {
  for (const pluginId of pluginRegistry.list()) {
    registerDataSourcePluginRoutes(
      app,
      pluginId,
      store,
      authentication,
      users,
      teams,
      config,
      queryExecutors,
      healthCheckers,
      resourceHandlers,
      proxyRegistry,
      pluginRegistry,
    );
  }

  const dataSourcePermissionTarget = (
    request: FastifyRequest<{ Params: DataSourceParams }>,
    organizationId: number,
  ): { dataSource: DataSourceRecord | null; ambiguous: boolean } => {
    const matches = store.listByUid(request.params.uid ?? "", organizationId);
    const dataSourceType = requestedDataSourceType(request);
    if (!dataSourceType && matches.length > 1) return { dataSource: null, ambiguous: true };
    return {
      dataSource: dataSourceType ? matches.find((source) => source.type === dataSourceType) ?? null : matches[0] ?? null,
      ambiguous: false,
    };
  };

  app.get<{ Params: DataSourceParams }>("/api/access-control/datasources/:uid", async (request, reply) => {
    const access = await dataSourceAccess(request, reply, authentication, users, config, "read");
    if (!access) return reply;
    const target = dataSourcePermissionTarget(request, access.organizationId);
    if (target.ambiguous) return reply.code(400).send({ message: "ds_type is required when a data-source UID is shared" });
    const dataSource = target.dataSource;
    if (!dataSource) return reply.code(404).send({ message: "Data source not found" });
    if (!requireDataSourceAccess(reply, store, teams, access.identity, dataSource, "permissionsRead")) return reply;
    return reply.send(store.listAccessGrants(dataSource.uid, access.organizationId, dataSource.type)
      .filter((grant) => grant.permission !== "")
      .map((grant) => dataSourcePermissionRow(grant, users, teams, serviceAccounts)));
  });

  const updateDataSourcePermission = async (
    request: FastifyRequest<{ Params: DataSourceParams; Body: unknown }>,
    reply: FastifyReply,
    subject: DataSourceAccessSubject,
  ) => {
    const access = await dataSourceAccess(request, reply, authentication, users, config, "read");
    if (!access) return reply;
    const target = dataSourcePermissionTarget(request, access.organizationId);
    if (target.ambiguous) return reply.code(400).send({ message: "ds_type is required when a data-source UID is shared" });
    const dataSource = target.dataSource;
    if (!dataSource) return reply.code(404).send({ message: "Data source not found" });
    if (!requireDataSourceAccess(reply, store, teams, access.identity, dataSource, "permissionsWrite")) return reply;
    const body = asRecord(request.body);
    if (!body || typeof body.permission !== "string" || !["", "Query", "Edit", "Admin"].includes(body.permission)) {
      return reply.code(400).send({ message: "permission must be Query, Edit, Admin, or an empty string" });
    }
    try {
      let resolvedSubject = subject;
      if (subject.subjectKind === "user" && !users.listOrganizationUsers(access.organizationId).some((user) => user.id === subject.subjectId)) {
        if (serviceAccounts?.getById(subject.subjectId, access.organizationId)) {
          resolvedSubject = { subjectKind: "serviceAccount", subjectId: subject.subjectId };
        } else {
          return reply.code(400).send({ message: `User ${subject.subjectId} does not belong to organization ${access.organizationId}` });
        }
      }
      if (resolvedSubject.subjectKind === "serviceAccount" && !serviceAccounts?.getById(resolvedSubject.subjectId, access.organizationId)) {
        return reply.code(400).send({ message: `Service account ${resolvedSubject.subjectId} was not found in organization ${access.organizationId}` });
      }
      if (resolvedSubject.subjectKind === "team" && !teams?.getTeamById(access.organizationId, resolvedSubject.subjectId)) {
        return reply.code(400).send({ message: `Team ${resolvedSubject.subjectId} was not found in organization ${access.organizationId}` });
      }
      const permission = body.permission as DataSourcePermission | "";
      if (permission === "" && resolvedSubject.subjectKind !== "role") {
        store.deleteAccessGrant(dataSource.uid, access.organizationId, resolvedSubject, dataSource.type);
        return reply.send({ message: "Permission removed" });
      }
      store.setAccessGrant(dataSource.uid, access.organizationId, { ...resolvedSubject, permission }, true, dataSource.type);
      return reply.send({ message: permission ? "Permission updated" : "Permission removed" });
    } catch (error) {
      return dataSourceError(reply, error);
    }
  };

  app.post<{ Params: DataSourceParams; Body: unknown }>("/api/access-control/datasources/:uid/users/:id", (request, reply) => {
    const id = request.params.id ?? "";
    if (!/^[1-9][0-9]*$/.test(id) || !Number.isSafeInteger(Number(id))) {
      return reply.code(400).send({ message: "User ID is invalid" });
    }
    return updateDataSourcePermission(request, reply, { subjectKind: "user", subjectId: Number(id) });
  });

  app.post<{ Params: DataSourceParams; Body: unknown }>("/api/access-control/datasources/:uid/serviceAccounts/:id", (request, reply) => {
    const id = request.params.id ?? "";
    if (!/^[1-9][0-9]*$/.test(id) || !Number.isSafeInteger(Number(id))) {
      return reply.code(400).send({ message: "Service account ID is invalid" });
    }
    return updateDataSourcePermission(request, reply, { subjectKind: "serviceAccount", subjectId: Number(id) });
  });

  app.post<{ Params: DataSourceParams; Body: unknown }>("/api/access-control/datasources/:uid/teams/:id", (request, reply) => {
    const id = request.params.id ?? "";
    if (!/^[1-9][0-9]*$/.test(id) || !Number.isSafeInteger(Number(id))) {
      return reply.code(400).send({ message: "Team ID is invalid" });
    }
    return updateDataSourcePermission(request, reply, { subjectKind: "team", subjectId: Number(id) });
  });

  app.post<{ Params: DataSourceParams; Body: unknown }>("/api/access-control/datasources/:uid/builtInRoles/:builtInRoleName", (request, reply) => {
    const role = request.params.builtInRoleName;
    if (role !== "Admin" && role !== "Editor" && role !== "Viewer") {
      return reply.code(400).send({ message: "builtInRoleName must be Admin, Editor, or Viewer" });
    }
    return updateDataSourcePermission(request, reply, { subjectKind: "role", subjectId: role });
  });

  app.get("/api/datasources", async (request, reply) => {
    const access = await dataSourceAccess(request, reply, authentication, users, config, "read");
    if (!access) {
      return reply;
    }
    return reply.send(store.list(access.organizationId)
      .filter((dataSource) => dataSourceAccessAllowed(store, teams, access.identity, dataSource, "read"))
      .map(dataSourceResponse));
  });

  app.get<{ Params: DataSourceParams }>("/api/datasources/uid/:uid", async (request, reply) => {
    const access = await dataSourceAccess(request, reply, authentication, users, config, "read");
    if (!access) {
      return reply;
    }
    const dataSource = store.getByUidAndType(request.params.uid ?? "", access.organizationId, requestedDataSourceType(request));
    if (!dataSource) {
      return reply.code(404).send({ message: "Data source not found" });
    }
    if (!requireDataSourceAccess(reply, store, teams, access.identity, dataSource, "read")) return reply;
    return reply.send(dataSourceResponse(dataSource));
  });

  app.get<{ Params: DataSourceParams }>("/api/datasources/name/:name", async (request, reply) => {
    const access = await dataSourceAccess(request, reply, authentication, users, config, "read");
    if (!access) {
      return reply;
    }
    const dataSource = store.getByName(request.params.name ?? "", access.organizationId);
    if (!dataSource) {
      return reply.code(404).send({ message: "Data source not found" });
    }
    if (!requireDataSourceAccess(reply, store, teams, access.identity, dataSource, "read")) return reply;
    return reply.send(dataSourceResponse(dataSource));
  });

  app.get<{ Params: DataSourceParams }>("/api/datasources/id/:name", async (request, reply) => {
    const access = await dataSourceAccess(request, reply, authentication, users, config, "read");
    if (!access) {
      return reply;
    }
    const dataSource = store.getByName(request.params.name ?? "", access.organizationId);
    if (!dataSource) {
      return reply.code(404).send({ message: "Data source not found" });
    }
    if (!requireDataSourceAccess(reply, store, teams, access.identity, dataSource, "read")) return reply;
    return reply.send({ id: dataSource.id });
  });

  app.post<{ Body: Record<string, unknown> }>("/api/ds/query", async (request, reply) => {
    const access = await dataSourceAccess(request, reply, authentication, users, config, "read");
    if (!access) {
      return reply;
    }
    return handleDataSourceQueries(
      request.body,
      reply,
      store,
      queryExecutors,
      access.organizationId,
      { useLocalTimeRange: request.headers["x-query-v2"] === "true", identity: access.identity, teams },
    );
  });

  app.all<{ Params: DataSourceParams }>("/api/datasources/uid/:uid/health", async (request, reply) => {
    const access = await dataSourceAccess(request, reply, authentication, users, config, "read");
    if (!access) {
      return reply;
    }
    const uid = request.params.uid ?? "";
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(uid)) return reply.code(400).send({ message: "UID is invalid" });
    const dataSource = store.getByUidAndType(uid, access.organizationId, requestedDataSourceType(request));
    if (!dataSource) return reply.code(404).send({ message: "Data source not found" });
    if (!requireDataSourceAccess(reply, store, teams, access.identity, dataSource, "query")) return reply;
    return handleDataSourceHealthCheck(request.params.uid ?? "", reply, store, healthCheckers, access.organizationId, undefined, dataSource.type);
  });

  const dataSourceProxyRequest = async (request: FastifyRequest<{ Params: DataSourceParams }>, reply: FastifyReply) => {
    const access = await dataSourceAccess(request, reply, authentication, users, config, "read");
    if (!access) {
      return reply;
    }
    const uid = request.params.uid ?? "";
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(uid)) return reply.code(400).send({ message: "UID is invalid" });
    const dataSource = store.getByUidAndType(uid, access.organizationId, requestedDataSourceType(request));
    if (!dataSource) return reply.code(404).send({ message: "Data source not found" });
    if (!requireDataSourceAccess(reply, store, teams, access.identity, dataSource, "query")) return reply;
    return handleDataSourceProxyRequest(request, reply, store, proxyRegistry, access.organizationId, dataSource.type, true);
  };
  registerProxyRoutes(app, (proxyApp) => {
    proxyApp.all<{ Params: DataSourceParams }>("/api/datasources/proxy/uid/:uid", dataSourceProxyRequest);
    proxyApp.all<{ Params: DataSourceParams }>("/api/datasources/proxy/uid/:uid/*", dataSourceProxyRequest);
  });

  const dataSourceResourceRequest = async (
    request: FastifyRequest<{ Params: DataSourceParams; Querystring: Record<string, unknown>; Body: unknown }>,
    reply: FastifyReply,
  ) => {
    const access = await dataSourceAccess(request, reply, authentication, users, config, "read");
    if (!access) {
      return reply;
    }
    const uid = request.params.uid ?? "";
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(uid)) return reply.code(400).send({ message: "UID is invalid" });
    const dataSource = store.getByUidAndType(uid, access.organizationId, requestedDataSourceType(request));
    if (!dataSource) return reply.code(404).send({ message: "Data source not found" });
    if (!requireDataSourceAccess(reply, store, teams, access.identity, dataSource, "query")) return reply;
    return handleDataSourceResourceRequest(request, reply, store, resourceHandlers, access.organizationId, dataSource.type, true);
  };
  app.all<{ Params: DataSourceParams; Querystring: Record<string, unknown>; Body: unknown }>(
    "/api/datasources/uid/:uid/resources",
    { config: { keepRepeatedQueryParameters: true } },
    dataSourceResourceRequest,
  );
  app.all<{ Params: DataSourceParams; Querystring: Record<string, unknown>; Body: unknown }>(
    "/api/datasources/uid/:uid/resources/*",
    { config: { keepRepeatedQueryParameters: true } },
    dataSourceResourceRequest,
  );

  const dataSourceDiscovery = async (_request: FastifyRequest, reply: FastifyReply) => reply.send({
    apiVersion: "v1",
    kind: "APIResourceList",
    groupVersion: "datasource.grafana.app/v0alpha1",
    resources: [{
      name: "connections",
      singularName: "connection",
      namespaced: true,
      kind: "DataSourceConnection",
      verbs: ["list"],
      shortNames: [],
    }],
  });
  app.get("/apis/datasource.grafana.app/v0alpha1", dataSourceDiscovery);

  app.post<{ Params: DataSourceNamespaceParams; Body: Record<string, unknown> }>(
    "/apis/datasource.grafana.app/v0alpha1/namespaces/:namespace/query",
    async (request, reply) => {
      const access = await dataSourceNamespaceAccess(request, reply, authentication, users, config);
      if (!access) {
        return reply;
      }
      return handleDataSourceQueries(
        request.body,
        reply,
        store,
        queryExecutors,
        access.organizationId,
        { useLocalTimeRange: true, includeTypeMeta: true, strictTopLevel: true, identity: access.identity, teams },
      );
    },
  );

  app.post<{ Params: DataSourceNamespaceParams; Body: Record<string, unknown> }>(
    "/apis/datasource.grafana.app/v0alpha1/namespaces/:namespace/query/sqlschemas",
    async (request, reply) => {
      const access = await dataSourceNamespaceAccess(request, reply, authentication, users, config);
      if (!access) {
        return reply;
      }
      return handleDataSourceQueries(
        request.body,
        reply,
        store,
        queryExecutors,
        access.organizationId,
        { useLocalTimeRange: true, includeTypeMeta: true, strictTopLevel: true, sqlSchemas: true, identity: access.identity, teams },
      );
    },
  );

  app.get<{ Params: DataSourceNamespaceParams; Querystring: DataSourceConnectionQueryParams }>(
    "/apis/datasource.grafana.app/v0alpha1/namespaces/:namespace/connections",
    async (request, reply) => {
      const access = await dataSourceNamespaceAccess(request, reply, authentication, users, config);
      if (!access) {
        return reply;
      }
      const name = request.query.name ?? "";
      if (name.length > 255) {
        return reply.code(400).send({ message: "name must be a data-source UID of at most 255 characters" });
      }
      let limit: number;
      let offset: number;
      try {
        limit = parseConnectionLimit(request.query.limit);
        offset = decodeConnectionContinueToken(request.query.continue);
      } catch (error) {
        return reply.code(400).send({ message: error instanceof Error ? error.message : "Invalid connection list request" });
      }

      const connections = store.list(access.organizationId)
        .filter((dataSource) => !name || dataSource.uid === name)
        .filter((dataSource) => dataSourceAccessAllowed(store, teams, access.identity, dataSource, "read"));
      const items = connections.slice(offset, offset + limit).map((dataSource) => ({
        title: dataSource.name,
        name: dataSource.uid,
        group: dataSourceApiGroup(dataSource.type),
        plugin: dataSource.type,
        ...(dataSource.isDefault ? { labels: { default: "true" } } : {}),
      }));
      const hasMore = offset + items.length < connections.length;
      return reply.send({
        apiVersion: "datasource.grafana.app/v0alpha1",
        kind: "DataSourceConnectionList",
        metadata: hasMore ? {
          continue: encodeConnectionContinueToken(offset + items.length),
        } : {},
        items,
      });
    },
  );

  app.post<{ Body: Record<string, unknown> }>("/api/datasources", async (request, reply) => {
    const access = await dataSourceAccess(request, reply, authentication, users, config, "create");
    if (!access) {
      return reply;
    }
    try {
      quotas?.assertOrganizationQuotaAvailable(access.organizationId, "data_source");
      const dataSource = store.create(access.organizationId, requestBody(request.body));
      return writeResponse(reply, dataSource, "Datasource added");
    } catch (error) {
      return dataSourceError(reply, error);
    }
  });

  app.put<{ Params: DataSourceParams; Body: Record<string, unknown> }>("/api/datasources/uid/:uid", async (request, reply) => {
    const access = await dataSourceAccess(request, reply, authentication, users, config, "read");
    if (!access) {
      return reply;
    }
    const body = asRecord(request.body);
    const requestType = requestedDataSourceType(request) ?? (typeof body?.type === "string" ? body.type : undefined);
    const existing = store.getByUidAndType(request.params.uid ?? "", access.organizationId, requestType);
    if (!existing) return reply.code(404).send({ message: "Data source not found" });
    if (!requireDataSourceAccess(reply, store, teams, access.identity, existing, "write")) return reply;
    try {
      const dataSource = store.update(request.params.uid ?? "", access.organizationId, requestBody(request.body), undefined, existing.type);
      return writeResponse(reply, dataSource, "Datasource updated");
    } catch (error) {
      return dataSourceError(reply, error);
    }
  });

  app.delete<{ Params: DataSourceParams }>("/api/datasources/uid/:uid", async (request, reply) => {
    const access = await dataSourceAccess(request, reply, authentication, users, config, "read");
    if (!access) {
      return reply;
    }
    const existing = store.getByUidAndType(request.params.uid ?? "", access.organizationId, requestedDataSourceType(request));
    if (!existing) return reply.code(404).send({ message: "Data source not found" });
    if (!requireDataSourceAccess(reply, store, teams, access.identity, existing, "delete")) return reply;
    try {
      const dataSource = store.delete(request.params.uid ?? "", access.organizationId, existing.type);
      return reply.send({ message: "Data source deleted", id: dataSource.id });
    } catch (error) {
      return dataSourceError(reply, error);
    }
  });

  app.delete<{ Params: DataSourceParams }>("/api/datasources/name/:datasourceName", async (request, reply) => {
    const access = await dataSourceAccess(request, reply, authentication, users, config, "read");
    if (!access) {
      return reply;
    }
    try {
      const dataSource = store.getByName(request.params.datasourceName ?? "", access.organizationId);
      if (!dataSource) {
        return reply.code(404).send({ message: "Data source not found" });
      }
      if (!requireDataSourceAccess(reply, store, teams, access.identity, dataSource, "delete")) return reply;
      const deleted = store.delete(dataSource.uid, access.organizationId, dataSource.type);
      return reply.send({ message: "Data source deleted", id: deleted.id });
    } catch (error) {
      return dataSourceError(reply, error);
    }
  });
}
