import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import type { AuthenticatedIdentity } from "../identity/authentication.js";
import { ResourceStoreError, type ResourceDefinition } from "./resource-store.js";

const group = "historian.alerting.grafana.app";
const version = "v0alpha1";

export const historianDummyDefinition: ResourceDefinition = {
  group,
  version,
  resource: "dummys",
  kind: "Dummy",
  collectionDelete: true,
  includeStatus: true,
  statusSubresource: true,
  selectableFields: ["spec.dummyField"],
  searchableFields: { dummyField: "spec.dummyField" },
  defaultSearchField: "name",
  validateSpec: validateHistorianDummySpec,
};

export type NotificationOutcome = "success" | "error";
export type NotificationStatus = "firing" | "resolved";
export type NotificationMatcherType = "=" | "!=" | "=~" | "!~";

export interface NotificationMatcher {
  type: NotificationMatcherType;
  label: string;
  value: string;
}

export interface NotificationQueryRequest {
  from?: string;
  groupBy?: {
    receiver: boolean;
    integration: boolean;
    integrationIndex: boolean;
    status: boolean;
    outcome: boolean;
    error: boolean;
    ruleUID: boolean;
  };
  groupLabels?: NotificationMatcher[];
  labels?: NotificationMatcher[];
  limit?: number;
  outcome?: NotificationOutcome;
  receiver?: string;
  ruleUID?: string;
  status?: NotificationStatus;
  step?: number;
  to?: string;
  type?: "entries" | "counts" | "range_counts";
}

export interface NotificationAlert {
  status: string;
  labels: Record<string, string>;
  annotations: Record<string, string>;
  startsAt: string;
  endsAt: string;
  enrichments?: Record<string, unknown>;
}

export interface NotificationEntry {
  timestamp: string;
  uuid: string;
  receiver: string;
  integration: string;
  integrationIndex: number;
  status: NotificationStatus;
  outcome: NotificationOutcome;
  groupLabels: Record<string, string>;
  ruleUIDs: string[];
  alertCount: number;
  alerts: NotificationAlert[];
  retry: boolean;
  duration: number;
  pipelineTime: string;
  groupKey: string;
  error?: string;
}

export interface NotificationCount {
  count: number;
  values: Array<{ timestamp: number; count: number }>;
  error?: string;
  integration?: string;
  integrationIndex?: number;
  outcome?: NotificationOutcome;
  receiver?: string;
  ruleUID?: string;
  status?: NotificationStatus;
}

export interface NotificationQueryResponse {
  entries: NotificationEntry[];
  counts: NotificationCount[];
}

export interface NotificationAlertsRequest {
  from?: string;
  limit?: number;
  to?: string;
  uuid?: string;
}

export interface NotificationAlertsResponse {
  alerts: NotificationAlert[];
}

export interface HistorianQueryContext {
  identity: AuthenticatedIdentity;
}

export interface HistorianQueryProvider {
  queryAlertStateHistory(context: HistorianQueryContext, query: URLSearchParams): Promise<unknown>;
  queryNotifications(context: HistorianQueryContext, query: NotificationQueryRequest): Promise<NotificationQueryResponse>;
  queryNotificationAlerts(
    context: HistorianQueryContext,
    query: NotificationAlertsRequest,
  ): Promise<NotificationAlertsResponse>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function invalid(field: string, message = `${field} does not match the Historian API schema`): never {
  throw new ResourceStoreError(422, "Invalid", message, { field });
}

function rejectUnknownFields(value: Record<string, unknown>, allowed: readonly string[], field: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      invalid(`${field}.${key}`, `${field}.${key} is not supported`);
    }
  }
}

function requireFields(value: Record<string, unknown>, required: readonly string[], field: string): void {
  for (const key of required) {
    if (!Object.hasOwn(value, key)) {
      invalid(`${field}.${key}`, `${field}.${key} is required`);
    }
  }
}

function validateString(value: unknown, field: string): void {
  if (typeof value !== "string") {
    invalid(field, `${field} must be a string`);
  }
}

