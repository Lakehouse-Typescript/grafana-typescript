import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import type { GrafanaConfig } from "../config.js";
import type { AuthenticatedIdentity, AuthenticationService } from "../identity/authentication.js";
import type { TeamStore } from "../identity/team-store.js";
import type { UserStore } from "../identity/user-store.js";
import { effectiveResourcePermission, permissionAllows } from "./permissions.js";
import {
  ResourceStore,
  ResourceStoreError,
  type ApiResource,
  type ResourceDefinition,
} from "./resource-store.js";

const group = "dashboard.grafana.app";
const version = "v0alpha1";
const resource = "snapshots";
const kind = "Snapshot";

const dashboardDefinition: ResourceDefinition = {
  group,
  version: "v2",
  resource: "dashboards",
  kind: "Dashboard",
};

const folderDefinition: ResourceDefinition = {
  group: "folder.grafana.app",
  version: "v1",
  resource: "folders",
  kind: "Folder",
};

export const snapshotDefinition: ResourceDefinition = {
  group,
  version,
  resource,
  kind,
  maxNameLength: 64,
  namePattern: /^[A-Za-z0-9_-]{1,64}$/,
  selectableFields: ["metadata.name", "spec.title", "spec.external"],
  searchableFields: { title: "spec.title" },
  defaultSearchField: "title",
  validateSpec: validateSnapshotSpec,
  presentSpec: (storedSpec) => {
    const { dashboard: _dashboard, deleteKey: _deleteKey, externalDeleteUrl: _externalDeleteUrl, ...visible } = storedSpec;
    return visible;
  },
};

interface SnapshotParams {
  namespace: string;
  name?: string;
  deleteKey?: string;
  key?: string;
}

interface SnapshotQuery {
  limit?: string;
  continue?: string;
  labelSelector?: string;
  fieldSelector?: string;
  query?: string;
}

interface SnapshotCommand {
  name?: unknown;
  dashboard?: unknown;
  expires?: unknown;
  external?: unknown;
}

