import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import type { GrafanaConfig } from "../config.js";
import { UserStoreError } from "../error-definitions.js";
import { AuthenticationService, type AuthenticatedIdentity } from "../identity/authentication.js";
import type { TeamStore } from "../identity/team-store.js";
import type { UserStore } from "../identity/user-store.js";
import {
  libraryPanelAlphaDefinition,
  libraryPanelDefinition,
  validateLibraryPanelResource,
} from "./library-panels.js";
import {
  createResourcePermissionResolver,
  effectiveResourcePermission,
  permissionAllows,
  type ResourcePermissionAction,
} from "./permissions.js";
import {
  ResourceStore,
  ResourceStoreError,
  type ApiResource,
  type ResourceDefinition,
} from "./resource-store.js";

interface LibraryElementParams {
  uid?: string;
  name?: string;
}

interface PanelConnection {
  dashboard: ApiResource;
  legacyDashboardId: number;
}

const createdByAnnotation = "grafana.app/createdBy";
const updatedByAnnotation = "grafana.app/updatedBy";
const updatedTimestampAnnotation = "grafana.app/updatedTimestamp";
const folderAnnotation = "grafana.app/folder";
const deprecatedInternalIDLabel = "grafana.app/deprecatedInternalID";
const folderResourceDefinition: ResourceDefinition = {
  group: "folder.grafana.app",
  version: "v1",
  resource: "folders",
  kind: "Folder",
};
const dashboardResourceDefinition: ResourceDefinition = {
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

function legacyNamespace(organizationId: number): string {
  return organizationId === 1 ? "default" : `org-${organizationId}`;
}

function legacyError(reply: FastifyReply, statusCode: number, message: string) {
  return reply.code(statusCode).send({ message });
}

function apiError(reply: FastifyReply, error: unknown) {
  if (error instanceof ResourceStoreError) {
    const status = error.reason === "AlreadyExists" || error.statusCode === 422
      ? 400
      : error.reason === "Conflict" ? 412 : error.statusCode;
    return legacyError(reply, status, error.message);
  }
  if (error instanceof UserStoreError) {
    return legacyError(reply, error.statusCode, error.message);
  }
  throw error;
}

async function authorizeLegacyLibraryPanel(
  request: FastifyRequest,
  reply: FastifyReply,
  authentication: AuthenticationService,
  users: UserStore,
  config: GrafanaConfig,
): Promise<AuthenticatedIdentity | null> {
  let identity: AuthenticatedIdentity | null;
  try {
    identity = await authentication.authenticateRequest(request);
  } catch (error) {
    apiError(reply, error);
    return null;
  }
  if (!identity) {
    if (config.auth.basicAuthEnabled) {
      reply.header("WWW-Authenticate", 'Basic realm="Grafana"');
    }
    legacyError(reply, 401, "Authentication is required");
    return null;
  }
  if (!users.hasOrganization(identity.user.organizationId)) {
    legacyError(reply, 404, `Organization ${identity.user.organizationId} was not found`);
    return null;
  }
  if (identity.method === "service-account" && identity.user.organizationRole === "None") {
    legacyError(reply, 403, "The authenticated identity does not have access to this organization");
    return null;
  }
  return identity;
}

function ensureAccess(
  reply: FastifyReply,
  store: ResourceStore,
  teams: TeamStore | undefined,
  identity: AuthenticatedIdentity,
  definition: ResourceDefinition,
  uid: string,
  action: ResourcePermissionAction,
): boolean {
  const namespace = legacyNamespace(identity.user.organizationId);
  if (permissionAllows(
    effectiveResourcePermission(store, teams, identity, definition, folderResourceDefinition, namespace, uid),
    action,
  )) {
    return true;
  }
  legacyError(reply, 403, `The authenticated identity does not have ${action} access`);
  return false;
}

/** The top level has no folder whose grants could allow a write, so the organization role decides there. */
function ensureFolderWrite(
  reply: FastifyReply,
  store: ResourceStore,
  teams: TeamStore | undefined,
  identity: AuthenticatedIdentity,
  targetFolderUid: string,
): boolean {
  if (targetFolderUid) {
    return ensureAccess(reply, store, teams, identity, folderResourceDefinition, targetFolderUid, "write");
  }
  if (identity.user.serverAdmin || identity.user.organizationRole === "Admin" || identity.user.organizationRole === "Editor") {
    return true;
  }
  legacyError(reply, 403, "The authenticated identity does not have write access");
  return false;
}

function folderUid(resource: ApiResource): string {
  const uid = resource.metadata.annotations[folderAnnotation] ?? "";
  return uid === "general" ? "" : uid;
}

function deprecatedInternalID(resource: ApiResource | null): number {
  if (!resource) return 0;
  const value = resource.metadata.labels[deprecatedInternalIDLabel];
  const id = value && /^\d+$/.test(value) ? Number(value) : 0;
  return Number.isSafeInteger(id) && id > 0 ? id : 0;
}

function folderUidFromLegacyId(store: ResourceStore, namespace: string, folderId: number): string | null {
  if (folderId === 0) {
    return "";
  }
  if (!Number.isSafeInteger(folderId) || folderId < 0) {
    return null;
  }
  const folder = store.list(folderResourceDefinition, namespace).items.find((item) => deprecatedInternalID(item) === folderId);
  return folder ? folder.metadata.name : null;
}

function resolveFolderUid(
  store: ResourceStore,
  namespace: string,
  body: Record<string, unknown>,
  previousUid?: string,
): string | null {
  if (body.folderUid !== undefined) {
    if (typeof body.folderUid !== "string") {
      throw new ResourceStoreError(400, "Invalid", "folderUid must be a string", { field: "folderUid" });
    }
    return body.folderUid === "general" ? "" : body.folderUid;
  }
  if (body.folderId !== undefined) {
    if (typeof body.folderId !== "number" || !Number.isSafeInteger(body.folderId)) {
      throw new ResourceStoreError(400, "Invalid", "folderId must be an integer", { field: "folderId" });
    }
    if (body.folderId === -1) return previousUid ?? "";
    return folderUidFromLegacyId(store, namespace, body.folderId);
  }
  return previousUid ?? "";
}

function validateFolderUid(store: ResourceStore, namespace: string, uid: string | null): void {
  if (uid && !store.get(folderResourceDefinition, namespace, uid)) {
    throw new ResourceStoreError(400, "Invalid", `Folder ${uid} was not found`, { field: "folderUid" });
  }
}

function panelFromLegacyModel(value: unknown): Record<string, unknown> {
  const panel = asRecord(value);
  if (!panel) {
    throw new ResourceStoreError(400, "Invalid", "model must be an object", { field: "model" });
  }
  const result = { ...panel };
  delete result.id;
  delete result.libraryPanel;
  return result;
}

function libraryPanelBody(
  uid: string,
  namespace: string,
  title: string,
  panel: Record<string, unknown>,
  annotations: Record<string, string>,
  labels: Record<string, string> = {},
): Record<string, unknown> {
  return {
    apiVersion: `${libraryPanelDefinition.group}/${libraryPanelDefinition.version}`,
    kind: libraryPanelDefinition.kind,
    metadata: { name: uid, namespace, annotations, labels },
    spec: { title, panel },
  };
}

function validateUid(uid: string): void {
  const validLabel = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
  if (uid.length > 40 || !uid.split(".").every((label) => validLabel.test(label))) {
    throw new ResourceStoreError(400, "Invalid", "uid must be a lowercase DNS name of at most 40 characters", {
      field: "uid",
    });
  }
}

function collectLibraryPanelUIDs(value: unknown, destination: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectLibraryPanelUIDs(item, destination);
    return;
  }
  const record = asRecord(value);
  if (!record) {
    return;
  }
  const libraryPanel = asRecord(record.libraryPanel);
  if (typeof libraryPanel?.uid === "string" && libraryPanel.uid) {
    destination.add(libraryPanel.uid);
  }
  for (const child of Object.values(record)) {
    if (child !== libraryPanel) collectLibraryPanelUIDs(child, destination);
  }
}