function validateInteger(value: unknown, field: string): void {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    invalid(field, `${field} must be an integer`);
  }
}

function validateDateTime(value: unknown, field: string): void {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
    !Number.isFinite(Date.parse(value))
  ) {
    invalid(field, `${field} must be an RFC 3339 date-time`);
  }
}

export function isHistorianDummyDefinition(definition: ResourceDefinition): boolean {
  return definition.group === group && definition.version === version && definition.resource === "dummys";
}

export function validateHistorianDummySpec(spec: Record<string, unknown>): void {
  rejectUnknownFields(spec, ["dummyField"], "spec");
  requireFields(spec, ["dummyField"], "spec");
  validateInteger(spec.dummyField, "spec.dummyField");
}

export function validateHistorianDummyStatus(status: Record<string, unknown>): void {
  rejectUnknownFields(status, ["additionalFields", "operatorStates"], "status");
  if (status.additionalFields !== undefined && !asRecord(status.additionalFields)) {
    invalid("status.additionalFields", "status.additionalFields must be an object");
  }
  if (status.operatorStates === undefined) {
    return;
  }
  const operatorStates = asRecord(status.operatorStates);
  if (!operatorStates) {
    invalid("status.operatorStates", "status.operatorStates must be an object");
  }
  for (const [key, value] of Object.entries(operatorStates)) {
    const field = `status.operatorStates.${key}`;
    const operator = asRecord(value);
    if (!operator) {
      invalid(field, `${field} must be an object`);
    }
    rejectUnknownFields(operator, ["lastEvaluation", "state", "descriptiveState", "details"], field);
    requireFields(operator, ["lastEvaluation", "state"], field);
    validateString(operator.lastEvaluation, `${field}.lastEvaluation`);
    if (operator.state !== "success" && operator.state !== "in_progress" && operator.state !== "failed") {
      invalid(`${field}.state`, `${field}.state must be success, in_progress, or failed`);
    }
    if (operator.descriptiveState !== undefined) {
      validateString(operator.descriptiveState, `${field}.descriptiveState`);
    }
    if (operator.details !== undefined && !asRecord(operator.details)) {
      invalid(`${field}.details`, `${field}.details must be an object`);
    }
  }
}

export function validateHistorianDummyResourceBody(body: Record<string, unknown>): void {
  if (body.apiVersion !== `${group}/${version}` || body.kind !== historianDummyDefinition.kind) {
    throw new ResourceStoreError(400, "Invalid", "apiVersion and kind must identify Dummy", {
      apiVersion: `${group}/${version}`,
      kind: historianDummyDefinition.kind,
    });
  }
  if (!asRecord(body.metadata)) {
    invalid("metadata", "metadata must be an object");
  }
  const spec = asRecord(body.spec);
  if (!spec) {
    invalid("spec", "spec must be an object");
  }
  validateHistorianDummySpec(spec);
  if (body.status !== undefined) {
    const status = asRecord(body.status);
    if (!status) {
      invalid("status", "status must be an object");
    }
    validateHistorianDummyStatus(status);
  }
}

function validateNotificationMatcher(value: unknown, field: string): void {
  const matcher = asRecord(value);
  if (!matcher) {
    invalid(field, `${field} must be an object`);
  }
  rejectUnknownFields(matcher, ["type", "label", "value"], field);
  requireFields(matcher, ["type", "label", "value"], field);
  if (matcher.type !== "=" && matcher.type !== "!=" && matcher.type !== "=~" && matcher.type !== "!~") {
    invalid(`${field}.type`, `${field}.type must be =, !=, =~, or !~`);
  }
  validateString(matcher.label, `${field}.label`);
  validateString(matcher.value, `${field}.value`);
}

function validateMatchers(value: unknown, field: string): void {
  if (!Array.isArray(value)) {
    invalid(field, `${field} must be an array`);
  }
  value.forEach((matcher, index) => validateNotificationMatcher(matcher, `${field}[${index}]`));
}

