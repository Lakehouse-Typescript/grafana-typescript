import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import type { GrafanaConfig } from "../config.js";
import type { AuthenticatedIdentity, AuthenticationService } from "../identity/authentication.js";
import type { TeamStore } from "../identity/team-store.js";
import type { UserStore } from "../identity/user-store.js";
import { queryLokiAlertHistory } from "./loki-alert-history.js";
import { effectiveResourcePermission, permissionAllows } from "./permissions.js";
import {
  ResourceStoreError,
  type ApiResource,
  type ResourceDefinition,
  type ResourceStore,
} from "./resource-store.js";

const group = "annotation.grafana.app";
const resource = "annotations";
const kind = "Annotation";
const annotationDataKey = "grafana.app/legacyData";
const createdByKey = "grafana.app/createdBy";
const updatedByKey = "grafana.app/updatedBy";
const updatedTimestampKey = "grafana.app/updatedTimestamp";

export const annotationAlphaDefinition: ResourceDefinition = {
  group,
  version: "v0alpha1",
  resource,
  kind,
  includeStatus: true,
  statusSubresource: true,
  selectableFields: ["spec.text", "spec.time", "spec.timeEnd", "spec.dashboardUID", "spec.panelID"],
  searchableFields: { text: "spec.text", dashboardUID: "spec.dashboardUID" },
  defaultSearchField: "name",
};

export const annotationDefinition: ResourceDefinition = {
  ...annotationAlphaDefinition,
  version: "v1beta1",
};

export const annotationResourceDefinitions = [annotationAlphaDefinition, annotationDefinition] as const;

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

function invalid(field: string, message = `${field} does not match the annotation resource schema`): never {
  throw new ResourceStoreError(422, "Invalid", message, { field });
}

function rejectUnknownFields(value: Record<string, unknown>, allowed: readonly string[], field: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      invalid(`${field}.${key}`, `${field}.${key} is not supported`);
    }
  }
}

export function isAnnotationDefinition(definition: ResourceDefinition): boolean {
  return definition.group === group && definition.resource === resource;
}

export function stampAnnotationActor(
  body: Record<string, unknown>,
  definition: ResourceDefinition,
  identity: AuthenticatedIdentity,
  previous?: ApiResource | null,
): void {
  if (!isAnnotationDefinition(definition)) return;
  const metadata = asRecord(body.metadata);
  if (!metadata) return;
  const annotations = { ...(asRecord(metadata.annotations) as Record<string, string> | null ?? {}) };
  annotations[createdByKey] = previous?.metadata.annotations[createdByKey] ?? identity.user.uid;
  annotations[updatedByKey] = identity.user.uid;
  annotations[updatedTimestampKey] = new Date().toISOString();
  metadata.annotations = annotations;
}

export function validateAnnotationResourceBody(
  store: ResourceStore,
  namespace: string,
  body: Record<string, unknown>,
  definition: ResourceDefinition,
): void {
  if (body.apiVersion !== `${definition.group}/${definition.version}` || body.kind !== definition.kind) {
    throw new ResourceStoreError(400, "Invalid", `apiVersion and kind must identify ${definition.kind}`, {
      apiVersion: `${definition.group}/${definition.version}`,
      kind: definition.kind,
    });
  }
  const metadata = asRecord(body.metadata);
  if (metadata && metadata.deletionTimestamp !== undefined) {
    throw new ResourceStoreError(400, "BadRequest", "metadata.deletionTimestamp cannot be set by the client", {
      field: "metadata.deletionTimestamp",
    });
  }
  const spec = asRecord(body.spec);
  if (!spec) {
    invalid("spec", "spec must be an object");
  }
  rejectUnknownFields(spec, ["text", "time", "timeEnd", "dashboardUID", "panelID", "tags", "scopes"], "spec");
  if (typeof spec.text !== "string") {
    invalid("spec.text", "spec.text must be a string");
  }
  if (!Number.isSafeInteger(spec.time) || (spec.time as number) <= 0) {
    invalid("spec.time", "spec.time must be a positive integer timestamp in milliseconds");
  }
  if (spec.timeEnd !== undefined && (!Number.isSafeInteger(spec.timeEnd) || (spec.timeEnd as number) < (spec.time as number))) {
    invalid("spec.timeEnd", "spec.timeEnd must be an integer timestamp that is not before spec.time");
  }
  if (spec.timeEnd === undefined) {
    spec.timeEnd = spec.time;
  }
  if (spec.dashboardUID !== undefined && spec.dashboardUID !== null && typeof spec.dashboardUID !== "string") {
    invalid("spec.dashboardUID", "spec.dashboardUID must be a string");
  }
  if (typeof spec.dashboardUID === "string" && spec.dashboardUID && !store.get(dashboardDefinition, namespace, spec.dashboardUID)) {
    throw new ResourceStoreError(404, "NotFound", `Dashboard ${spec.dashboardUID} was not found`, {
      uid: spec.dashboardUID,
    });
  }
  if (spec.panelID !== undefined && spec.panelID !== null && !Number.isSafeInteger(spec.panelID)) {
    invalid("spec.panelID", "spec.panelID must be an integer");
  }
  for (const field of ["tags", "scopes"]) {
    if (spec[field] !== undefined && (!Array.isArray(spec[field]) || spec[field].some((entry) => typeof entry !== "string"))) {
      invalid(`spec.${field}`, `spec.${field} must be an array of strings`);
    }
  }
}

export function validateAnnotationStatus(status: Record<string, unknown>): void {
  rejectUnknownFields(status, ["operatorStates", "additionalFields"], "status");
  if (status.additionalFields !== undefined && !asRecord(status.additionalFields)) {
    invalid("status.additionalFields", "status.additionalFields must be an object");
  }
  if (status.operatorStates === undefined) {
    return;
  }
  const states = asRecord(status.operatorStates);
  if (!states) {
    invalid("status.operatorStates", "status.operatorStates must be an object");
  }
  for (const [name, value] of Object.entries(states)) {
    const state = asRecord(value);
    if (!state) {
      invalid(`status.operatorStates.${name}`);
    }
    rejectUnknownFields(state, ["lastEvaluation", "state", "descriptiveState", "details"], `status.operatorStates.${name}`);
    if (typeof state.lastEvaluation !== "string" || !["success", "in_progress", "failed"].includes(String(state.state))) {
      invalid(`status.operatorStates.${name}`);
    }
    if (state.descriptiveState !== undefined && typeof state.descriptiveState !== "string") {
      invalid(`status.operatorStates.${name}.descriptiveState`);
    }
    if (state.details !== undefined && !asRecord(state.details)) {
      invalid(`status.operatorStates.${name}.details`);
    }
  }
}