function dashboardConnections(store: ResourceStore, namespace: string): Map<string, PanelConnection[]> {
  const connections = new Map<string, PanelConnection[]>();
  const snapshots = store.listClassicDashboardSnapshots(namespace);
  for (const dashboard of store.list(dashboardResourceDefinition, namespace).items) {
    const refs = new Set<string>();
    collectLibraryPanelUIDs(dashboard.spec, refs);
    const snapshot = snapshots.get(dashboard.metadata.name);
    if (snapshot) collectLibraryPanelUIDs(snapshot.data, refs);
    const connection = { dashboard, legacyDashboardId: snapshot?.id ?? 0 };
    for (const uid of refs) {
      const matching = connections.get(uid) ?? [];
      matching.push(connection);
      connections.set(uid, matching);
    }
  }
  return connections;
}

export function connectedLibraryPanelUIDs(
  store: ResourceStore,
  namespace: string,
  uids: Iterable<string>,
): Set<string> {
  const candidates = new Set(uids);
  if (candidates.size === 0) {
    return candidates;
  }
  const connections = dashboardConnections(store, namespace);
  return new Set([...candidates].filter((uid) => (connections.get(uid)?.length ?? 0) > 0));
}

function legacyUser(users: UserStore, uid: string | undefined): Record<string, unknown> {
  const user = uid ? users.getProfile(uid) : null;
  if (!user) {
    return { id: 0, name: "", avatarUrl: "" };
  }
  return {
    id: user.id,
    name: user.login,
    avatarUrl: `/avatar/${createHash("md5").update(user.email.trim().toLowerCase()).digest("hex")}`,
  };
}

