import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import type { GrafanaConfig } from "../config.js";
import type { AuthenticatedIdentity, AuthenticationService } from "../identity/authentication.js";
import type { TeamStore } from "../identity/team-store.js";
import type { UserStore } from "../identity/user-store.js";
import {
  ResourceStore,
  ResourceStoreError,
  mergePatch,
  type ApiResource,
  type ResourceDefinition,
} from "./resource-store.js";

const group = "preferences.grafana.app";
const resourceName = "preferences";
const kind = "Preferences";
const ownerNameLength = 45;
const teamPreferenceLimit = 25;

export interface PreferencesSpec extends Record<string, unknown> {
  homeURL?: string;
  homeDashboardUID?: string;
  timezone?: string;
  weekStart?: string;
  theme?: string;
  language?: string;
  queryHistory?: { homeTab?: string };
  navbar?: { bookmarkUrls: string[] };
}

export const preferencesAlphaDefinition: ResourceDefinition = {
  group,
  version: "v1alpha1",
  resource: resourceName,
  kind,
  maxNameLength: ownerNameLength,
};

export const preferencesDefinition: ResourceDefinition = {
  ...preferencesAlphaDefinition,
  version: "v1",
};

export const preferencesResourceDefinitions = [preferencesAlphaDefinition, preferencesDefinition] as const;

type PreferenceOwner =
  | { kind: "namespace"; name: "namespace" }
  | { kind: "user"; name: string; uid: string }
  | { kind: "team"; name: string; uid: string };

interface PreferenceParams {
  namespace?: string;
  name?: string;
  teamId?: string;
}

interface PreferenceQuery {
  fieldSelector?: string;
  labelSelector?: string;
  continue?: string;
  limit?: string;
}

interface AuthorizedPreferenceRequest {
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

function invalid(field: string, message = `${field} does not match the preferences resource schema`): never {
  throw new ResourceStoreError(422, "Invalid", message, { field });
}

function badRequest(field?: string): never {
  throw new ResourceStoreError(400, "BadRequest", "bad request data", field ? { field } : undefined);
}

function rejectUnknownFields(value: Record<string, unknown>, allowed: readonly string[], field: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      invalid(`${field}.${key}`, `${field}.${key} is not supported`);
    }
  }
}

function ownerFromName(name: string): PreferenceOwner | null {
  if (name === "namespace") {
    return { kind: "namespace", name };
  }
  const user = /^user-([A-Za-z0-9_-]{1,40})$/.exec(name);
  if (user) {
    return { kind: "user", name, uid: user[1]! };
  }
  const team = /^team-([A-Za-z0-9_-]{1,40})$/.exec(name);
  if (team) {
    return { kind: "team", name, uid: team[1]! };
  }
  return null;
}

export function validatePreferencesResourceBody(body: Record<string, unknown>, definition: ResourceDefinition): void {
  if (body.apiVersion !== `${definition.group}/${definition.version}` || body.kind !== definition.kind) {
    throw new ResourceStoreError(400, "Invalid", `apiVersion and kind must identify ${definition.kind}`, {
      apiVersion: `${definition.group}/${definition.version}`,
      kind: definition.kind,
    });
  }
  rejectUnknownFields(body, ["apiVersion", "kind", "metadata", "spec"], "body");
  const metadata = asRecord(body.metadata);
  if (!metadata || typeof metadata.name !== "string" || !ownerFromName(metadata.name)) {
    invalid("metadata.name", "metadata.name must be namespace, user-{uid}, or team-{uid}");
  }
  const spec = asRecord(body.spec);
  if (!spec) {
    invalid("spec", "spec must be an object");
  }
  rejectUnknownFields(
    spec,
    ["homeURL", "homeDashboardUID", "timezone", "weekStart", "theme", "language", "queryHistory", "navbar"],
    "spec",
  );
  if (spec.homeURL !== undefined) {
    invalid("spec.homeURL", "spec.homeURL is controlled by server configuration");
  }
  for (const field of ["homeDashboardUID", "timezone", "weekStart", "theme", "language"] as const) {
    if (spec[field] !== undefined && typeof spec[field] !== "string") {
      invalid(`spec.${field}`, `spec.${field} must be a string`);
    }
  }
  if (typeof spec.timezone === "string" && !isValidTimezone(spec.timezone)) {
    invalid("spec.timezone", "spec.timezone must be a valid IANA timezone, utc, browser, or an empty string");
  }
  if (spec.queryHistory !== undefined) {
    const queryHistory = asRecord(spec.queryHistory);
    if (!queryHistory) {
      invalid("spec.queryHistory", "spec.queryHistory must be an object");
    }
    rejectUnknownFields(queryHistory, ["homeTab"], "spec.queryHistory");
    if (queryHistory.homeTab !== undefined && typeof queryHistory.homeTab !== "string") {
      invalid("spec.queryHistory.homeTab", "spec.queryHistory.homeTab must be a string");
    }
  }
  if (spec.navbar !== undefined) {
    const navbar = asRecord(spec.navbar);
    if (!navbar) {
      invalid("spec.navbar", "spec.navbar must be an object");
    }
    rejectUnknownFields(navbar, ["bookmarkUrls"], "spec.navbar");
    if (!Array.isArray(navbar.bookmarkUrls) || navbar.bookmarkUrls.some((url) => typeof url !== "string")) {
      invalid("spec.navbar.bookmarkUrls", "spec.navbar.bookmarkUrls must be an array of strings");
    }
  }
}

