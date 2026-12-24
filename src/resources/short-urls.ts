import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import type { GrafanaConfig } from "../config.js";
import type { AuthenticatedIdentity, AuthenticationService } from "../identity/authentication.js";
import type { UserStore } from "../identity/user-store.js";
import {
  ResourceStore,
  ResourceStoreError,
  type ApiResource,
  type ResourceDefinition,
} from "./resource-store.js";

const group = "shorturl.grafana.app";
const version = "v1beta1";
const resource = "shorturls";
const kind = "ShortURL";
const legacyReplacementCollection = `/apis/${group}/${version}/namespaces/{namespace}/${resource}`;

export const shortURLDefinition: ResourceDefinition = {
  group,
  version,
  resource,
  kind,
  includeStatus: true,
  statusSubresource: true,
  searchableFields: { path: "spec.path" },
  defaultSearchField: "path",
  prepareStatus(status) {
    return { ...status, lastSeenAt: status.lastSeenAt ?? 0 };
  },
  presentStatus(_storedSpec, status) {
    return { ...status, lastSeenAt: status.lastSeenAt ?? 0 };
  },
};

interface ShortURLParams {
  namespace?: string;
  name?: string;
  uid?: string;
}

interface ShortURLQuery {
  redirect?: string;
}

interface AuthorizedShortURLRequest {
  identity: AuthenticatedIdentity;
  organizationId: number;
  namespace: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function invalid(field: string, message = `${field} does not match the short URL resource schema`): never {
  throw new ResourceStoreError(422, "Invalid", message, { field });
}

function rejectUnknownFields(value: Record<string, unknown>, allowed: readonly string[], field: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      invalid(`${field}.${key}`, `${field}.${key} is not supported`);
    }
  }
}

function isValidShortUID(uid: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(uid);
}

export function isShortURLDefinition(definition: ResourceDefinition): boolean {
  return definition.group === group && definition.resource === resource;
}

export function isShortURLAdministrator(identity: AuthenticatedIdentity): boolean {
  return identity.user.serverAdmin || identity.user.organizationRole === "Admin";
}

export function validateShortURLPath(rawPath: string, statusCode = 422): void {
  const path = rawPath.trim();
  const invalidPath = (reason: string): never => {
    throw new ResourceStoreError(statusCode, "Invalid", reason, { field: "spec.path" });
  };
  if (path.includes("../") || path.includes("..\\")) {
    invalidPath("spec.path cannot contain path traversal");
  }
  if (path.startsWith("//")) {
    invalidPath("spec.path cannot start with //");
  }
  if (path.startsWith("\\")) {
    invalidPath("spec.path cannot start with a backslash");
  }
  if (path.includes("://")) {
    invalidPath("spec.path cannot contain an absolute URL");
  }
  try {
    if (new URL(path, "http://grafana.invalid").origin !== "http://grafana.invalid") {
      invalidPath("spec.path must be relative");
    }
  } catch {
    invalidPath("spec.path is invalid");
  }
  if (path.startsWith("/")) {
    invalidPath("spec.path must be relative");
  }
  if (!shortURLTarget("http://grafana.invalid/root", path)) {
    invalidPath("spec.path cannot contain path traversal");
  }
}

/** Resolves a short URL's path, or returns `null` when a browser would leave Grafana's own path. */
function shortURLTarget(appURL: string, path: string): string | null {
  const root = new URL(`${appURL}/`);
  const relativePath = path.trim();
  if (!URL.canParse(relativePath, root)) {
    return null;
  }
  const target = new URL(relativePath, root);
  return target.origin === root.origin && target.pathname.startsWith(root.pathname) ? target.href : null;
}

export function validateShortURLStatus(status: Record<string, unknown>): void {
  rejectUnknownFields(status, ["lastSeenAt", "operatorStates", "additionalFields"], "status");
  if (!Number.isSafeInteger(status.lastSeenAt)) {
    invalid("status.lastSeenAt", "status.lastSeenAt must be an integer");
  }
  if (status.operatorStates !== undefined && !asRecord(status.operatorStates)) {
    invalid("status.operatorStates", "status.operatorStates must be an object");
  }
  if (status.additionalFields !== undefined && !asRecord(status.additionalFields)) {
    invalid("status.additionalFields", "status.additionalFields must be an object");
  }
}