function legacyPanelModel(resource: ApiResource): Record<string, unknown> {
  const status = resource.status ?? {};
  const spec = libraryPanelAlphaDefinition.presentSpec?.(resource.spec, status) ?? {};
  const convertedStatus = libraryPanelAlphaDefinition.presentStatus?.(resource.spec, status) ?? {};
  const panel: Record<string, unknown> = { ...(asRecord(convertedStatus.missing) ?? {}) };
  for (const key of [
    "type", "pluginVersion", "title", "description", "options", "fieldConfig", "datasource",
    "gridPos", "transparent", "links", "targets", "id", "libraryPanel",
  ]) {
    delete panel[key];
  }
  panel.type = typeof spec.type === "string" ? spec.type : "";
  panel.title = typeof spec.panelTitle === "string" ? spec.panelTitle : "";
  panel.description = typeof spec.description === "string" ? spec.description : "";
  panel.options = asRecord(spec.options) ?? {};
  panel.fieldConfig = asRecord(spec.fieldConfig) ?? {};
  if (typeof spec.pluginVersion === "string" && spec.pluginVersion) panel.pluginVersion = spec.pluginVersion;
  if (spec.datasource !== undefined && spec.datasource !== null) panel.datasource = spec.datasource;
  const gridPos = asRecord(spec.gridPos);
  if (gridPos && !["x", "y", "w", "h"].every((key) => (gridPos[key] ?? 0) === 0)) panel.gridPos = gridPos;
  if (Array.isArray(spec.links) && spec.links.length > 0) panel.links = spec.links;
  if (Array.isArray(spec.targets) && spec.targets.length > 0) panel.targets = spec.targets;
  if (spec.transparent === true) panel.transparent = true;
  return {
    ...panel,
    id: deprecatedInternalID(resource),
    libraryPanel: {
      name: typeof spec.title === "string" ? spec.title : "",
      uid: resource.metadata.name,
    },
  };
}