interface SnapshotCreateResult {
  key: string;
  deleteKey: string;
  url: string;
  deleteUrl: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function invalid(field: string, message: string): never {
  throw new ResourceStoreError(422, "Invalid", message, { field });
}

function validateSnapshotSpec(spec: Record<string, unknown>): void {
  const allowed = new Set([
    "title", "expires", "external", "externalUrl", "externalDeleteUrl", "originalUrl", "timestamp", "deleteKey", "dashboard",
  ]);
  for (const field of Object.keys(spec)) {
    if (!allowed.has(field)) {
      invalid(`spec.${field}`, `spec.${field} is not supported`);
    }
  }
  if (spec.title !== undefined && typeof spec.title !== "string") {
    invalid("spec.title", "spec.title must be a string");
  }
  if (spec.expires !== undefined && (!Number.isSafeInteger(spec.expires) || (spec.expires as number) < 0)) {
    invalid("spec.expires", "spec.expires must be a non-negative safe integer timestamp in milliseconds");
  }
  for (const field of ["external", "externalUrl", "externalDeleteUrl", "originalUrl", "timestamp", "deleteKey"] as const) {
    if (spec[field] !== undefined && typeof spec[field] !== (field === "external" ? "boolean" : "string")) {
      invalid(`spec.${field}`, `spec.${field} has an invalid value`);
    }
  }
  if (spec.dashboard !== undefined && !asRecord(spec.dashboard)) {
    invalid("spec.dashboard", "spec.dashboard must be an object");
  }
}

function errorResponse(reply: FastifyReply, error: unknown) {
  if (error instanceof ResourceStoreError) {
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
  return reply.code(500).send({
    kind: "Status",
    apiVersion: "v1",
    metadata: {},
    status: "Failure",
    reason: "InternalError",
    code: 500,
    message: "The snapshot request could not be completed",
  });
}

function unauthorized(reply: FastifyReply, config: GrafanaConfig) {
  if (config.auth.basicAuthEnabled) {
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

function forbidden(reply: FastifyReply, message = "The authenticated user does not have access to this resource") {
  return reply.code(403).send({
    kind: "Status",
    apiVersion: "v1",
    metadata: {},
    status: "Failure",
    reason: "Forbidden",
    code: 403,
    message,
  });
}

function notFound(reply: FastifyReply, name: string) {
  return errorResponse(reply, new ResourceStoreError(404, "NotFound", `Snapshot ${name} was not found`, { name }));
}

function isAdmin(identity: AuthenticatedIdentity): boolean {
  return identity.user.serverAdmin || identity.user.organizationRole === "Admin";
}

function isWriter(identity: AuthenticatedIdentity): boolean {
  return isAdmin(identity) || identity.user.organizationRole === "Editor";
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

function namespaceForOrganization(organizationId: number): string {
  return organizationId === 1 ? "default" : `org-${organizationId}`;
}

function allOrganizationNamespaces(users: UserStore): string[] {
  const namespaces: string[] = [];
  const pageSize = 1_000;
  for (let page = 0; ; page += 1) {
    const result = users.listOrganizations({ perPage: pageSize, page });
    namespaces.push(...result.organizations.map(({ id }) => namespaceForOrganization(id)));
    if (result.organizations.length < pageSize || namespaces.length >= result.totalCount) {
      return namespaces;
    }
  }
}

function snapshotEnabled(config: GrafanaConfig): boolean {
  return config.snapshots?.enabled ?? true;
}

function nativeApiEnabled(config: GrafanaConfig): boolean {
  return config.snapshots?.kubernetesApiEnabled ?? false;
}

function publicMode(config: GrafanaConfig): boolean {
  return config.snapshots?.publicMode ?? false;
}

async function authenticateRequest(
  request: FastifyRequest,
  authentication: AuthenticationService,
  config: GrafanaConfig,
): Promise<AuthenticatedIdentity | null> {
  const token = request.cookies?.[config.auth.loginCookieName];
  return authentication.authenticate(request.headers.authorization, token || undefined);
}

function authorizeNativeApi(reply: FastifyReply, config: GrafanaConfig): boolean {
  if (!nativeApiEnabled(config)) {
    forbidden(reply, "kubernetes snapshots feature is not enabled");
    return false;
  }
  if (!snapshotEnabled(config)) {
    forbidden(reply, "Dashboard Snapshots are disabled");
    return false;
  }
  return true;
}

function authorizeNamespace(
  reply: FastifyReply,
  identity: AuthenticatedIdentity,
  users: UserStore,
  namespace: string,
  requireCallerNamespace = false,
): boolean {
  const organizationId = namespaceOrganizationId(namespace);
  if (!organizationId || !users.hasOrganization(organizationId)) {
    errorResponse(reply, new ResourceStoreError(404, "NotFound", `Organization namespace ${namespace} was not found`, {
      namespace,
    }));
    return false;
  }
  if (requireCallerNamespace && organizationId !== identity.user.organizationId) {
    forbidden(reply, "Snapshot namespace must match the authenticated user's organization");
    return false;
  }
  if (organizationId !== identity.user.organizationId && !identity.user.serverAdmin) {
    forbidden(reply);
    return false;
  }
  if (identity.method === "service-account" && identity.user.organizationRole === "None") {
    forbidden(reply);
    return false;
  }
  return true;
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

function snapshotOwner(resourceValue: ApiResource): string {
  return resourceValue.metadata.annotations["grafana.com/createdBy"] ?? "";
}

function snapshotVisibleTo(resourceValue: ApiResource, identity: AuthenticatedIdentity): boolean {
  return isAdmin(identity) || snapshotOwner(resourceValue) === identity.user.uid;
}

function snapshotIsExpired(storedSpec: Record<string, unknown>): boolean {
  return typeof storedSpec.expires === "number" && storedSpec.expires > 0 && storedSpec.expires <= Date.now();
}

function getSnapshot(
  store: ResourceStore,
  namespace: string,
  name: string,
): { resource: ApiResource; storedSpec: Record<string, unknown> } | null {
  const snapshot = store.getWithStoredSpec(snapshotDefinition, namespace, name);
  if (!snapshot) {
    return null;
  }
  if (snapshotIsExpired(snapshot.storedSpec)) {
    store.delete(snapshotDefinition, namespace, name);
    return null;
  }
  return snapshot;
}

function canWriteDashboard(
  store: ResourceStore,
  teams: TeamStore | undefined,
  identity: AuthenticatedIdentity,
  namespace: string,
  dashboardUID: string,
): boolean {
  if (!store.get(dashboardDefinition, namespace, dashboardUID)) {
    return true;
  }
  return permissionAllows(
    effectiveResourcePermission(store, teams, identity, dashboardDefinition, folderDefinition, namespace, dashboardUID),
    "write",
  );
}

function canDeleteSnapshot(
  store: ResourceStore,
  teams: TeamStore | undefined,
  identity: AuthenticatedIdentity,
  snapshot: { resource: ApiResource; storedSpec: Record<string, unknown> },
): boolean {
  if (!isWriter(identity)) {
    return false;
  }
  if (isAdmin(identity) || snapshotOwner(snapshot.resource) === identity.user.uid) {
    return true;
  }
  const dashboard = asRecord(snapshot.storedSpec.dashboard);
  const dashboardUID = typeof dashboard?.uid === "string" ? dashboard.uid : "";
  return !dashboardUID || canWriteDashboard(
    store,
    teams,
    identity,
    snapshot.resource.metadata.namespace,
    dashboardUID,
  );
}

function nativeSnapshotObject(
  snapshot: { resource: ApiResource; storedSpec: Record<string, unknown> },
): Record<string, unknown> {
  const dashboard = asRecord(snapshot.storedSpec.dashboard);
  const blobs = dashboard ? {
    dashboard: {
      uid: `snapshot-dashboard-${snapshot.resource.metadata.uid}`,
      size: Buffer.byteLength(JSON.stringify(dashboard), "utf8"),
      hash: createHash("sha256").update(JSON.stringify(dashboard)).digest("hex"),
      contentType: "application/json",
    },
  } : {};
  return { ...snapshot.resource, blobs };
}

function dashboardResource(namespace: string, dashboard: Record<string, unknown>): Record<string, unknown> {
  return {
    apiVersion: `${group}/${version}`,
    kind: "Dashboard",
    metadata: { namespace },
    spec: dashboard,
  };
}

function absoluteURL(request: FastifyRequest, config: GrafanaConfig, route: string): string {
  const root = config.rootUrl?.replace(/\/+$/, "") || `${request.protocol}://${request.headers.host || "localhost"}`;
  return `${root}${route.startsWith("/") ? route : `/${route}`}`;
}

function snapshotCreateBody(
  bodyValue: unknown,
  identity: AuthenticatedIdentity | null,
  namespace: string,
  store: ResourceStore,
  teams: TeamStore | undefined,
  config: GrafanaConfig,
  request: FastifyRequest,
): SnapshotCreateResult {
  const body = asRecord(bodyValue) as SnapshotCommand | null;
  if (!body) {
    throw new ResourceStoreError(400, "BadRequest", "bad request data");
  }
  const dashboard = asRecord(body.dashboard);
  if (!dashboard) {
    throw new ResourceStoreError(400, "BadRequest", "dashboard data is required");
  }
  if (body.name !== undefined && typeof body.name !== "string") {
    throw new ResourceStoreError(400, "BadRequest", "name must be a string");
  }
  if (body.expires !== undefined && (!Number.isSafeInteger(body.expires) || (body.expires as number) < 0)) {
    throw new ResourceStoreError(400, "BadRequest", "expires must be a non-negative number of seconds");
  }
  if (body.external !== undefined && typeof body.external !== "boolean") {
    throw new ResourceStoreError(400, "BadRequest", "external must be a boolean");
  }
  if (body.external === true) {
    throw new ResourceStoreError(403, "Forbidden", "External dashboard creation is disabled");
  }
  const expiresSeconds = typeof body.expires === "number" ? body.expires : 0;
  if (expiresSeconds > Math.floor(Number.MAX_SAFE_INTEGER / 1_000)) {
    throw new ResourceStoreError(400, "BadRequest", "expires exceeds the supported range");
  }
  const uid = typeof dashboard.uid === "string" ? dashboard.uid : "";
  const isPublic = publicMode(config);
  if (!isPublic) {
    if (!identity || !isWriter(identity)) {
      throw new ResourceStoreError(403, "Forbidden", "The authenticated user cannot create snapshots");
    }
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(uid)) {
      throw new ResourceStoreError(400, "BadRequest", "dashboard UID is required");
    }
    if (!store.get(dashboardDefinition, namespace, uid)) {
      throw new ResourceStoreError(400, "BadRequest", `dashboard with UID ${JSON.stringify(uid)} not found`);
    }
    if (!permissionAllows(
      effectiveResourcePermission(store, teams, identity, dashboardDefinition, folderDefinition, namespace, uid),
      "read",
    )) {
      throw new ResourceStoreError(403, "Forbidden", "access denied to source dashboard");
    }
  }

  const createdAt = new Date();
  const snapshotKey = randomBytes(24).toString("base64url");
  const deleteKey = randomBytes(24).toString("base64url");
  const dashboardData = structuredClone(dashboard);
  if (uid && !isPublic) {
    const snapshot = asRecord(dashboardData.snapshot) ?? {};
    dashboardData.snapshot = { ...snapshot, originalUrl: `/d/${uid}` };
  }
  const title = typeof body.name === "string" && body.name ? body.name : "Unnamed snapshot";
  const expires = expiresSeconds > 0 ? createdAt.getTime() + expiresSeconds * 1_000 : 0;
  const annotations = identity ? { "grafana.com/createdBy": identity.user.uid } : {};
  store.create(snapshotDefinition, namespace, {
    apiVersion: `${group}/${version}`,
    kind,
    metadata: { name: snapshotKey, annotations },
    spec: {
      title,
      expires,
      external: false,
      ...(uid ? { originalUrl: `/d/${uid}` } : {}),
      timestamp: createdAt.toISOString(),
      deleteKey,
      dashboard: dashboardData,
    },
  });

  return {
    key: snapshotKey,
    deleteKey,
    url: absoluteURL(request, config, `/dashboard/snapshot/${snapshotKey}`),
    deleteUrl: absoluteURL(request, config, `/api/snapshots-delete/${deleteKey}`),
  };
}

function getByDeleteKey(
  store: ResourceStore,
  namespace: string,
  deleteKey: string,
): { resource: ApiResource; storedSpec: Record<string, unknown> } | null {
  for (const item of store.list(snapshotDefinition, namespace).items) {
    const snapshot = getSnapshot(store, namespace, item.metadata.name);
    if (snapshot && snapshot.storedSpec.deleteKey === deleteKey) {
      return snapshot;
    }
  }
  return null;
}

function snapshotSharingOptions(config: GrafanaConfig): Record<string, unknown> {
  return {
    snapshotEnabled: snapshotEnabled(config),
    externalEnabled: false,
    publicMode: publicMode(config),
  };
}

function snapshotExpiredResponse(reply: FastifyReply) {
  return errorResponse(reply, new ResourceStoreError(404, "NotFound", "Dashboard snapshot not found"));
}

function matchesSnapshotTitle(title: string, query: string): boolean {
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll("%", ".*").replaceAll("_", ".");
  return new RegExp(escaped, "i").test(title);
}

function toLegacySnapshot(snapshot: { resource: ApiResource; storedSpec: Record<string, unknown> }) {
  const created = snapshot.resource.metadata.creationTimestamp;
  const expires = typeof snapshot.storedSpec.expires === "number" && snapshot.storedSpec.expires > 0
    ? new Date(snapshot.storedSpec.expires).toISOString()
    : new Date("2070-01-01T00:00:00.000Z").toISOString();
  return {
    name: typeof snapshot.storedSpec.title === "string" ? snapshot.storedSpec.title : "Unnamed snapshot",
    key: snapshot.resource.metadata.name,
    external: false,
    externalUrl: "",
    expires,
    created,
    updated: created,
  };
}

export function registerSnapshotRoutes(
  app: FastifyInstance,
  store: ResourceStore,
  authentication: AuthenticationService,
  users: UserStore,
  config: GrafanaConfig,
  teams?: TeamStore,
): void {
  const collectionPath = `/apis/${group}/${version}/namespaces/:namespace/${resource}`;
  const namedPath = `${collectionPath}/:name`;

  app.get<{ Params: SnapshotParams; Querystring: SnapshotQuery }>(collectionPath, async (request, reply) => {
    if (!authorizeNativeApi(reply, config)) {
      return reply;
    }
    const identity = await authenticateRequest(request, authentication, config);
    if (!identity) {
      return unauthorized(reply, config);
    }
    if (!authorizeNamespace(reply, identity, users, request.params.namespace)) {
      return reply;
    }
    try {
      const requestedLimit = parseLimit(request.query.limit);
      const page = store.list(snapshotDefinition, request.params.namespace, {
        limit: requestedLimit ?? 500,
        ...(request.query.continue !== undefined ? { continue: request.query.continue } : {}),
        ...(request.query.labelSelector !== undefined ? { labelSelector: request.query.labelSelector } : {}),
        ...(request.query.fieldSelector !== undefined ? { fieldSelector: request.query.fieldSelector } : {}),
        accessFilter: (item) => {
          const stored = store.getWithStoredSpec(snapshotDefinition, item.metadata.namespace, item.metadata.name);
          return Boolean(stored && !snapshotIsExpired(stored.storedSpec) && snapshotVisibleTo(item, identity));
        },
        accessScope: `${identity.user.organizationId}:${identity.method}:${identity.user.uid}:${identity.user.organizationRole}`,
      });
      return reply.send({
        apiVersion: `${group}/${version}`,
        kind: "SnapshotList",
        metadata: {
          resourceVersion: page.resourceVersion,
          ...(page.continue ? { continue: page.continue } : {}),
        },
        items: page.items.map((item) => {
          const snapshot = store.getWithStoredSpec(snapshotDefinition, item.metadata.namespace, item.metadata.name);
          return snapshot ? nativeSnapshotObject(snapshot) : nativeSnapshotObject({ resource: item, storedSpec: item.spec });
        }),
      });
    } catch (error) {
      return errorResponse(reply, error);
    }
  });

  app.post<{ Params: SnapshotParams; Body: unknown }>(`${collectionPath}/create`, async (request, reply) => {
    if (!authorizeNativeApi(reply, config)) {
      return reply;
    }
    const identity = await authenticateRequest(request, authentication, config);
    if (!identity) {
      return unauthorized(reply, config);
    }
    if (!authorizeNamespace(reply, identity, users, request.params.namespace, true)) {
      return reply;
    }
    if (!isWriter(identity)) {
      return forbidden(reply, "The authenticated user cannot create snapshots");
    }
    if (Object.hasOwn(request.query as object, "dryRun")) {
      return errorResponse(reply, new ResourceStoreError(400, "BadRequest", "dryRun is not supported for snapshot creation"));
    }
    try {
      return reply.code(200).send(snapshotCreateBody(
        request.body,
        identity,
        request.params.namespace,
        store,
        teams,
        config,
        request,
      ));
    } catch (error) {
      return errorResponse(reply, error);
    }
  });

  app.get<{ Params: SnapshotParams }>(`${collectionPath}/settings`, async (request, reply) => {
    if (!authorizeNativeApi(reply, config)) {
      return reply;
    }
    const identity = await authenticateRequest(request, authentication, config);
    if (!identity) {
      return unauthorized(reply, config);
    }
    if (!authorizeNamespace(reply, identity, users, request.params.namespace)) {
      return reply;
    }
    return reply.send(snapshotSharingOptions(config));
  });

  app.get<{ Params: SnapshotParams }>(`${namedPath}/dashboard`, async (request, reply) => {
    if (!authorizeNativeApi(reply, config)) {
      return reply;
    }
    const snapshot = getSnapshot(store, request.params.namespace, request.params.name ?? "");
    if (!snapshot) {
      return notFound(reply, request.params.name ?? "");
    }
    const dashboard = asRecord(snapshot.storedSpec.dashboard);
    if (!dashboard) {
      return errorResponse(reply, new ResourceStoreError(404, "NotFound", "Snapshot dashboard was not found"));
    }
    return reply.send(dashboardResource(request.params.namespace, dashboard));
  });

  app.get<{ Params: SnapshotParams }>(`${namedPath}/deletekey`, async (request, reply) => {
    if (!authorizeNativeApi(reply, config)) {
      return reply;
    }
    const identity = await authenticateRequest(request, authentication, config);
    if (!identity) {
      return unauthorized(reply, config);
    }
    if (!authorizeNamespace(reply, identity, users, request.params.namespace)) {
      return reply;
    }
    const snapshot = getSnapshot(store, request.params.namespace, request.params.name ?? "");
    if (!snapshot) {
      return notFound(reply, request.params.name ?? "");
    }
    if (!canDeleteSnapshot(store, teams, identity, snapshot)) {
      return forbidden(reply, "Access denied to this snapshot");
    }
    return reply.send({ ...nativeSnapshotObject(snapshot), deleteKey: snapshot.storedSpec.deleteKey });
  });

  app.delete<{ Params: SnapshotParams }>(`${collectionPath}/delete/:deleteKey`, async (request, reply) => {
    if (!authorizeNativeApi(reply, config)) {
      return reply;
    }
    const identity = await authenticateRequest(request, authentication, config);
    if (!identity) {
      return unauthorized(reply, config);
    }
    if (!authorizeNamespace(reply, identity, users, request.params.namespace, true)) {
      return reply;
    }
    const snapshot = getByDeleteKey(store, request.params.namespace, request.params.deleteKey ?? "");
    if (!snapshot || !canDeleteSnapshot(store, teams, identity, snapshot)) {
      return notFound(reply, "");
    }
    store.delete(snapshotDefinition, snapshot.resource.metadata.namespace, snapshot.resource.metadata.name);
    return reply.send({ kind: "Status", apiVersion: "v1", status: "Success", code: 200 });
  });

  app.get<{ Params: SnapshotParams }>(namedPath, async (request, reply) => {
    if (!authorizeNativeApi(reply, config)) {
      return reply;
    }
    const snapshot = getSnapshot(store, request.params.namespace, request.params.name ?? "");
    if (!snapshot) {
      return notFound(reply, request.params.name ?? "");
    }
    return reply.send(nativeSnapshotObject(snapshot));
  });

  app.get<{ Params: SnapshotParams; Querystring: SnapshotQuery }>("/api/dashboard/snapshots", async (request, reply) => {
    if (!snapshotEnabled(config)) {
      return forbidden(reply, "Dashboard Snapshots are disabled");
    }
    const identity = await authenticateRequest(request, authentication, config);
    if (!identity) {
      return unauthorized(reply, config);
    }
    if (identity.method === "service-account" && identity.user.organizationRole === "None") {
      return forbidden(reply);
    }
    try {
      const requestedLimit = parseLimit(request.query.limit);
      const limit = requestedLimit && requestedLimit > 0 ? Math.min(requestedLimit, 5_000) : 1_000;
      const namespace = namespaceForOrganization(identity.user.organizationId);
      const snapshots = store.list(snapshotDefinition, namespace).items
        .map((item) => getSnapshot(store, namespace, item.metadata.name))
        .filter((item): item is NonNullable<typeof item> => Boolean(item))
        .filter((item) => snapshotVisibleTo(item.resource, identity))
        .filter((item) => !request.query.query || matchesSnapshotTitle(
          typeof item.storedSpec.title === "string" ? item.storedSpec.title : "",
          request.query.query,
        ))
        .sort((left, right) => right.resource.metadata.creationTimestamp.localeCompare(left.resource.metadata.creationTimestamp))
        .slice(0, limit);
      return reply.send(snapshots.map(toLegacySnapshot));
    } catch (error) {
      return errorResponse(reply, error);
    }
  });

  app.post<{ Body: unknown }>("/api/snapshots", async (request, reply) => {
    if (!snapshotEnabled(config)) {
      return forbidden(reply, "Dashboard Snapshots are disabled");
    }
    const identity = await authenticateRequest(request, authentication, config);
    if (!publicMode(config) && !identity) {
      return unauthorized(reply, config);
    }
    const namespace = namespaceForOrganization(identity?.user.organizationId ?? 1);
    try {
      return reply.code(200).send(snapshotCreateBody(
        request.body,
        identity,
        namespace,
        store,
        teams,
        config,
        request,
      ));
    } catch (error) {
      return errorResponse(reply, error);
    }
  });
  app.post<{ Body: unknown }>("/api/snapshots/", async (request, reply) => {
    if (!snapshotEnabled(config)) {
      return forbidden(reply, "Dashboard Snapshots are disabled");
    }
    const identity = await authenticateRequest(request, authentication, config);
    if (!publicMode(config) && !identity) {
      return unauthorized(reply, config);
    }
    const namespace = namespaceForOrganization(identity?.user.organizationId ?? 1);
    try {
      return reply.code(200).send(snapshotCreateBody(
        request.body,
        identity,
        namespace,
        store,
        teams,
        config,
        request,
      ));
    } catch (error) {
      return errorResponse(reply, error);
    }
  });

  app.get<{ Params: { key: string } }>("/api/snapshots/:key", async (request, reply) => {
    if (!snapshotEnabled(config)) {
      return forbidden(reply, "Dashboard Snapshots are disabled");
    }
    const identity = await authenticateRequest(request, authentication, config);
    const namespace = namespaceForOrganization(identity?.user.organizationId ?? 1);
    const snapshot = getSnapshot(store, namespace, request.params.key);
    if (!snapshot) {
      return snapshotExpiredResponse(reply);
    }
    const dashboard = asRecord(snapshot.storedSpec.dashboard);
    if (!dashboard) {
      return snapshotExpiredResponse(reply);
    }
    return reply
      .header("Cache-Control", "public, max-age=3600")
      .send({
        dashboard,
        meta: {
          type: "snapshot",
          isSnapshot: true,
          created: snapshot.resource.metadata.creationTimestamp,
          expires: toLegacySnapshot(snapshot).expires,
        },
      });
  });

  app.delete<{ Params: { key: string } }>("/api/snapshots/:key", async (request, reply) => {
    if (!snapshotEnabled(config)) {
      return forbidden(reply, "Dashboard Snapshots are disabled");
    }
    const identity = await authenticateRequest(request, authentication, config);
    if (!identity && !publicMode(config)) {
      return unauthorized(reply, config);
    }
    const namespace = namespaceForOrganization(identity?.user.organizationId ?? 1);
    const snapshot = getSnapshot(store, namespace, request.params.key);
    if (!snapshot) {
      return notFound(reply, request.params.key);
    }
    if (identity && !canDeleteSnapshot(store, teams, identity, snapshot)) {
      return forbidden(reply, "Access denied to this snapshot");
    }
    store.delete(snapshotDefinition, namespace, request.params.key);
    return reply.send({
      message: "Snapshot deleted. It might take an hour before it's cleared from any CDN caches.",
      id: Number(snapshot.resource.metadata.resourceVersion),
    });
  });

  app.get<{ Params: { deleteKey: string } }>("/api/snapshots-delete/:deleteKey", async (request, reply) => {
    if (!snapshotEnabled(config)) {
      return forbidden(reply, "Dashboard Snapshots are disabled");
    }
    const identity = await authenticateRequest(request, authentication, config);
    if (!identity && !publicMode(config)) {
      return unauthorized(reply, config);
    }
    const namespaces = publicMode(config)
      ? allOrganizationNamespaces(users)
      : [namespaceForOrganization(identity?.user.organizationId ?? 1)];
    for (const namespace of namespaces) {
      const snapshot = getByDeleteKey(store, namespace, request.params.deleteKey);
      if (!snapshot) {
        continue;
      }
      if (identity && !canDeleteSnapshot(store, teams, identity, snapshot)) {
        return forbidden(reply, "Access denied to this snapshot");
      }
      store.delete(snapshotDefinition, namespace, snapshot.resource.metadata.name);
      return reply.send({ message: "Snapshot deleted. It might take an hour before it's cleared from any CDN caches." });
    }
    return notFound(reply, "");
  });

  app.get("/api/snapshot/shared-options", async (request, reply) => {
    const identity = await authenticateRequest(request, authentication, config);
    if (!identity) {
      return unauthorized(reply, config);
    }
    return reply.send(snapshotSharingOptions(config));
  });
  app.get("/api/snapshot/shared-options/", async (request, reply) => {
    const identity = await authenticateRequest(request, authentication, config);
    if (!identity) {
      return unauthorized(reply, config);
    }
    return reply.send(snapshotSharingOptions(config));
  });
}