export function validateAnnotationUpdate(existing: ApiResource, candidate: Record<string, unknown>): void {
  const spec = asRecord(candidate.spec);
  if (!spec) invalid("spec", "spec must be an object");
  const immutableFields = ["time", "timeEnd", "dashboardUID", "panelID"] as const;
  for (const field of immutableFields) {
    const before = field === "timeEnd" ? existing.spec.timeEnd ?? existing.spec.time : existing.spec[field];
    const after = field === "timeEnd" ? spec.timeEnd ?? spec.time : spec[field];
    if (before !== after) {
      throw new ResourceStoreError(400, "Invalid", `spec.${field} is immutable`, { field: `spec.${field}` });
    }
  }
}

interface AnnotationQuery {
  from?: string | string[];
  to?: string | string[];
  userId?: string | string[];
  userUID?: string | string[];
  alertId?: string | string[];
  alertUID?: string | string[];
  dashboardId?: string | string[];
  dashboardUID?: string | string[];
  panelId?: string | string[];
  panelID?: string | string[];
  limit?: string | string[];
  tags?: string | string[];
  type?: string | string[];
  matchAny?: string | string[];
  tag?: string | string[];
  prefix?: string | string[];
  contains?: string | string[];
  tagsMatchAny?: string | string[];
  legacyID?: string | string[];
  continue?: string | string[];
  scope?: string | string[];
  scopesMatchAny?: string | string[];
  createdBy?: string | string[];
  deleted?: string | string[];
}

interface LegacyAnnotationInput {
  dashboardId?: number;
  dashboardUID?: string;
  panelId?: number;
  time?: number;
  timeEnd?: number;
  text?: string;
  tags?: string[];
  data?: unknown;
}

interface LegacyAnnotationParams {
  annotationId: string;
}

function queryString(value: unknown): string {
  if (Array.isArray(value)) {
    return typeof value[0] === "string" ? value[0] : "";
  }
  return typeof value === "string" ? value : "";
}

function queryStrings(value: unknown): string[] {
  const values = Array.isArray(value) ? value : value === undefined ? [] : [value];
  return values.filter((entry): entry is string => typeof entry === "string");
}