function legacyElementDTO(
  store: ResourceStore,
  users: UserStore,
  namespace: string,
  organizationId: number,
  resource: ApiResource,
  connections: Map<string, PanelConnection[]>,
): Record<string, unknown> {
  const panel = asRecord(resource.spec.panel) ?? {};
  const currentFolderUid = folderUid(resource);
  const folder = currentFolderUid ? store.get(folderResourceDefinition, namespace, currentFolderUid) : null;
  const createdByUid = resource.metadata.annotations[createdByAnnotation];
  const updatedByUid = resource.metadata.annotations[updatedByAnnotation] || createdByUid;
  const updated = resource.metadata.annotations[updatedTimestampAnnotation] || resource.metadata.creationTimestamp;
  const attachedDashboards = connections.get(resource.metadata.name) ?? [];
  return {
    id: deprecatedInternalID(resource),
    orgId: organizationId,
    folderId: deprecatedInternalID(folder),
    folderUid: currentFolderUid,
    uid: resource.metadata.name,
    name: typeof resource.spec.title === "string" ? resource.spec.title : "",
    kind: 1,
    type: typeof panel.type === "string" ? panel.type : "",
    description: typeof panel.description === "string" ? panel.description : "",
    model: legacyPanelModel(resource),
    version: resource.metadata.generation,
    meta: {
      folderName: folder ? (typeof folder.spec.title === "string" ? folder.spec.title : "") : "General",
      folderUid: currentFolderUid,
      connectedDashboards: attachedDashboards.length,
      created: resource.metadata.creationTimestamp,
      updated,
      createdBy: legacyUser(users, createdByUid),
      updatedBy: legacyUser(users, updatedByUid),
    },
  };
}

function fnvConnectionId(elementId: number, uid: string, organizationId: number, created: string): number {
  let hash = 0xcbf29ce484222325n;
  const mask64 = (1n << 64n) - 1n;
  const createdSeconds = Math.floor(Date.parse(created) / 1000);
  const input = `${elementId}:${uid}:${organizationId}:${createdSeconds}`;
  for (const character of input) {
    hash = ((hash ^ BigInt(character.codePointAt(0) ?? 0)) * 0x100000001b3n) & mask64;
  }
  return Number(hash & ((1n << 52n) - 1n));
}

function connectionDTO(
  users: UserStore,
  resource: ApiResource,
  connection: PanelConnection,
  organizationId: number,
): Record<string, unknown> {
  const createdBy = legacyUser(users, resource.metadata.annotations[createdByAnnotation]);
  return {
    id: fnvConnectionId(deprecatedInternalID(resource), connection.dashboard.metadata.name, organizationId, resource.metadata.creationTimestamp),
    kind: 1,
    elementId: deprecatedInternalID(resource),
    connectionId: connection.legacyDashboardId,
    connectionUid: connection.dashboard.metadata.name,
    created: resource.metadata.creationTimestamp,
    createdBy,
  };
}

function queryString(query: Record<string, unknown>, key: string): string {
  return typeof query[key] === "string" ? query[key] as string : "";
}