export function validateShortURLResourceBody(body: Record<string, unknown>, definition: ResourceDefinition): void {
  if (body.apiVersion !== `${definition.group}/${definition.version}` || body.kind !== definition.kind) {
    throw new ResourceStoreError(400, "Invalid", `apiVersion and kind must identify ${definition.kind}`, {
      apiVersion: `${definition.group}/${definition.version}`,
      kind: definition.kind,
    });
  }
  const spec = asRecord(body.spec);
  if (!spec) {
    invalid("spec", "spec must be an object");
  }
  rejectUnknownFields(spec, ["path"], "spec");
  if (typeof spec.path !== "string") {
    invalid("spec.path", "spec.path must be a string");
  }
  validateShortURLPath(spec.path);
  if (body.status !== undefined) {
    const status = asRecord(body.status);
    if (!status) {
      invalid("status", "status must be an object");
    }
    validateShortURLStatus(status);
  }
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

function sendError(reply: FastifyReply, error: unknown) {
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
  throw error;
}

function sendUnauthorized(reply: FastifyReply, basicAuthEnabled: boolean) {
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

function sendForbidden(reply: FastifyReply) {
  return reply.code(403).send({
    kind: "Status",
    apiVersion: "v1",
    metadata: {},
    status: "Failure",
    reason: "Forbidden",
    code: 403,
    message: "Administrator access is required for this short URL operation",
  });
}

function sendNotFound(reply: FastifyReply, name: string) {
  return reply.code(404).send({
    kind: "Status",
    apiVersion: "v1",
    metadata: {},
    status: "Failure",
    reason: "NotFound",
    code: 404,
    message: `ShortURL ${name} was not found`,
    details: { group, kind, name },
  });
}

async function authorizeNative(
  request: FastifyRequest<{ Params: ShortURLParams }>,
  reply: FastifyReply,
  authentication: AuthenticationService,
  users: UserStore,
  config: GrafanaConfig,
): Promise<AuthorizedShortURLRequest | null> {
  const identity = await authentication.authenticateRequest(request);
  if (!identity) {
    sendUnauthorized(reply, config.auth.basicAuthEnabled);
    return null;
  }
  const namespace = request.params.namespace ?? "";
  const organizationId = namespaceOrganizationId(namespace);
  if (!organizationId || !users.hasOrganization(organizationId)) {
    sendError(reply, new ResourceStoreError(404, "NotFound", `Organization namespace ${namespace} was not found`));
    return null;
  }
  if (identity.user.organizationId !== organizationId && !identity.user.serverAdmin) {
    sendForbidden(reply);
    return null;
  }
  return { identity, organizationId, namespace };
}

async function authorizeLegacy(
  request: FastifyRequest,
  reply: FastifyReply,
  authentication: AuthenticationService,
  users: UserStore,
  config: GrafanaConfig,
): Promise<AuthenticatedIdentity | null> {
  const identity = await authentication.authenticateRequest(request);
  if (!identity) {
    sendUnauthorized(reply, config.auth.basicAuthEnabled);
    return null;
  }
  if (!users.hasOrganization(identity.user.organizationId)) {
    sendError(reply, new ResourceStoreError(404, "NotFound", `Organization ${identity.user.organizationId} was not found`));
    return null;
  }
  return identity;
}

function configuredAppURL(request: FastifyRequest, config: GrafanaConfig): string {
  const configured = config.rootUrl?.trim();
  if (configured) {
    return configured.replace(/\/+$/, "");
  }
  const host = typeof request.headers.host === "string" ? request.headers.host : "localhost";
  return `${request.protocol || "http"}://${host}`.replace(/\/+$/, "");
}

function legacyRedirectURL(appURL: string, uid: string, organizationId: number): string {
  return `${appURL}/goto/${uid}?orgId=${organizationId}`;
}

function markLegacyRoute(reply: FastifyReply, replacement: string): void {
  reply.header("Warning", '299 - "Deprecated API: use the Grafana App Platform Short URL API instead."');
  reply.header("X-API-Deprecation-Date", "2026-09-14");
  reply.header("X-API-Replacement", replacement);
}

function shortURLResource(
  store: ResourceStore,
  namespace: string,
  name: string,
): ApiResource | null {
  return store.get(shortURLDefinition, namespace, name);
}

function lastSeenAt(item: ApiResource): number {
  const value = item.status?.lastSeenAt;
  return Number.isSafeInteger(value) ? Number(value) : 0;
}

function updateLastSeenAt(store: ResourceStore, item: ApiResource): void {
  try {
    store.updateStatus(
      shortURLDefinition,
      item.metadata.namespace,
      item.metadata.name,
      { ...(item.status ?? {}), lastSeenAt: Date.now() },
      item.metadata.resourceVersion,
    );
  } catch {
    return;
  }
}

function returnToApp(reply: FastifyReply, appURL: string, statusCode: 308 | 307): void {
  reply.code(statusCode).header("Location", `${appURL}/`).send();
}

export function registerShortURLRoutes(
  app: FastifyInstance,
  store: ResourceStore,
  authentication: AuthenticationService,
  users: UserStore,
  config: GrafanaConfig,
): void {
  app.get(`/apis/${group}/${version}/`, async (_request, reply) => reply.send({
    apiVersion: "v1",
    kind: "APIResourceList",
    groupVersion: `${group}/${version}`,
    resources: [
      {
        name: resource,
        singularName: "shorturl",
        namespaced: true,
        kind,
        verbs: ["create", "delete", "deletecollection", "get", "list", "patch", "update"],
        shortNames: [],
      },
      {
        name: `${resource}/status`,
        singularName: "",
        namespaced: true,
        kind,
        verbs: ["get", "patch", "update"],
        shortNames: [],
      },
    ],
  }));

  const nativeGoto = `/apis/${group}/${version}/namespaces/:namespace/${resource}/:name/goto`;
  app.get<{ Params: ShortURLParams; Querystring: ShortURLQuery }>(nativeGoto, async (request, reply) => {
    const authorized = await authorizeNative(request, reply, authentication, users, config);
    if (!authorized) {
      return reply;
    }
    const name = request.params.name ?? "";
    const item = shortURLResource(store, authorized.namespace, name);
    if (!item) {
      return sendNotFound(reply, name);
    }
    const path = typeof item.spec.path === "string" ? item.spec.path : "";
    try {
      validateShortURLPath(path);
    } catch (error) {
      return sendError(reply, error);
    }
    const url = shortURLTarget(configuredAppURL(request, config), path);
    if (!url) {
      return sendNotFound(reply, name);
    }
    updateLastSeenAt(store, item);
    if (request.query.redirect === "false") {
      return reply.send({ url });
    }
    return reply.code(302).header("Location", url).send();
  });

  app.post<{ Body: unknown }>("/api/short-urls", async (request, reply) => {
    const identity = await authorizeLegacy(request, reply, authentication, users, config);
    if (!identity) {
      return reply;
    }
    markLegacyRoute(reply, legacyReplacementCollection);
    try {
      const body = asRecord(request.body);
      if (!body || typeof body.path !== "string") {
        throw new ResourceStoreError(400, "BadRequest", "path is required and must be a string");
      }
      validateShortURLPath(body.path, 400);
      const requestedUID = body.uid;
      if (requestedUID !== undefined && requestedUID !== "" && (typeof requestedUID !== "string" || !isValidShortUID(requestedUID))) {
        throw new ResourceStoreError(400, "BadRequest", "Invalid short URL UID format", { uid: requestedUID });
      }
      const nativeBody: Record<string, unknown> = {
        apiVersion: `${group}/${version}`,
        kind,
        metadata: typeof requestedUID === "string" && requestedUID
          ? { name: requestedUID }
          : { generateName: "s" },
        spec: { path: body.path },
      };
      validateShortURLResourceBody(nativeBody, shortURLDefinition);
      const item = store.create(shortURLDefinition, namespaceForOrganization(identity.user.organizationId), nativeBody);
      return reply.code(200).send({
        uid: item.metadata.name,
        url: legacyRedirectURL(configuredAppURL(request, config), item.metadata.name, identity.user.organizationId),
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get<{ Params: ShortURLParams }>("/api/short-urls/:uid", async (request, reply) => {
    const identity = await authorizeLegacy(request, reply, authentication, users, config);
    if (!identity) {
      return reply;
    }
    const uid = request.params.uid ?? "";
    if (!isValidShortUID(uid)) {
      return sendError(reply, new ResourceStoreError(400, "BadRequest", "Invalid short URL UID format", { uid }));
    }
    markLegacyRoute(reply, `${legacyReplacementCollection}/${uid}`);
    const item = shortURLResource(store, namespaceForOrganization(identity.user.organizationId), uid);
    if (!item) {
      return sendNotFound(reply, uid);
    }
    return reply.send({ uid, path: item.spec.path, lastSeenAt: lastSeenAt(item) });
  });

  app.get<{ Params: ShortURLParams }>("/goto/:uid", async (request, reply) => {
    const identity = await authorizeLegacy(request, reply, authentication, users, config);
    if (!identity) {
      return reply;
    }
    const appURL = configuredAppURL(request, config);
    const uid = request.params.uid ?? "";
    if (!isValidShortUID(uid)) {
      returnToApp(reply, appURL, 308);
      return reply;
    }
    const item = shortURLResource(store, namespaceForOrganization(identity.user.organizationId), uid);
    if (!item) {
      returnToApp(reply, appURL, 308);
      return reply;
    }
    try {
      const path = typeof item.spec.path === "string" ? item.spec.path : "";
      validateShortURLPath(path);
      const url = shortURLTarget(appURL, path);
      if (!url) {
        returnToApp(reply, appURL, 307);
        return reply;
      }
      updateLastSeenAt(store, item);
      return reply.code(302).header("Location", url).send();
    } catch {
      returnToApp(reply, appURL, 307);
      return reply;
    }
  });
}

function namespaceForOrganization(organizationId: number): string {
  return organizationId === 1 ? "default" : `org-${organizationId}`;
}