function validateGroupBy(value: unknown, field: string): void {
  const groupBy = asRecord(value);
  if (!groupBy) {
    invalid(field, `${field} must be an object`);
  }
  const fields = ["receiver", "integration", "integrationIndex", "status", "outcome", "error", "ruleUID"];
  rejectUnknownFields(groupBy, fields, field);
  requireFields(groupBy, fields, field);
  for (const key of fields) {
    if (typeof groupBy[key] !== "boolean") {
      invalid(`${field}.${key}`, `${field}.${key} must be a boolean`);
    }
  }
}

export function validateNotificationQueryRequest(value: unknown): NotificationQueryRequest {
  const query = asRecord(value);
  if (!query) {
    throw new ResourceStoreError(400, "Invalid", "The notification query body must be an object");
  }
  const fields = [
    "from", "groupBy", "groupLabels", "labels", "limit", "outcome", "receiver", "ruleUID", "status", "step", "to", "type",
  ];
  rejectUnknownFields(query, fields, "body");
  for (const field of ["from", "to"]) {
    if (query[field] !== undefined) {
      validateDateTime(query[field], `body.${field}`);
    }
  }
  if (query.groupBy !== undefined) {
    validateGroupBy(query.groupBy, "body.groupBy");
  }
  for (const field of ["groupLabels", "labels"]) {
    if (query[field] !== undefined) {
      validateMatchers(query[field], `body.${field}`);
    }
  }
  for (const field of ["limit", "step"]) {
    if (query[field] !== undefined) {
      validateInteger(query[field], `body.${field}`);
    }
  }
  if (query.outcome !== undefined && query.outcome !== "success" && query.outcome !== "error") {
    invalid("body.outcome", "body.outcome must be success or error");
  }
  for (const field of ["receiver", "ruleUID"]) {
    if (query[field] !== undefined) {
      validateString(query[field], `body.${field}`);
    }
  }
  if (query.status !== undefined && query.status !== "firing" && query.status !== "resolved") {
    invalid("body.status", "body.status must be firing or resolved");
  }
  if (query.type !== undefined && query.type !== "entries" && query.type !== "counts" && query.type !== "range_counts") {
    invalid("body.type", "body.type must be entries, counts, or range_counts");
  }
  return query as NotificationQueryRequest;
}

export function validateNotificationAlertsRequest(value: unknown): NotificationAlertsRequest {
  const query = asRecord(value);
  if (!query) {
    throw new ResourceStoreError(400, "Invalid", "The notification alerts body must be an object");
  }
  rejectUnknownFields(query, ["from", "limit", "to", "uuid"], "body");
  for (const field of ["from", "to"]) {
    if (query[field] !== undefined) {
      validateDateTime(query[field], `body.${field}`);
    }
  }
  if (query.limit !== undefined) {
    validateInteger(query.limit, "body.limit");
  }
  if (query.uuid !== undefined) {
    validateString(query.uuid, "body.uuid");
  }
  return query as NotificationAlertsRequest;
}

export function registerHistorianDiscovery(app: FastifyInstance): void {
  const path = `/apis/${group}/${version}`;
  const discovery = async (_request: FastifyRequest, reply: FastifyReply) => reply.send({
    apiVersion: "v1",
    kind: "APIResourceList",
    groupVersion: `${group}/${version}`,
    resources: [
      {
        name: historianDummyDefinition.resource,
        singularName: "dummy",
        namespaced: true,
        kind: historianDummyDefinition.kind,
        verbs: ["create", "delete", "deletecollection", "get", "list", "patch", "update"],
        shortNames: [],
      },
      {
        name: `${historianDummyDefinition.resource}/status`,
        singularName: "",
        namespaced: true,
        kind: historianDummyDefinition.kind,
        verbs: ["get", "patch", "update"],
        shortNames: [],
      },
    ],
  });
  app.get(path, discovery);
  app.get(`${path}/`, discovery);
}