function positiveQueryInt(query: Record<string, unknown>, key: string, fallback: number): number {
  const value = query[key];
  const parsed = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function folderUidFilter(
  store: ResourceStore,
  namespace: string,
  query: Record<string, unknown>,
): Set<string> | null {
  const folderUIDs = queryString(query, "folderFilterUIDs").trim();
  const folderIDs = queryString(query, "folderFilter").trim();
  if (folderUIDs && folderIDs) {
    throw new ResourceStoreError(400, "Invalid", "Cannot pass both folderFilter and folderFilterUIDs");
  }
  if (folderUIDs) {
    return new Set(folderUIDs.split(",").map((uid) => uid.trim()).map((uid) => uid === "general" ? "" : uid));
  }
  if (!folderIDs) {
    return null;
  }
  const selected = new Set<string>();
  for (const value of folderIDs.split(",")) {
    if (!/^\d+$/.test(value.trim())) {
      throw new ResourceStoreError(400, "Invalid", "folderFilter must contain integer IDs");
    }
    const uid = folderUidFromLegacyId(store, namespace, Number(value.trim()));
    if (uid !== null) selected.add(uid);
  }
  return selected;
}

function matchesSearch(resource: ApiResource, folderTitle: string, value: string): boolean {
  if (!value) return true;
  const panel = asRecord(resource.spec.panel) ?? {};
  return [resource.spec.title, panel.description, folderTitle].some((candidate) =>
    typeof candidate === "string" && candidate.toLowerCase().includes(value),
  );
}

export function registerLegacyLibraryPanelRoutes(
  app: FastifyInstance,
  store: ResourceStore,
  authentication: AuthenticationService,
  users: UserStore,
  config: GrafanaConfig,
  teams?: TeamStore,
): void {
  app.post<{ Body: unknown }>("/api/library-elements", async (request, reply) => {
    const identity = await authorizeLegacyLibraryPanel(request, reply, authentication, users, config);
    if (!identity) return reply;
    try {
      const body = asRecord(request.body);
      if (!body) throw new ResourceStoreError(400, "Invalid", "The request body must be an object");
      if (body.kind !== 1) throw new ResourceStoreError(400, "Invalid", "kind must be 1", { field: "kind" });
      const panel = panelFromLegacyModel(body.model);
      const libraryPanel = asRecord(asRecord(body.model)?.libraryPanel);
      const title = typeof body.name === "string" ? body.name : typeof libraryPanel?.name === "string" ? libraryPanel.name : "";
      if (!title.trim()) throw new ResourceStoreError(400, "Invalid", "name must be a non-empty string", { field: "name" });
      const uid = body.uid === undefined ? randomUUID().replaceAll("-", "").slice(0, 9) : body.uid;
      if (typeof uid !== "string") throw new ResourceStoreError(400, "Invalid", "uid must be a string", { field: "uid" });
      validateUid(uid);
      const namespace = legacyNamespace(identity.user.organizationId);
      const targetFolderUid = resolveFolderUid(store, namespace, body);
      if (targetFolderUid === null) throw new ResourceStoreError(400, "Invalid", "folderId could not be resolved", { field: "folderId" });
      validateFolderUid(store, namespace, targetFolderUid);
      if (!ensureFolderWrite(reply, store, teams, identity, targetFolderUid)) return reply;
      const annotations: Record<string, string> = {
        [createdByAnnotation]: identity.user.uid,
        [updatedByAnnotation]: identity.user.uid,
      };
      if (targetFolderUid) annotations[folderAnnotation] = targetFolderUid;
      const resourceBody = libraryPanelBody(uid, namespace, title, panel, annotations);
      validateLibraryPanelResource(resourceBody, libraryPanelDefinition);
      const created = store.create(libraryPanelDefinition, namespace, resourceBody);
      const connections = dashboardConnections(store, namespace);
      return reply.code(200).send({
        result: legacyElementDTO(store, users, namespace, identity.user.organizationId, created, connections),
      });
    } catch (error) {
      return apiError(reply, error);
    }
  });

  app.get("/api/library-elements", async (request, reply) => {
    const identity = await authorizeLegacyLibraryPanel(request, reply, authentication, users, config);
    if (!identity) return reply;
    try {
      const namespace = legacyNamespace(identity.user.organizationId);
      const query = asRecord(request.query) ?? {};
      const folderFilter = folderUidFilter(store, namespace, query);
      const search = queryString(query, "searchString").trim().toLowerCase();
      const types = queryString(query, "typeFilter").split(",").map((type) => type.trim()).filter(Boolean);
      const kind = queryString(query, "kind");
      const excludedUID = queryString(query, "excludeUid");
      const permissionFor = createResourcePermissionResolver(store, teams, identity, folderResourceDefinition, namespace);
      const resources = store.list(libraryPanelDefinition, namespace).items
        .filter((resource) => permissionAllows(permissionFor(libraryPanelDefinition, resource), "read"));
      const connections = dashboardConnections(store, namespace);
      const folderTitles = new Map(store.list(folderResourceDefinition, namespace).items.map((folder) =>
        [folder.metadata.name, typeof folder.spec.title === "string" ? folder.spec.title : ""]));
      const filtered = resources.filter((resource) => {
        const resourceFolder = folderUid(resource);
        const folderTitle = folderTitles.get(resourceFolder) ?? "General";
        const panel = asRecord(resource.spec.panel) ?? {};
        const panelType = typeof panel.type === "string" ? panel.type : "";
        return (kind === "" || kind === "1") &&
          resource.metadata.name !== excludedUID &&
          (!types.length || types.includes(panelType)) &&
          (!folderFilter || folderFilter.has(resourceFolder)) &&
          matchesSearch(resource, folderTitle, search);
      });
      filtered.sort((left, right) => {
        const leftName = typeof left.spec.title === "string" ? left.spec.title.toLocaleLowerCase() : "";
        const rightName = typeof right.spec.title === "string" ? right.spec.title.toLocaleLowerCase() : "";
        const compared = leftName.localeCompare(rightName) || left.metadata.name.localeCompare(right.metadata.name);
        return queryString(query, "sortDirection") === "alpha-desc" ? -compared : compared;
      });
      const page = positiveQueryInt(query, "page", 1);
      const perPage = positiveQueryInt(query, "perPage", 100);
      const offset = page - 1 > Math.floor(filtered.length / perPage) ? filtered.length : (page - 1) * perPage;
      const elements = filtered.slice(offset, offset + perPage).map((resource) =>
        legacyElementDTO(store, users, namespace, identity.user.organizationId, resource, connections),
      );
      return reply.send({ result: { totalCount: filtered.length, page, perPage, elements } });
    } catch (error) {
      return apiError(reply, error);
    }
  });

  app.get<{ Params: LibraryElementParams }>("/api/library-elements/name/:name", async (request, reply) => {
    const identity = await authorizeLegacyLibraryPanel(request, reply, authentication, users, config);
    if (!identity) return reply;
    const namespace = legacyNamespace(identity.user.organizationId);
    const permissionFor = createResourcePermissionResolver(store, teams, identity, folderResourceDefinition, namespace);
    const resources = store.list(libraryPanelDefinition, namespace).items.filter((resource) =>
      resource.spec.title === request.params.name && permissionAllows(permissionFor(libraryPanelDefinition, resource), "read"));
    if (resources.length === 0) return legacyError(reply, 404, "Library element not found");
    const connections = dashboardConnections(store, namespace);
    return reply.send({
      result: resources.map((resource) => legacyElementDTO(store, users, namespace, identity.user.organizationId, resource, connections)),
    });
  });

  const getConnections = async (request: FastifyRequest<{ Params: LibraryElementParams }>, reply: FastifyReply) => {
    const identity = await authorizeLegacyLibraryPanel(request, reply, authentication, users, config);
    if (!identity) return reply;
    const namespace = legacyNamespace(identity.user.organizationId);
    const resource = store.get(libraryPanelDefinition, namespace, request.params.uid ?? "");
    if (!resource) return legacyError(reply, 404, "Library element not found");
    if (!ensureAccess(reply, store, teams, identity, libraryPanelDefinition, resource.metadata.name, "read")) return reply;
    const connections = dashboardConnections(store, namespace).get(resource.metadata.name) ?? [];
    return reply.send({
      result: connections.map((connection) => connectionDTO(users, resource, connection, identity.user.organizationId)),
    });
  };
  app.get<{ Params: LibraryElementParams }>("/api/library-elements/:uid/connections", getConnections);

  app.get<{ Params: LibraryElementParams }>("/api/library-elements/:uid", async (request, reply) => {
    const identity = await authorizeLegacyLibraryPanel(request, reply, authentication, users, config);
    if (!identity) return reply;
    const namespace = legacyNamespace(identity.user.organizationId);
    const resource = store.get(libraryPanelDefinition, namespace, request.params.uid ?? "");
    if (!resource) return legacyError(reply, 404, "Library element not found");
    if (!ensureAccess(reply, store, teams, identity, libraryPanelDefinition, resource.metadata.name, "read")) return reply;
    const connections = dashboardConnections(store, namespace);
    return reply.send({
      result: legacyElementDTO(store, users, namespace, identity.user.organizationId, resource, connections),
    });
  });

  app.patch<{ Params: LibraryElementParams; Body: unknown }>("/api/library-elements/:uid", async (request, reply) => {
    const identity = await authorizeLegacyLibraryPanel(request, reply, authentication, users, config);
    if (!identity) return reply;
    try {
      const body = asRecord(request.body);
      if (!body) throw new ResourceStoreError(400, "Invalid", "The request body must be an object");
      if (body.kind !== 1) throw new ResourceStoreError(400, "Invalid", "kind must be 1", { field: "kind" });
      const uid = request.params.uid ?? "";
      const namespace = legacyNamespace(identity.user.organizationId);
      const existing = store.get(libraryPanelDefinition, namespace, uid);
      if (!existing) return legacyError(reply, 404, "Library element not found");
      if (!ensureAccess(reply, store, teams, identity, libraryPanelDefinition, uid, "write")) return reply;
      if (body.uid !== undefined && body.uid !== uid) {
        throw new ResourceStoreError(400, "Invalid", "changing the uid of a library element is not supported", { field: "uid" });
      }
      if (typeof body.version !== "number" || !Number.isSafeInteger(body.version) || body.version < 1) {
        return legacyError(reply, 412, "The library element version is required");
      }
      if (body.version !== existing.metadata.generation) {
        return legacyError(reply, 412, "The library element has changed");
      }
      const title = body.name === undefined
        ? (typeof existing.spec.title === "string" ? existing.spec.title : "")
        : typeof body.name === "string" ? body.name : "";
      if (!title.trim()) throw new ResourceStoreError(400, "Invalid", "name must be a non-empty string", { field: "name" });
      const panel = body.model === undefined ? (asRecord(existing.spec.panel) ?? {}) : panelFromLegacyModel(body.model);
      const currentFolderUid = folderUid(existing);
      const targetFolderUid = resolveFolderUid(store, namespace, body, currentFolderUid);
      if (targetFolderUid === null) throw new ResourceStoreError(400, "Invalid", "folderId could not be resolved", { field: "folderId" });
      validateFolderUid(store, namespace, targetFolderUid);
      if (targetFolderUid !== currentFolderUid && !ensureFolderWrite(reply, store, teams, identity, targetFolderUid)) return reply;
      const annotations = { ...existing.metadata.annotations };
      if (targetFolderUid) annotations[folderAnnotation] = targetFolderUid;
      else delete annotations[folderAnnotation];
      annotations[updatedByAnnotation] = identity.user.uid;
      annotations[updatedTimestampAnnotation] = new Date().toISOString();
      const resourceBody = libraryPanelBody(uid, namespace, title, panel, annotations, existing.metadata.labels);
      const bodyForValidation = { ...resourceBody, metadata: { ...asRecord(resourceBody.metadata), resourceVersion: existing.metadata.resourceVersion } };
      validateLibraryPanelResource(bodyForValidation, libraryPanelDefinition);
      const updated = store.replace(libraryPanelDefinition, namespace, uid, bodyForValidation).resource;
      const connections = dashboardConnections(store, namespace);
      return reply.send({
        result: legacyElementDTO(store, users, namespace, identity.user.organizationId, updated, connections),
      });
    } catch (error) {
      return apiError(reply, error);
    }
  });

  app.delete<{ Params: LibraryElementParams }>("/api/library-elements/:uid", async (request, reply) => {
    const identity = await authorizeLegacyLibraryPanel(request, reply, authentication, users, config);
    if (!identity) return reply;
    const namespace = legacyNamespace(identity.user.organizationId);
    const uid = request.params.uid ?? "";
    const resource = store.get(libraryPanelDefinition, namespace, uid);
    if (!resource) return legacyError(reply, 404, "Library element not found");
    if (!ensureAccess(reply, store, teams, identity, libraryPanelDefinition, uid, "write")) return reply;
    const connections = dashboardConnections(store, namespace).get(uid) ?? [];
    if (connections.length > 0) return legacyError(reply, 403, "The library element has connections");
    try {
      store.delete(libraryPanelDefinition, namespace, uid);
      return reply.send({ message: "Library element deleted", id: deprecatedInternalID(resource) });
    } catch (error) {
      return apiError(reply, error);
    }
  });
}