function queryInteger(value: unknown): number | undefined {
  const raw = queryString(value);
  if (!/^-?\d+$/.test(raw)) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function parseBool(value: unknown): boolean {
  const raw = queryString(value).toLowerCase();
  return raw === "1" || raw === "t" || raw === "true";
}

function rolePermission(identity: AuthenticatedIdentity): 0 | 1 | 2 | 4 {
  if (identity.user.serverAdmin || identity.user.organizationRole === "Admin") return 4;
  if (identity.user.organizationRole === "None") return 0;
  return identity.user.organizationRole === "Editor" ? 2 : 1;
}

function annotationDashboardUid(annotation: ApiResource): string {
  return typeof annotation.spec.dashboardUID === "string" ? annotation.spec.dashboardUID : "";
}

export function canAccessAnnotationScope(
  store: ResourceStore,
  teams: TeamStore | undefined,
  identity: AuthenticatedIdentity,
  namespace: string,
  dashboardUID: string,
  action: "read" | "write",
): boolean {
  if (!dashboardUID) {
    return permissionAllows(rolePermission(identity), action);
  }
  if (!store.get(dashboardDefinition, namespace, dashboardUID)) {
    return false;
  }
  return permissionAllows(
    effectiveResourcePermission(store, teams, identity, dashboardDefinition, folderDefinition, namespace, dashboardUID),
    action,
  );
}

function canAccessAnnotation(
  store: ResourceStore,
  teams: TeamStore | undefined,
  identity: AuthenticatedIdentity,
  namespace: string,
  annotation: ApiResource,
  action: "read" | "write",
): boolean {
  return canAccessAnnotationScope(store, teams, identity, namespace, annotationDashboardUid(annotation), action);
}

function legacyError(reply: FastifyReply, status: number, message: string) {
  return reply.code(status).send({ message });
}

async function authenticateLegacyAnnotationRequest(
  request: FastifyRequest,
  reply: FastifyReply,
  authentication: AuthenticationService,
  users: UserStore,
  config: GrafanaConfig,
): Promise<AuthenticatedIdentity | null> {
  const identity = await authentication.authenticate(
    request.headers.authorization,
    request.cookies?.[config.auth.loginCookieName],
  );
  if (!identity) {
    if (config.auth.basicAuthEnabled) reply.header("WWW-Authenticate", 'Basic realm="Grafana"');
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

function legacyAnnotationData(annotation: ApiResource): unknown {
  const raw = annotation.metadata.annotations[annotationDataKey];
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

function timestampMs(value: string | undefined): number {
  if (!value) return 0;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function legacyAnnotationDTO(
  store: ResourceStore,
  users: UserStore,
  namespace: string,
  annotation: ApiResource,
): Record<string, unknown> {
  const creatorUid = annotation.metadata.annotations[createdByKey];
  const creator = creatorUid ? users.getProfile(creatorUid) : null;
  const dashboardUID = annotationDashboardUid(annotation);
  const dashboardID = dashboardUID ? store.getClassicDashboardSnapshot(namespace, dashboardUID)?.id ?? 0 : 0;
  const data = legacyAnnotationData(annotation);
  return {
    id: store.getLegacyAnnotationId(namespace, annotation.metadata.name),
    ...(dashboardID ? { dashboardId: dashboardID } : {}),
    ...(dashboardUID ? { dashboardUID } : {}),
    ...(typeof annotation.spec.panelID === "number" && annotation.spec.panelID > 0
      ? { panelId: annotation.spec.panelID }
      : {}),
    ...(creator ? { userId: creator.id, userUID: creator.uid, login: creator.login, email: creator.email } : {}),
    created: timestampMs(annotation.metadata.creationTimestamp),
    updated: timestampMs(annotation.metadata.annotations[updatedTimestampKey]) || timestampMs(annotation.metadata.creationTimestamp),
    time: annotation.spec.time,
    timeEnd: typeof annotation.spec.timeEnd === "number" && annotation.spec.timeEnd !== 0
      ? annotation.spec.timeEnd
      : annotation.spec.time,
    text: annotation.spec.text,
    tags: Array.isArray(annotation.spec.tags) ? annotation.spec.tags : [],
    ...(data !== undefined ? { data } : {}),
  };
}

function annotationTimeEnd(annotation: Record<string, unknown>): number {
  const end = typeof annotation.timeEnd === "number" && annotation.timeEnd > 0
    ? annotation.timeEnd
    : Number(annotation.time) || 0;
  return end;
}

function compareLegacyAnnotations(left: Record<string, unknown>, right: Record<string, unknown>): number {
  return annotationTimeEnd(right) - annotationTimeEnd(left) ||
    (Number(right.time) || 0) - (Number(left.time) || 0);
}

function annotationResourceBody(
  namespace: string,
  identity: AuthenticatedIdentity,
  name: string | undefined,
  spec: Record<string, unknown>,
  existing?: ApiResource,
): Record<string, unknown> {
  const now = new Date().toISOString();
  return {
    apiVersion: `${annotationDefinition.group}/${annotationDefinition.version}`,
    kind: annotationDefinition.kind,
    metadata: {
      ...(name ? { name } : { generateName: "annotation-" }),
      namespace,
      ...(existing ? { resourceVersion: existing.metadata.resourceVersion } : {}),
      labels: existing?.metadata.labels ?? {},
      annotations: {
        ...(existing?.metadata.annotations ?? {}),
        [createdByKey]: existing?.metadata.annotations[createdByKey] ?? identity.user.uid,
        [updatedByKey]: identity.user.uid,
        [updatedTimestampKey]: now,
      },
    },
    spec,
    ...(existing?.status ? { status: existing.status } : {}),
  };
}

function validateLegacyAnnotationInput(value: unknown, partial = false): LegacyAnnotationInput {
  const body = asRecord(value);
  if (!body) {
    throw new ResourceStoreError(400, "Invalid", "The annotation request body must be an object");
  }
  for (const field of ["dashboardId", "panelId", "time", "timeEnd", "dashboardUID", "text", "tags", "data"]) {
    if (body[field] === null) delete body[field];
  }
  for (const field of ["dashboardId", "panelId", "time", "timeEnd"]) {
    const entry = body[field];
    if (entry !== undefined && (!Number.isSafeInteger(entry) || (entry as number) < 0)) {
      throw new ResourceStoreError(400, "Invalid", `${field} must be a non-negative integer`, { field });
    }
  }
  if (body.dashboardUID !== undefined && typeof body.dashboardUID !== "string") {
    throw new ResourceStoreError(400, "Invalid", "dashboardUID must be a string", { field: "dashboardUID" });
  }
  if (body.text !== undefined && typeof body.text !== "string") {
    throw new ResourceStoreError(400, "Invalid", "text must be a string", { field: "text" });
  }
  if (!partial && (typeof body.text !== "string" || !body.text)) {
    throw new ResourceStoreError(400, "Invalid", "text field should not be empty", { field: "text" });
  }
  if (body.tags !== undefined && (!Array.isArray(body.tags) || body.tags.some((tag) => typeof tag !== "string"))) {
    throw new ResourceStoreError(400, "Invalid", "tags must be an array of strings", { field: "tags" });
  }
  return body as LegacyAnnotationInput;
}

function annotationSpecFromLegacy(
  store: ResourceStore,
  namespace: string,
  input: LegacyAnnotationInput,
  existing?: ApiResource,
): Record<string, unknown> {
  let dashboardUID = typeof input.dashboardUID === "string" ? input.dashboardUID : "";
  if (dashboardUID) {
    if (!store.get(dashboardDefinition, namespace, dashboardUID)) {
      throw new ResourceStoreError(400, "BadRequest", "Invalid dashboard UID in annotation request", { uid: dashboardUID });
    }
  } else if (input.dashboardId !== undefined && input.dashboardId !== 0) {
    const dashboard = store.findClassicDashboardById(namespace, input.dashboardId);
    if (!dashboard) {
      throw new ResourceStoreError(400, "BadRequest", "Invalid dashboard ID in annotation request", { id: input.dashboardId });
    }
    dashboardUID = dashboard.uid;
  }
  const existingSpec = existing?.spec ?? {};
  let time = input.time && input.time > 0
    ? input.time
    : typeof existingSpec.time === "number" ? existingSpec.time : Date.now();
  const text = input.text ?? existingSpec.text ?? "";
  const tags = input.tags ?? existingSpec.tags ?? [];
  const existingTimeEnd = typeof existingSpec.timeEnd === "number" ? existingSpec.timeEnd : undefined;
  let timeEnd = input.timeEnd && input.timeEnd > 0 ? input.timeEnd : existingTimeEnd ?? time;
  if (timeEnd <= 0) timeEnd = time;
  if (timeEnd < time) [time, timeEnd] = [timeEnd, time];
  const spec: Record<string, unknown> = { time, timeEnd, text, tags };
  const resolvedDashboardUID = dashboardUID || (typeof existingSpec.dashboardUID === "string" ? existingSpec.dashboardUID : "");
  if (resolvedDashboardUID) spec.dashboardUID = resolvedDashboardUID;
  const panelID = input.panelId && input.panelId > 0 ? input.panelId : existingSpec.panelID;
  if (typeof panelID === "number" && panelID > 0) spec.panelID = panelID;
  return spec;
}

function tagParts(tag: string): { key: string; value: string } {
  const separator = tag.indexOf("=");
  return separator < 0
    ? { key: tag, value: "" }
    : { key: tag.slice(0, separator), value: tag.slice(separator + 1) };
}

function annotationMatchesTags(annotation: ApiResource, tags: string[], matchAny: boolean): boolean {
  if (tags.length === 0) return true;
  const storedTags = Array.isArray(annotation.spec.tags)
    ? annotation.spec.tags.filter((tag): tag is string => typeof tag === "string").map(tagParts)
    : [];
  const matches = tags.map((tag) => {
    const requested = tagParts(tag);
    return storedTags.some((stored) => stored.key === requested.key && (!requested.value || stored.value === requested.value));
  });
  return matchAny ? matches.some(Boolean) : matches.every(Boolean);
}

function annotationMatchesQuery(
  store: ResourceStore,
  users: UserStore,
  namespace: string,
  annotation: ApiResource,
  query: AnnotationQuery,
): boolean {
  const dashboardUID = queryString(query.dashboardUID);
  if (dashboardUID && annotationDashboardUid(annotation) !== dashboardUID) return false;
  const dashboardID = queryInteger(query.dashboardId);
  if (dashboardID !== undefined && dashboardID !== 0) {
    const dashboard = store.getClassicDashboardSnapshot(namespace, annotationDashboardUid(annotation));
    if (dashboard?.id !== dashboardID) return false;
  }
  const panelID = queryInteger(query.panelId);
  if (panelID !== undefined && panelID !== 0 && annotation.spec.panelID !== panelID) return false;
  const userID = queryInteger(query.userId);
  const creatorUid = annotation.metadata.annotations[createdByKey];
  const user = creatorUid ? users.getProfile(creatorUid) : null;
  if (userID !== undefined && userID !== 0 && user?.id !== userID) return false;
  const userUID = queryString(query.userUID);
  if (userUID && creatorUid !== userUID) return false;
  const alertID = queryInteger(query.alertId);
  if (alertID !== undefined && alertID !== 0) return false;
  const from = queryInteger(query.from);
  const to = queryInteger(query.to);
  if (from !== undefined && from > 0 && to !== undefined && to > 0) {
    const start = typeof annotation.spec.time === "number" ? annotation.spec.time : 0;
    const end = typeof annotation.spec.timeEnd === "number" && annotation.spec.timeEnd > 0
      ? annotation.spec.timeEnd
      : start;
    if (start > to || end < from) return false;
  }
  const type = queryString(query.type);
  if (type === "alert") return false;
  const alertUID = queryString(query.alertUID);
  if (alertUID) return false;
  return annotationMatchesTags(annotation, queryStrings(query.tags), parseBool(query.matchAny));
}

function lokiAnnotationMatchesQuery(
  store: ResourceStore,
  namespace: string,
  annotation: Record<string, unknown>,
  query: AnnotationQuery,
): boolean {
  const alertID = queryInteger(query.alertId);
  if (alertID !== undefined && alertID !== 0 && annotation.alertId !== alertID) return false;
  const alertUID = queryString(query.alertUID);
  if (alertUID && annotation.alertUID !== alertUID) return false;
  const dashboardUID = queryString(query.dashboardUID);
  if (dashboardUID && annotation.dashboardUID !== dashboardUID) return false;
  const dashboardID = queryInteger(query.dashboardId);
  if (dashboardID !== undefined && dashboardID !== 0) {
    const resolvedDashboard = store.getClassicDashboardSnapshot(namespace, String(annotation.dashboardUID ?? ""));
    if (resolvedDashboard?.id !== dashboardID) return false;
  }
  const panelID = queryInteger(query.panelId);
  if (panelID !== undefined && panelID !== 0 && annotation.panelId !== panelID) return false;
  const from = queryInteger(query.from);
  const to = queryInteger(query.to);
  const time = typeof annotation.time === "number" ? annotation.time : 0;
  if (from !== undefined && from > 0 && to !== undefined && to > 0 && (time > to || time < from)) return false;
  return true;
}

function saveLegacyData(annotations: Record<string, string>, data: unknown): void {
  const serialized = JSON.stringify(data);
  if (serialized !== undefined) annotations[annotationDataKey] = serialized;
}

function updateLegacyAnnotation(
  store: ResourceStore,
  namespace: string,
  identity: AuthenticatedIdentity,
  existing: ApiResource,
  input: LegacyAnnotationInput,
  partial = false,
): ApiResource {
  const updateFields: LegacyAnnotationInput = {
    ...(input.time !== undefined ? { time: input.time } : {}),
    ...(input.timeEnd !== undefined ? { timeEnd: input.timeEnd } : {}),
    ...(input.text !== undefined && (!partial || input.text !== "") ? { text: input.text } : {}),
    ...(input.tags !== undefined ? { tags: input.tags } : {}),
  };
  const spec = annotationSpecFromLegacy(store, namespace, updateFields, existing);
  const metadataAnnotations = { ...existing.metadata.annotations };
  metadataAnnotations[updatedByKey] = identity.user.uid;
  metadataAnnotations[updatedTimestampKey] = new Date().toISOString();
  if (input.data !== undefined && input.data !== null) {
    saveLegacyData(metadataAnnotations, input.data);
  }
  const body = annotationResourceBody(namespace, identity, existing.metadata.name, spec, {
    ...existing,
    metadata: { ...existing.metadata, annotations: metadataAnnotations },
  });
  validateAnnotationResourceBody(store, namespace, body, annotationDefinition);
  return store.replace(annotationDefinition, namespace, existing.metadata.name, body).resource;
}

function findLegacyAnnotation(
  store: ResourceStore,
  namespace: string,
  annotationId: number,
  includeDeleted = false,
): ApiResource | null {
  const uid = store.findLegacyAnnotationUidById(namespace, annotationId);
  const annotation = uid ? store.get(annotationDefinition, namespace, uid) : null;
  return annotation && (includeDeleted || !annotation.metadata.deletionTimestamp) ? annotation : null;
}

function annotationIsDeleted(annotation: ApiResource): boolean {
  return Boolean(annotation.metadata.deletionTimestamp);
}

function legacyAnnotationFailure(reply: FastifyReply, error: unknown) {
  if (error instanceof ResourceStoreError) {
    const status = error.reason === "AlreadyExists" || error.statusCode === 422 ? 400 : error.statusCode;
    return legacyError(reply, status, error.message);
  }
  throw error;
}

function accessDenied(reply: FastifyReply, action: "read" | "write") {
  return legacyError(reply, 403, action === "write" ? "Access denied to save the annotation" : "Access denied to read the annotation");
}

export function registerLegacyAnnotationRoutes(
  app: FastifyInstance,
  store: ResourceStore,
  authentication: AuthenticationService,
  users: UserStore,
  config: GrafanaConfig,
  teams?: TeamStore,
): void {
  const listAnnotations = async (
    request: FastifyRequest<{ Querystring: AnnotationQuery }>,
    reply: FastifyReply,
  ) => {
    const identity = await authenticateLegacyAnnotationRequest(request, reply, authentication, users, config);
    if (!identity) return reply;
    const namespace = identity.user.organizationId === 1 ? "default" : `org-${identity.user.organizationId}`;
    try {
      const dashboardId = queryInteger(request.query.dashboardId);
      let query = request.query;
      if (dashboardId !== undefined && dashboardId !== 0 && !queryString(request.query.dashboardUID)) {
        const dashboard = store.findClassicDashboardById(namespace, dashboardId);
        if (!dashboard) {
          throw new ResourceStoreError(400, "BadRequest", "Invalid dashboard ID in annotation request", { id: dashboardId });
        }
        query = { ...request.query, dashboardUID: dashboard.uid };
      }
      const requestedLimit = queryInteger(request.query.limit);
      const limit = requestedLimit && requestedLimit > 0 ? requestedLimit : 100;
      const alertId = queryInteger(query.alertId);
      const alertUID = queryString(query.alertUID);
      const dashboardUID = queryString(query.dashboardUID);
      const panelId = queryInteger(query.panelId);
      const from = queryInteger(query.from);
      const to = queryInteger(query.to);
      const localAnnotations = store.list(annotationDefinition, namespace).items
        .filter((annotation) => canAccessAnnotation(store, teams, identity, namespace, annotation, "read"))
        .filter((annotation) => annotationMatchesQuery(store, users, namespace, annotation, query))
        .map((annotation) => legacyAnnotationDTO(store, users, namespace, annotation));
      const historyConfig = config.alerting?.stateHistoryLoki;
      const alertAnnotations = historyConfig
        ? await queryLokiAlertHistory(historyConfig, identity.user.organizationId, {
          ...(alertId !== undefined ? { alertId } : {}),
          ...(alertUID ? { alertUID } : {}),
          ...(dashboardUID ? { dashboardUID } : {}),
          ...(panelId !== undefined ? { panelId } : {}),
          ...(from !== undefined ? { from } : {}),
          ...(to !== undefined ? { to } : {}),
          limit,
          tags: queryStrings(query.tags),
          type: queryString(query.type),
        })
        : [];
      const readableAlertAnnotations = alertAnnotations
        .filter((annotation) => lokiAnnotationMatchesQuery(store, namespace, annotation, query))
        .filter((annotation) => canAccessAnnotationScope(
          store,
          teams,
          identity,
          namespace,
          typeof annotation.dashboardUID === "string" ? annotation.dashboardUID : "",
          "read",
        ));
      return reply.send([...localAnnotations, ...readableAlertAnnotations].sort(compareLegacyAnnotations).slice(0, limit));
    } catch (error) {
      return legacyAnnotationFailure(reply, error);
    }
  };

  const createAnnotation = async (
    request: FastifyRequest<{ Body: unknown }>,
    reply: FastifyReply,
    graphite = false,
  ) => {
    const identity = await authenticateLegacyAnnotationRequest(request, reply, authentication, users, config);
    if (!identity) return reply;
    const namespace = identity.user.organizationId === 1 ? "default" : `org-${identity.user.organizationId}`;
    try {
      const body = asRecord(request.body);
      if (!body) throw new ResourceStoreError(400, "Invalid", "The annotation request body must be an object");
      let input: LegacyAnnotationInput;
      if (graphite) {
        if (typeof body.what !== "string" || !body.what) {
          throw new ResourceStoreError(400, "Invalid", "what field should not be empty", { field: "what" });
        }
        let tags: string[];
        if (typeof body.tags === "string") {
          tags = body.tags ? body.tags.split(" ") : [];
        } else if (Array.isArray(body.tags) && body.tags.every((tag) => typeof tag === "string")) {
          tags = body.tags as string[];
        } else {
          throw new ResourceStoreError(400, "Invalid", "tags must be a string or an array of strings", { field: "tags" });
        }
        if (body.when !== undefined && (!Number.isSafeInteger(body.when) || (body.when as number) < 0)) {
          throw new ResourceStoreError(400, "Invalid", "when must be a non-negative integer", { field: "when" });
        }
        if (body.data !== undefined && typeof body.data !== "string") {
          throw new ResourceStoreError(400, "Invalid", "data must be a string", { field: "data" });
        }
        input = {
          time: (body.when as number | undefined) ? (body.when as number) * 1_000 : Date.now(),
          text: `${body.what}${body.data ? `\n${body.data}` : ""}`,
          tags,
        };
      } else {
        input = validateLegacyAnnotationInput(body);
      }
      const spec = annotationSpecFromLegacy(store, namespace, input);
      if (!canAccessAnnotationScope(
        store,
        teams,
        identity,
        namespace,
        typeof spec.dashboardUID === "string" ? spec.dashboardUID : "",
        "write",
      )) {
        return accessDenied(reply, "write");
      }
      const bodyForStore = annotationResourceBody(namespace, identity, undefined, spec);
      const metadata = asRecord(bodyForStore.metadata)!;
      const metadataAnnotations = metadata.annotations as Record<string, string>;
      if (!graphite && input.data !== undefined && input.data !== null) {
        saveLegacyData(metadataAnnotations, input.data);
      }
      validateAnnotationResourceBody(store, namespace, bodyForStore, annotationDefinition);
      const created = store.create(annotationDefinition, namespace, bodyForStore);
      const id = store.getLegacyAnnotationId(namespace, created.metadata.name);
      return reply.send({ message: graphite ? "Graphite annotation added" : "Annotation added", id });
    } catch (error) {
      return legacyAnnotationFailure(reply, error);
    }
  };

  const getById = async (
    request: FastifyRequest<{ Params: LegacyAnnotationParams }>,
    reply: FastifyReply,
  ) => {
    const identity = await authenticateLegacyAnnotationRequest(request, reply, authentication, users, config);
    if (!identity) return reply;
    const id = Number(request.params.annotationId);
    if (!/^\d+$/.test(request.params.annotationId) || !Number.isSafeInteger(id) || id < 1) {
      return legacyError(reply, 400, "annotationId is invalid");
    }
    const namespace = identity.user.organizationId === 1 ? "default" : `org-${identity.user.organizationId}`;
    const annotation = findLegacyAnnotation(store, namespace, id);
    if (!annotation) return legacyError(reply, 404, "Annotation not found");
    if (!canAccessAnnotation(store, teams, identity, namespace, annotation, "read")) return accessDenied(reply, "read");
    return reply.send(legacyAnnotationDTO(store, users, namespace, annotation));
  };

  const updateById = async (
    request: FastifyRequest<{ Params: LegacyAnnotationParams; Body: unknown }>,
    reply: FastifyReply,
    partial = false,
  ) => {
    const identity = await authenticateLegacyAnnotationRequest(request, reply, authentication, users, config);
    if (!identity) return reply;
    const id = Number(request.params.annotationId);
    if (!/^\d+$/.test(request.params.annotationId) || !Number.isSafeInteger(id) || id < 1) {
      return legacyError(reply, 400, "annotationId is invalid");
    }
    const namespace = identity.user.organizationId === 1 ? "default" : `org-${identity.user.organizationId}`;
    try {
      const existing = findLegacyAnnotation(store, namespace, id);
      if (!existing) return legacyError(reply, 404, "Annotation not found");
      if (!canAccessAnnotation(store, teams, identity, namespace, existing, "write")) return accessDenied(reply, "write");
      const input = validateLegacyAnnotationInput(request.body, true);
      if (!partial && typeof input.text !== "string") {
        throw new ResourceStoreError(400, "Invalid", "text field should not be empty", { field: "text" });
      }
      const updated = updateLegacyAnnotation(store, namespace, identity, existing, input, partial);
      return reply.send({ message: partial ? "Annotation patched" : "Annotation updated", id: store.getLegacyAnnotationId(namespace, updated.metadata.name) });
    } catch (error) {
      return legacyAnnotationFailure(reply, error);
    }
  };

  const deleteById = async (
    request: FastifyRequest<{ Params: LegacyAnnotationParams }>,
    reply: FastifyReply,
  ) => {
    const identity = await authenticateLegacyAnnotationRequest(request, reply, authentication, users, config);
    if (!identity) return reply;
    const id = Number(request.params.annotationId);
    if (!/^\d+$/.test(request.params.annotationId) || !Number.isSafeInteger(id) || id < 1) {
      return legacyError(reply, 400, "annotationId is invalid");
    }
    const namespace = identity.user.organizationId === 1 ? "default" : `org-${identity.user.organizationId}`;
    const annotation = findLegacyAnnotation(store, namespace, id, true);
    if (!annotation) return legacyError(reply, 404, "Annotation not found");
    if (!canAccessAnnotation(store, teams, identity, namespace, annotation, "write")) return accessDenied(reply, "write");
    try {
      store.delete(annotationDefinition, namespace, annotation.metadata.name);
      return reply.send({ message: "Annotation deleted" });
    } catch (error) {
      return legacyAnnotationFailure(reply, error);
    }
  };

  const getTags = async (
    request: FastifyRequest<{ Querystring: AnnotationQuery }>,
    reply: FastifyReply,
  ) => {
    const identity = await authenticateLegacyAnnotationRequest(request, reply, authentication, users, config);
    if (!identity) return reply;
    if (!permissionAllows(rolePermission(identity), "read")) return accessDenied(reply, "read");
    const namespace = identity.user.organizationId === 1 ? "default" : `org-${identity.user.organizationId}`;
    const prefix = queryString(request.query.tag);
    const limitValue = queryInteger(request.query.limit);
    const limit = limitValue && limitValue > 0 ? limitValue : 100;
    const counts = new Map<string, number>();
    for (const annotation of store.list(annotationDefinition, namespace).items) {
      if (!canAccessAnnotation(store, teams, identity, namespace, annotation, "read")) continue;
      const tags = Array.isArray(annotation.spec.tags) ? new Set(annotation.spec.tags) : new Set<string>();
      for (const tag of tags) {
        if (typeof tag === "string" && tag.startsWith(prefix)) counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    const tags = [...counts.entries()].sort(([left], [right]) => left.localeCompare(right)).slice(0, limit)
      .map(([tag, count]) => ({ tag, count }));
    return reply.send({ result: { tags } });
  };

  const massDelete = async (
    request: FastifyRequest<{ Body: unknown }>,
    reply: FastifyReply,
  ) => {
    const identity = await authenticateLegacyAnnotationRequest(request, reply, authentication, users, config);
    if (!identity) return reply;
    const namespace = identity.user.organizationId === 1 ? "default" : `org-${identity.user.organizationId}`;
    try {
      const body = asRecord(request.body);
      if (!body) throw new ResourceStoreError(400, "Invalid", "The annotation request body must be an object");
      for (const field of ["annotationId", "dashboardId", "panelId"]) {
        if (body[field] !== undefined && body[field] !== null &&
            (!Number.isSafeInteger(body[field]) || (body[field] as number) < 0)) {
          throw new ResourceStoreError(400, "Invalid", `${field} must be a non-negative integer`, { field });
        }
      }
      if (body.dashboardUID !== undefined && body.dashboardUID !== null && typeof body.dashboardUID !== "string") {
        throw new ResourceStoreError(400, "Invalid", "dashboardUID must be a string", { field: "dashboardUID" });
      }
      let selected: ApiResource[];
      if (typeof body.annotationId === "number" && body.annotationId > 0) {
        const annotation = findLegacyAnnotation(store, namespace, body.annotationId, true);
        if (!annotation) return legacyError(reply, 404, "Annotation not found");
        selected = [annotation];
      } else {
        const dashboardUID = typeof body.dashboardUID === "string" ? body.dashboardUID : "";
        const dashboardId = typeof body.dashboardId === "number" ? body.dashboardId : 0;
        const panelId = typeof body.panelId === "number" ? body.panelId : 0;
        let resolvedUID = dashboardUID;
        if (resolvedUID && !store.get(dashboardDefinition, namespace, resolvedUID)) {
          throw new ResourceStoreError(400, "BadRequest", "Invalid dashboard UID in annotation request", { uid: resolvedUID });
        }
        if (!resolvedUID && dashboardId) {
          resolvedUID = store.findClassicDashboardById(namespace, dashboardId)?.uid ?? "";
          if (!resolvedUID) throw new ResourceStoreError(400, "BadRequest", "Invalid dashboard ID in annotation request", { id: dashboardId });
        }
        if ((resolvedUID && panelId === 0) || (!resolvedUID && panelId !== 0)) {
          throw new ResourceStoreError(400, "Invalid", "DashboardId and PanelId are both required for mass delete");
        }
        selected = store.list(annotationDefinition, namespace, { includeDeleted: true }).items.filter((annotation) =>
          (resolvedUID ? annotationDashboardUid(annotation) === resolvedUID : !annotationDashboardUid(annotation)) &&
          (!resolvedUID || annotation.spec.panelID === panelId) &&
          canAccessAnnotation(store, teams, identity, namespace, annotation, "write"));
        if (!resolvedUID && !canAccessAnnotationScope(store, teams, identity, namespace, "", "write")) {
          return accessDenied(reply, "write");
        }
      }
      if (selected.some((annotation) => !canAccessAnnotation(store, teams, identity, namespace, annotation, "write"))) {
        return accessDenied(reply, "write");
      }
      store.withTransaction(() => {
        for (const annotation of selected) store.delete(annotationDefinition, namespace, annotation.metadata.name);
      });
      return reply.send({ message: "Annotations deleted" });
    } catch (error) {
      return legacyAnnotationFailure(reply, error);
    }
  };

  app.get<{ Querystring: AnnotationQuery }>("/api/annotations", listAnnotations);
  app.get<{ Querystring: AnnotationQuery }>("/api/annotations/", listAnnotations);
  app.post<{ Body: unknown }>("/api/annotations", (request, reply) => createAnnotation(request, reply));
  app.post<{ Body: unknown }>("/api/annotations/", (request, reply) => createAnnotation(request, reply));
  app.post<{ Body: unknown }>("/api/annotations/graphite", (request, reply) => createAnnotation(request, reply, true));
  app.post<{ Body: unknown }>("/api/annotations/mass-delete", massDelete);
  app.get<{ Querystring: AnnotationQuery }>("/api/annotations/tags", getTags);
  app.get<{ Params: LegacyAnnotationParams }>("/api/annotations/:annotationId", getById);
  app.put<{ Params: LegacyAnnotationParams; Body: unknown }>("/api/annotations/:annotationId", (request, reply) => updateById(request, reply));
  app.patch<{ Params: LegacyAnnotationParams; Body: unknown }>("/api/annotations/:annotationId", (request, reply) => updateById(request, reply, true));
  app.delete<{ Params: LegacyAnnotationParams }>("/api/annotations/:annotationId", deleteById);
}

async function authenticateVersionedAnnotationRequest(
  request: FastifyRequest<{ Params: { namespace: string } }>,
  reply: FastifyReply,
  authentication: AuthenticationService,
  users: UserStore,
  config: GrafanaConfig,
  permission: "read" | "write",
): Promise<AuthenticatedIdentity | null> {
  const identity = await authentication.authenticate(
    request.headers.authorization,
    request.cookies?.[config.auth.loginCookieName],
  );
  if (!identity) {
    if (config.auth.basicAuthEnabled) reply.header("WWW-Authenticate", 'Basic realm="Grafana"');
    legacyError(reply, 401, "Authentication is required");
    return null;
  }
  const namespace = request.params.namespace;
  const namespaceMatch = /^org-([1-9][0-9]*)$/.exec(namespace);
  const organizationId = namespace === "default" ? 1 : namespaceMatch ? Number(namespaceMatch[1]) : 0;
  if (!Number.isSafeInteger(organizationId) || organizationId < 1 || !users.hasOrganization(organizationId)) {
    legacyError(reply, 404, `Organization namespace ${namespace} was not found`);
    return null;
  }
  if (identity.user.organizationId !== organizationId && !identity.user.serverAdmin) {
    legacyError(reply, 403, "The authenticated user does not have access to this organization or resource");
    return null;
  }
  if (identity.method === "service-account" && identity.user.organizationRole === "None") {
    legacyError(reply, 403, "The authenticated identity does not have access to this organization");
    return null;
  }
  if (permission === "write" && !permissionAllows(rolePermission(identity), "write")) {
    legacyError(reply, 403, "The authenticated user does not have write access");
    return null;
  }
  return identity;
}

function versionedAnnotationMatches(annotation: ApiResource, query: AnnotationQuery): boolean {
  const dashboardUID = queryString(query.dashboardUID);
  if (dashboardUID && annotationDashboardUid(annotation) !== dashboardUID) return false;
  const panelID = queryInteger(query.panelID ?? query.panelId);
  if (panelID !== undefined && panelID !== 0 && annotation.spec.panelID !== panelID) return false;
  const from = queryInteger(query.from);
  const to = queryInteger(query.to);
  const time = typeof annotation.spec.time === "number" ? annotation.spec.time : 0;
  if (from !== undefined && from > 0 && time < from) return false;
  if (to !== undefined && to > 0 && time > to) return false;
  const requestedTags = queryStrings(query.tag);
  const storedTags = Array.isArray(annotation.spec.tags) ? annotation.spec.tags : [];
  if (requestedTags.length > 0) {
    const tagMatches = requestedTags.map((tag) => storedTags.includes(tag));
    if (parseBool(query.tagsMatchAny) ? !tagMatches.some(Boolean) : !tagMatches.every(Boolean)) return false;
  }
  const requestedScopes = queryStrings(query.scope);
  const storedScopes = Array.isArray(annotation.spec.scopes) ? annotation.spec.scopes : [];
  if (requestedScopes.length > 0) {
    const scopeMatches = requestedScopes.map((scope) => storedScopes.includes(scope));
    const matchAny = query.scopesMatchAny === undefined || parseBool(query.scopesMatchAny);
    if (matchAny ? !scopeMatches.some(Boolean) : !scopeMatches.every(Boolean)) return false;
  }
  const createdBy = queryString(query.createdBy);
  if (createdBy && annotation.metadata.annotations[createdByKey] !== createdBy) return false;
  return true;
}

function decodeAnnotationContinue(value: string, limit: number): number {
  try {
    const decoded = Buffer.from(value, "base64").toString("utf8");
    const match = /^(\d+)\/(\d+)$/.exec(decoded);
    if (!match) throw new Error("invalid token");
    const offset = Number(match[1]);
    const tokenLimit = Number(match[2]);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(tokenLimit) || tokenLimit < 1) {
      throw new Error("invalid token");
    }
    if (tokenLimit !== limit) {
      throw new ResourceStoreError(400, "BadRequest", "The continue token limit does not match the request limit");
    }
    return offset;
  } catch (error) {
    if (error instanceof ResourceStoreError) throw error;
    throw new ResourceStoreError(400, "BadRequest", "The continue token is invalid");
  }
}

function encodeAnnotationContinue(offset: number, limit: number): string {
  return Buffer.from(`${offset}/${limit}`, "utf8").toString("base64");
}

export function registerAnnotationCustomRoutes(
  app: FastifyInstance,
  store: ResourceStore,
  authentication: AuthenticationService,
  users: UserStore,
  config: GrafanaConfig,
  teams?: TeamStore,
): void {
  for (const definition of annotationResourceDefinitions) {
    const base = `/apis/${definition.group}/${definition.version}/namespaces/:namespace`;
    app.get<{ Params: { namespace: string }; Querystring: AnnotationQuery & { continue?: string } }>(`${base}/search`, async (request, reply) => {
      const identity = await authenticateVersionedAnnotationRequest(request, reply, authentication, users, config, "read");
      if (!identity) return reply;
      try {
        const limitValue = queryInteger(request.query.limit);
        const limit = limitValue !== undefined && limitValue > 0 ? limitValue : 100;
        const deleted = queryString(request.query.deleted);
        const includeDeleted = deleted === "include" || deleted === "only";
        const legacyID = queryInteger(request.query.legacyID);
        const legacyUID = legacyID && legacyID > 0
          ? store.findLegacyAnnotationUidById(request.params.namespace, legacyID)
          : null;
        const matching = store.list(definition, request.params.namespace, { includeDeleted }).items
          .filter((annotation) => canAccessAnnotation(store, teams, identity, request.params.namespace, annotation, "read"))
          .filter((annotation) => !legacyID || annotation.metadata.name === legacyUID)
          .filter((annotation) => deleted === "only" ? annotationIsDeleted(annotation) : includeDeleted || !annotationIsDeleted(annotation))
          .filter((annotation) => versionedAnnotationMatches(annotation, request.query))
          .sort((left, right) => {
            const leftEnd = typeof left.spec.timeEnd === "number" ? left.spec.timeEnd : Number(left.spec.time) || 0;
            const rightEnd = typeof right.spec.timeEnd === "number" ? right.spec.timeEnd : Number(right.spec.time) || 0;
            return rightEnd - leftEnd || (Number(right.spec.time) || 0) - (Number(left.spec.time) || 0) ||
              left.metadata.name.localeCompare(right.metadata.name);
          });
        const continueToken = queryString(request.query.continue);
        const offset = continueToken ? decodeAnnotationContinue(continueToken, limit) : 0;
        const items = matching.slice(offset, offset + limit);
        const nextOffset = offset + items.length;
        const next = nextOffset < matching.length ? encodeAnnotationContinue(nextOffset, limit) : undefined;
        return reply.send({
          apiVersion: `${definition.group}/${definition.version}`,
          kind: `${definition.kind}List`,
          metadata: { ...(next ? { continue: next } : {}) },
          items,
        });
      } catch (error) {
        return legacyAnnotationFailure(reply, error);
      }
    });

    app.get<{ Params: { namespace: string }; Querystring: AnnotationQuery & { prefix?: string; contains?: string } }>(`${base}/tags`, async (request, reply) => {
      const identity = await authenticateVersionedAnnotationRequest(request, reply, authentication, users, config, "read");
      if (!identity) return reply;
      const prefix = queryString(request.query.prefix);
      const contains = queryString(request.query.contains);
      if (prefix && contains) return legacyError(reply, 400, "prefix and contains are mutually exclusive");
      const requestedLimit = queryInteger(request.query.limit);
      const limit = requestedLimit && requestedLimit > 0 ? requestedLimit : 100;
      const counts = new Map<string, number>();
      for (const annotation of store.list(definition, request.params.namespace).items) {
        if (!canAccessAnnotation(store, teams, identity, request.params.namespace, annotation, "read")) continue;
        const tags = Array.isArray(annotation.spec.tags) ? new Set(annotation.spec.tags) : new Set<string>();
        for (const tag of tags) {
          if (typeof tag !== "string") continue;
          if (prefix && !tag.startsWith(prefix)) continue;
          if (contains && !tag.toLocaleLowerCase().includes(contains.toLocaleLowerCase())) continue;
          counts.set(tag, (counts.get(tag) ?? 0) + 1);
        }
      }
      const tags = [...counts.entries()].sort(([left], [right]) => left.localeCompare(right)).slice(0, limit)
        .map(([tag, count]) => ({ tag, count }));
      return reply.send({ tags });
    });

    app.post<{ Params: { namespace: string }; Body: unknown }>(`${base}/graphite`, async (request, reply) => {
      const identity = await authenticateVersionedAnnotationRequest(request, reply, authentication, users, config, "write");
      if (!identity) return reply;
      const body = asRecord(request.body);
      if (!body) return legacyError(reply, 400, "bad request data");
      if (typeof body.what !== "string" || !body.what) return legacyError(reply, 400, "what field should not be empty");
      let tags: string[];
      if (typeof body.tags === "string") {
        tags = body.tags ? body.tags.split(" ") : [];
      } else if (Array.isArray(body.tags) && body.tags.every((tag) => typeof tag === "string")) {
        tags = body.tags as string[];
      } else {
        return legacyError(reply, 400, "tags must be a string or an array of strings");
      }
      if (body.when !== undefined && (!Number.isSafeInteger(body.when) || (body.when as number) < 0)) {
        return legacyError(reply, 400, "when must be a non-negative integer");
      }
      if (body.data !== undefined && typeof body.data !== "string") {
        return legacyError(reply, 400, "data must be a string");
      }
      const time = typeof body.when === "number" && body.when > 0 ? body.when * 1_000 : Date.now();
      const resourceBody = {
        apiVersion: `${definition.group}/${definition.version}`,
        kind: definition.kind,
        metadata: {
          generateName: "annotation-",
          annotations: {
            [createdByKey]: identity.user.uid,
            [updatedByKey]: identity.user.uid,
            [updatedTimestampKey]: new Date().toISOString(),
          },
        },
        spec: {
          time,
          text: `${body.what}${body.data ? `\n${body.data}` : ""}`,
          tags,
        },
      };
      validateAnnotationResourceBody(store, request.params.namespace, resourceBody, definition);
      const created = store.create(definition, request.params.namespace, resourceBody);
      store.getLegacyAnnotationId(request.params.namespace, created.metadata.name);
      return reply.send(created);
    });
  }
}