function isValidTimezone(timezone: string): boolean {
  if (timezone === "" || timezone === "utc" || timezone === "browser") {
    return true;
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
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

function sendForbidden(reply: FastifyReply, message = "The authenticated user does not have access to this preference") {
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

function sendNotFound(reply: FastifyReply, message: string) {
  return reply.code(404).send({
    kind: "Status",
    apiVersion: "v1",
    metadata: {},
    status: "Failure",
    reason: "NotFound",
    code: 404,
    message,
  });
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

async function authorizeNamespace(
  request: FastifyRequest<{ Params: PreferenceParams }>,
  reply: FastifyReply,
  authentication: AuthenticationService,
  users: UserStore,
  config: GrafanaConfig,
): Promise<AuthorizedPreferenceRequest | null> {
  const identity = await authentication.authenticate(
    request.headers.authorization,
    request.cookies?.[config.auth.loginCookieName],
  );
  if (!identity) {
    sendUnauthorized(reply, config.auth.basicAuthEnabled);
    return null;
  }
  const namespace = request.params.namespace ?? "";
  const organizationId = namespaceOrganizationId(namespace);
  if (!organizationId || !users.hasOrganization(organizationId)) {
    sendNotFound(reply, `Organization namespace ${namespace} was not found`);
    return null;
  }
  if (identity.user.organizationId !== organizationId && !identity.user.serverAdmin) {
    sendForbidden(reply);
    return null;
  }
  if (identity.method === "service-account" && identity.user.organizationRole === "None") {
    sendForbidden(reply);
    return null;
  }
  return { identity, organizationId, namespace };
}

async function authorizeLegacyRequest(
  request: FastifyRequest,
  reply: FastifyReply,
  authentication: AuthenticationService,
  users: UserStore,
  config: GrafanaConfig,
): Promise<AuthorizedPreferenceRequest | null> {
  const identity = await authentication.authenticate(
    request.headers.authorization,
    request.cookies?.[config.auth.loginCookieName],
  );
  if (!identity) {
    sendUnauthorized(reply, config.auth.basicAuthEnabled);
    return null;
  }
  const organizationId = identity.user.organizationId;
  if (!users.hasOrganization(organizationId)) {
    sendNotFound(reply, `Organization ${organizationId} was not found`);
    return null;
  }
  if (identity.method === "service-account" && identity.user.organizationRole === "None") {
    sendForbidden(reply);
    return null;
  }
  return {
    identity,
    organizationId,
    namespace: organizationId === 1 ? "default" : `org-${organizationId}`,
  };
}

function isOrganizationAdmin(identity: AuthenticatedIdentity, organizationId: number): boolean {
  return identity.user.serverAdmin || (
    identity.user.organizationId === organizationId && identity.user.organizationRole === "Admin"
  );
}

function canReadOwner(
  identity: AuthenticatedIdentity,
  owner: PreferenceOwner,
  organizationId: number,
  teams?: TeamStore,
): boolean {
  if (owner.kind === "namespace") {
    return true;
  }
  if (owner.kind === "user") {
    return identity.user.uid === owner.uid;
  }
  if (isOrganizationAdmin(identity, organizationId)) {
    return true;
  }
  if (identity.user.organizationId !== organizationId) {
    return false;
  }
  const team = teams?.getTeamByUid(organizationId, owner.uid);
  return team?.members.some((member) => member.userId === identity.user.id) ?? false;
}

function canWriteOwner(
  identity: AuthenticatedIdentity,
  owner: PreferenceOwner,
  organizationId: number,
  teams?: TeamStore,
): boolean {
  if (owner.kind === "namespace") {
    return isOrganizationAdmin(identity, organizationId);
  }
  if (owner.kind === "user") {
    return identity.user.uid === owner.uid;
  }
  if (isOrganizationAdmin(identity, organizationId)) {
    return true;
  }
  if (identity.user.organizationId !== organizationId) {
    return false;
  }
  const team = teams?.getTeamByUid(organizationId, owner.uid);
  return team?.members.some((member) => member.userId === identity.user.id && member.permission === "admin") ?? false;
}

function listPreferenceOwnerNames(
  identity: AuthenticatedIdentity,
  organizationId: number,
  fieldSelector: string | undefined,
  teams?: TeamStore,
): string[] {
  if (fieldSelector) {
    const match = /^metadata\.name(?:=|==)([A-Za-z0-9_-]+)$/.exec(fieldSelector);
    if (!match) {
      throw new ResourceStoreError(400, "BadRequest", "Only metadata.name=<NAME> field selectors are supported");
    }
    return [match[1]!];
  }

  const names: string[] = [];
  if (identity.method !== "service-account") {
    names.push(`user-${identity.user.uid}`);
    if (identity.user.organizationId === organizationId && teams) {
      const teamNames = teams.listTeamUIDsForUser(organizationId, identity.user.id)
        .slice(0, teamPreferenceLimit)
        .map((uid) => `team-${uid}`);
      names.push(...teamNames);
    }
  }
  names.push("namespace");
  return names;
}

function preferenceDefaults(config: GrafanaConfig): PreferencesSpec {
  const defaults = config.preferences?.defaults;
  return {
    theme: defaults?.theme ?? "",
    timezone: defaults?.timezone ?? "browser",
    weekStart: defaults?.weekStart ?? "browser",
    language: defaults?.language ?? "",
    homeURL: defaults?.homeURL ?? "",
    ...(defaults?.homeDashboardUID ? { homeDashboardUID: defaults.homeDashboardUID } : {}),
  };
}

function mergePreferenceSpecs(items: ApiResource[], defaults: PreferencesSpec): PreferencesSpec {
  const merged: PreferencesSpec = {};
  for (const item of items) {
    for (const [field, value] of Object.entries(item.spec)) {
      if (field === "queryHistory" || field === "navbar") {
        const source = asRecord(value);
        if (!source) {
          continue;
        }
        const target = asRecord(merged[field]) ?? {};
        for (const [nestedField, nestedValue] of Object.entries(source)) {
          if (!Object.hasOwn(target, nestedField)) {
            target[nestedField] = nestedValue;
          }
        }
        (merged as Record<string, unknown>)[field] = target;
      } else if (!Object.hasOwn(merged, field)) {
        merged[field] = value;
      }
    }
  }
  if (merged.homeDashboardUID === "global-home") {
    delete merged.homeDashboardUID;
  }

  const hasPreferenceHome = typeof merged.homeDashboardUID === "string" && merged.homeDashboardUID !== "";
  const homeURL = defaults.homeURL;
  if (hasPreferenceHome) {
    delete defaults.homeURL;
  } else if (homeURL && defaults.homeDashboardUID === "default-home-dashboard") {
    delete defaults.homeDashboardUID;
  }
  for (const [field, value] of Object.entries(defaults)) {
    if (!Object.hasOwn(merged, field)) {
      merged[field] = value;
    }
  }
  return merged;
}

function mergedPreferenceResource(
  definition: ResourceDefinition,
  items: ApiResource[],
  config: GrafanaConfig,
  store: ResourceStore,
): Record<string, unknown> {
  let latestVersion = 0;
  let latestTimestamp = "";
  for (const item of items) {
    const resourceVersion = Number(item.metadata.resourceVersion);
    if (Number.isSafeInteger(resourceVersion) && resourceVersion > latestVersion) {
      latestVersion = resourceVersion;
      latestTimestamp = store.getRevisionTimestamp(item.metadata.resourceVersion) ?? item.metadata.creationTimestamp;
    }
  }
  return {
    apiVersion: `${definition.group}/${definition.version}`,
    kind: definition.kind,
    metadata: {
      ...(latestVersion ? { resourceVersion: String(latestVersion), creationTimestamp: latestTimestamp } : {}),
      annotations: { [`${group}/source`]: items.map((item) => item.metadata.name).join(",") },
    },
    spec: mergePreferenceSpecs(items, preferenceDefaults(config)),
  };
}

export function getMergedPreferences(
  store: ResourceStore,
  namespace: string,
  identity: AuthenticatedIdentity,
  organizationId: number,
  config: GrafanaConfig,
  teams?: TeamStore,
): PreferencesSpec {
  const items = listPreferenceOwnerNames(identity, organizationId, undefined, teams)
    .flatMap((name) => {
      const resource = store.get(preferencesDefinition, namespace, name);
      return resource ? [resource] : [];
    });
  return mergePreferenceSpecs(items, preferenceDefaults(config));
}

function selectorOwnerNames(value: string | undefined): string | null {
  if (!value) {
    return null;
  }
  return /^metadata\.name(?:=|==)([A-Za-z0-9_-]+)$/.exec(value)?.[1] ?? "";
}

function listVisiblePreferences(
  store: ResourceStore,
  definition: ResourceDefinition,
  namespace: string,
  identity: AuthenticatedIdentity,
  organizationId: number,
  query: PreferenceQuery,
  teams?: TeamStore,
): ApiResource[] {
  if (query.continue) {
    throw new ResourceStoreError(400, "BadRequest", "continue tokens are not supported for preferences");
  }
  if (query.labelSelector) {
    throw new ResourceStoreError(400, "BadRequest", "labelSelector is not supported for preferences");
  }
  const selectedName = selectorOwnerNames(query.fieldSelector);
  if (selectedName === "") {
    throw new ResourceStoreError(400, "BadRequest", "Only metadata.name=<NAME> field selectors are supported");
  }
  const ownerNames = selectedName === null
    ? listPreferenceOwnerNames(identity, organizationId, undefined, teams)
    : [selectedName];
  const result: ApiResource[] = [];
  for (const name of ownerNames) {
    const owner = ownerFromName(name);
    if (!owner || !canReadOwner(identity, owner, organizationId, teams)) {
      continue;
    }
    const resource = store.get(definition, namespace, name);
    if (resource) {
      result.push(resource);
    }
  }
  return result;
}

function resourceBody(
  definition: ResourceDefinition,
  owner: PreferenceOwner,
  spec: Record<string, unknown>,
  existing?: ApiResource | null,
): Record<string, unknown> {
  return {
    apiVersion: `${definition.group}/${definition.version}`,
    kind: definition.kind,
    metadata: {
      ...(existing ? {
        labels: existing.metadata.labels,
        annotations: existing.metadata.annotations,
        resourceVersion: existing.metadata.resourceVersion,
      } : {}),
      name: owner.name,
    },
    spec,
  };
}

function resolveLegacyHomeDashboardUID(
  store: ResourceStore,
  namespace: string,
  body: Record<string, unknown>,
): string | undefined {
  const suppliedUID = body.homeDashboardUID;
  if (suppliedUID !== undefined && suppliedUID !== null) {
    if (typeof suppliedUID !== "string") {
      badRequest("homeDashboardUID");
    }
    return suppliedUID;
  }
  const suppliedID = body.homeDashboardId;
  if (suppliedID === undefined || suppliedID === null) {
    return undefined;
  }
  if (typeof suppliedID !== "number" || !Number.isSafeInteger(suppliedID)) {
    badRequest("homeDashboardId");
  }
  if (suppliedID === 0) {
    return undefined;
  }
  const dashboard = store.findClassicDashboardById(namespace, suppliedID);
  if (!dashboard) {
    throw new ResourceStoreError(404, "NotFound", "Dashboard not found", { id: suppliedID });
  }
  return dashboard.uid;
}

function legacyPreferenceSpec(
  store: ResourceStore,
  namespace: string,
  body: Record<string, unknown>,
  partial: boolean,
): Record<string, unknown> {
  const spec: Record<string, unknown> = {};
  const scalarFields = ["theme", "timezone", "weekStart", "language"] as const;
  for (const field of scalarFields) {
    const value = body[field];
    if (partial && (value === undefined || value === null)) {
      continue;
    }
    if (value === undefined && !partial) {
      spec[field] = "";
      continue;
    }
    if (value === null && partial) {
      continue;
    }
    if (typeof value !== "string") {
      badRequest(field);
    }
    spec[field] = value;
  }
  const homeDashboardUID = resolveLegacyHomeDashboardUID(store, namespace, body);
  if (homeDashboardUID !== undefined) {
    spec.homeDashboardUID = homeDashboardUID;
  }
  if (body.queryHistory !== undefined && body.queryHistory !== null) {
    const queryHistory = asRecord(body.queryHistory);
    if (!queryHistory) {
      badRequest("queryHistory");
    }
    const homeTab = queryHistory.homeTab;
    if (homeTab !== undefined && typeof homeTab !== "string") {
      badRequest("queryHistory.homeTab");
    }
    spec.queryHistory = { homeTab: typeof homeTab === "string" ? homeTab : "" };
  }
  if (body.navbar !== undefined && body.navbar !== null) {
    const navbar = asRecord(body.navbar);
    if (!navbar || !Array.isArray(navbar.bookmarkUrls) || navbar.bookmarkUrls.some((url) => typeof url !== "string")) {
      badRequest("navbar.bookmarkUrls");
    }
    spec.navbar = { bookmarkUrls: navbar.bookmarkUrls };
  }
  return spec;
}

function registerLegacyOwnerRoutes(
  app: FastifyInstance,
  path: string,
  ownerFor: (authorized: AuthorizedPreferenceRequest, request: FastifyRequest) => PreferenceOwner,
  store: ResourceStore,
  authentication: AuthenticationService,
  users: UserStore,
  config: GrafanaConfig,
  teams?: TeamStore,
): void {
  const routes = [path, `${path}/`];
  for (const route of routes) {
    app.get(route, async (request, reply) => {
      const authorized = await authorizeLegacyRequest(request, reply, authentication, users, config);
      if (!authorized) {
        return reply;
      }
      let owner: PreferenceOwner;
      try {
        owner = ownerFor(authorized, request);
      } catch (error) {
        return sendError(reply, error);
      }
      if (!canReadOwner(authorized.identity, owner, authorized.organizationId, teams)) {
        return sendForbidden(reply);
      }
      return reply.send(store.get(preferencesDefinition, authorized.namespace, owner.name)?.spec ?? {});
    });

    app.put(route, async (request, reply) => {
      const authorized = await authorizeLegacyRequest(request, reply, authentication, users, config);
      if (!authorized) {
        return reply;
      }
      let owner: PreferenceOwner;
      try {
        owner = ownerFor(authorized, request);
      } catch (error) {
        return sendError(reply, error);
      }
      if (!canWriteOwner(authorized.identity, owner, authorized.organizationId, teams)) {
        return sendForbidden(reply);
      }
      try {
        const body = asRecord(request.body);
        if (!body) {
          badRequest();
        }
        const spec = legacyPreferenceSpec(store, authorized.namespace, body, false);
        const existing = store.get(preferencesDefinition, authorized.namespace, owner.name);
        const candidate = resourceBody(preferencesDefinition, owner, spec, existing);
        validatePreferencesResourceBody(candidate, preferencesDefinition);
        store.replace(
          preferencesDefinition,
          authorized.namespace,
          owner.name,
          candidate,
        );
        return reply.send({ message: "Preferences updated" });
      } catch (error) {
        return sendError(reply, error);
      }
    });

    app.patch(route, async (request, reply) => {
      const authorized = await authorizeLegacyRequest(request, reply, authentication, users, config);
      if (!authorized) {
        return reply;
      }
      let owner: PreferenceOwner;
      try {
        owner = ownerFor(authorized, request);
      } catch (error) {
        return sendError(reply, error);
      }
      if (!canWriteOwner(authorized.identity, owner, authorized.organizationId, teams)) {
        return sendForbidden(reply);
      }
      try {
        const body = asRecord(request.body);
        if (!body) {
          badRequest();
        }
        const patch = legacyPreferenceSpec(store, authorized.namespace, body, true);
        const existing = store.get(preferencesDefinition, authorized.namespace, owner.name);
        const spec = existing
          ? mergePatch(existing.spec, patch)
          : patch;
        const candidate = resourceBody(preferencesDefinition, owner, spec, existing);
        validatePreferencesResourceBody(candidate, preferencesDefinition);
        store.replace(
          preferencesDefinition,
          authorized.namespace,
          owner.name,
          candidate,
        );
        return reply.send({ message: "Preferences updated" });
      } catch (error) {
        return sendError(reply, error);
      }
    });
  }
}

export function registerPreferencesRoutes(
  app: FastifyInstance,
  store: ResourceStore,
  authentication: AuthenticationService,
  users: UserStore,
  config: GrafanaConfig,
  teams?: TeamStore,
): void {
  for (const definition of preferencesResourceDefinitions) {
    const root = `/apis/${definition.group}/${definition.version}`;
    const collection = `${root}/namespaces/:namespace/${definition.resource}`;
    const named = `${collection}/:name`;

    app.get(`${root}/`, async (_request, reply) => reply.send({
      apiVersion: "v1",
      kind: "APIResourceList",
      groupVersion: `${definition.group}/${definition.version}`,
      resources: [{
        name: definition.resource,
        singularName: "preference",
        namespaced: true,
        kind: definition.kind,
        verbs: ["create", "delete", "get", "list", "patch", "update"],
        shortNames: [],
      }],
    }));

    app.get<{ Params: PreferenceParams; Querystring: PreferenceQuery }>(collection, async (request, reply) => {
      const authorized = await authorizeNamespace(request, reply, authentication, users, config);
      if (!authorized) {
        return reply;
      }
      try {
        const items = listVisiblePreferences(
          store, definition, authorized.namespace, authorized.identity, authorized.organizationId, request.query, teams,
        );
        return reply.send({
          kind: `${definition.kind}List`,
          apiVersion: `${definition.group}/${definition.version}`,
          metadata: {},
          items,
        });
      } catch (error) {
        return sendError(reply, error);
      }
    });

    app.get<{ Params: PreferenceParams }>(`${collection}/merged`, async (request, reply) => {
      const authorized = await authorizeNamespace(request, reply, authentication, users, config);
      if (!authorized) {
        return reply;
      }
      try {
        const items = listVisiblePreferences(
          store, definition, authorized.namespace, authorized.identity, authorized.organizationId, {}, teams,
        );
        return reply.send(mergedPreferenceResource(preferencesDefinition, items, config, store));
      } catch (error) {
        return sendError(reply, error);
      }
    });

    app.post<{ Params: PreferenceParams }>(collection, async (request, reply) => {
      const authorized = await authorizeNamespace(request, reply, authentication, users, config);
      if (!authorized) {
        return reply;
      }
      return sendForbidden(reply, "Only access-policy tokens with explicit permissions can create preferences with POST");
    });

    app.get<{ Params: PreferenceParams }>(named, async (request, reply) => {
      const authorized = await authorizeNamespace(request, reply, authentication, users, config);
      if (!authorized) {
        return reply;
      }
      const name = request.params.name ?? "";
      const owner = ownerFromName(name);
      if (!owner) {
        return sendNotFound(reply, `${definition.kind} ${name} was not found`);
      }
      if (!canReadOwner(authorized.identity, owner, authorized.organizationId, teams)) {
        return sendForbidden(reply);
      }
      const resource = store.get(definition, authorized.namespace, name);
      if (!resource) {
        return sendNotFound(reply, `${definition.kind} ${name} was not found`);
      }
      return reply.send(resource);
    });

    app.put<{ Params: PreferenceParams; Body: Record<string, unknown> }>(named, async (request, reply) => {
      const authorized = await authorizeNamespace(request, reply, authentication, users, config);
      if (!authorized) {
        return reply;
      }
      const name = request.params.name ?? "";
      const owner = ownerFromName(name);
      if (!owner) {
        return sendError(reply, new ResourceStoreError(422, "Invalid", "metadata.name must be namespace, user-{uid}, or team-{uid}", {
          field: "metadata.name",
        }));
      }
      if (!canWriteOwner(authorized.identity, owner, authorized.organizationId, teams)) {
        return sendForbidden(reply);
      }
      try {
        const body = asRecord(request.body);
        if (!body) {
          throw new ResourceStoreError(400, "Invalid", "The request body must be an object");
        }
        const metadata = asRecord(body.metadata);
        if (!metadata || metadata.name !== name) {
          throw new ResourceStoreError(400, "Invalid", "metadata.name must match the resource name in the URL", {
            field: "metadata.name",
          });
        }
        const existing = store.get(definition, authorized.namespace, name);
        const candidate = {
          ...body,
          metadata: {
            ...metadata,
            ...(existing && metadata.resourceVersion === undefined
              ? { resourceVersion: existing.metadata.resourceVersion }
              : {}),
          },
        };
        validatePreferencesResourceBody(candidate, definition);
        const result = store.replace(definition, authorized.namespace, name, candidate);
        return reply.code(result.created ? 201 : 200).send(result.resource);
      } catch (error) {
        return sendError(reply, error);
      }
    });

    app.patch<{ Params: PreferenceParams; Body: Record<string, unknown> }>(named, async (request, reply) => {
      const authorized = await authorizeNamespace(request, reply, authentication, users, config);
      if (!authorized) {
        return reply;
      }
      const name = request.params.name ?? "";
      const owner = ownerFromName(name);
      if (!owner) {
        return sendError(reply, new ResourceStoreError(422, "Invalid", "metadata.name must be namespace, user-{uid}, or team-{uid}", {
          field: "metadata.name",
        }));
      }
      if (!canWriteOwner(authorized.identity, owner, authorized.organizationId, teams)) {
        return sendForbidden(reply);
      }
      try {
        const body = asRecord(request.body);
        if (!body) {
          throw new ResourceStoreError(400, "Invalid", "The request body must be an object");
        }
        const existing = store.get(definition, authorized.namespace, name);
        const base: Record<string, unknown> = existing
          ? existing as unknown as Record<string, unknown>
          : {
          apiVersion: `${definition.group}/${definition.version}`,
          kind: definition.kind,
          metadata: { name },
          spec: {},
          };
        const candidate = mergePatch(base, body);
        const metadata = asRecord(candidate.metadata) ?? {};
        if (metadata.name === undefined) {
          metadata.name = name;
        }
        if (existing && metadata.resourceVersion === undefined) {
          metadata.resourceVersion = existing.metadata.resourceVersion;
        }
        candidate.apiVersion = candidate.apiVersion ?? `${definition.group}/${definition.version}`;
        candidate.kind = candidate.kind ?? definition.kind;
        candidate.metadata = metadata;
        validatePreferencesResourceBody(candidate, definition);
        const result = store.replace(definition, authorized.namespace, name, candidate);
        return reply.code(result.created ? 201 : 200).send(result.resource);
      } catch (error) {
        return sendError(reply, error);
      }
    });

    app.delete<{ Params: PreferenceParams }>(named, async (request, reply) => {
      const authorized = await authorizeNamespace(request, reply, authentication, users, config);
      if (!authorized) {
        return reply;
      }
      const name = request.params.name ?? "";
      const owner = ownerFromName(name);
      if (!owner) {
        return sendNotFound(reply, `${definition.kind} ${name} was not found`);
      }
      if (!canWriteOwner(authorized.identity, owner, authorized.organizationId, teams)) {
        return sendForbidden(reply);
      }
      try {
        const deleted = store.delete(definition, authorized.namespace, name);
        return reply.send({
          kind: "Status",
          apiVersion: "v1",
          metadata: {},
          status: "Success",
          details: { name: deleted.metadata.name, group, kind },
        });
      } catch (error) {
        return sendError(reply, error);
      }
    });
  }

  registerLegacyOwnerRoutes(
    app,
    "/api/user/preferences",
    (authorized) => ({ kind: "user", name: `user-${authorized.identity.user.uid}`, uid: authorized.identity.user.uid }),
    store,
    authentication,
    users,
    config,
    teams,
  );
  registerLegacyOwnerRoutes(
    app,
    "/api/org/preferences",
    () => ({ kind: "namespace", name: "namespace" }),
    store,
    authentication,
    users,
    config,
    teams,
  );
  if (teams) {
    registerLegacyOwnerRoutes(
      app,
      "/api/teams/:teamId/preferences",
      (authorized, request) => {
        const params = request.params as PreferenceParams;
        const teamId = Number(params.teamId);
        if (!Number.isSafeInteger(teamId) || teamId < 1) {
          throw new ResourceStoreError(400, "BadRequest", "teamId is invalid");
        }
        const team = teams.getTeamById(authorized.organizationId, teamId);
        if (!team) {
          throw new ResourceStoreError(404, "NotFound", "Team not found", { teamId });
        }
        return { kind: "team", name: `team-${team.uid}`, uid: team.uid };
      },
      store,
      authentication,
      users,
      config,
      teams,
    );
  }
}
