import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import { ResourceStoreError, type ResourceDefinition } from "./resource-store.js";

const group = "investigations.grafana.app";
const version = "v0alpha1";

export const investigationDefinition: ResourceDefinition = {
  group,
  version,
  resource: "investigations",
  kind: "Investigation",
  collectionDelete: true,
  includeStatus: true,
  prepareStatus: (status) => ({ ...status }),
  writeStatusOnReplace: true,
};

export const investigationIndexDefinition: ResourceDefinition = {
  group,
  version,
  resource: "investigationindexes",
  kind: "InvestigationIndex",
  collectionDelete: true,
  includeStatus: true,
  prepareStatus: (status) => ({ ...status }),
  writeStatusOnReplace: true,
};

export interface InvestigationPerson {
  uid: string;
  name: string;
  gravatarUrl: string;
}

export interface InvestigationViewMode {
  mode: string;
  showComments: boolean;
  showTooltips: boolean;
}

export interface InvestigationCollectable {
  id: string;
  createdAt: string;
  title: string;
  origin: string;
  type: string;
  queries: string[];
  timeRange: {
    from: string;
    to: string;
    raw: { from: string; to: string };
  };
  datasource: { uid: string };
  url: string;
  note: string;
  noteUpdatedAt: string;
  fieldConfig: string;
  logoPath?: string;
}

export interface InvestigationSpec {
  title: string;
  createdByProfile: InvestigationPerson;
  hasCustomName: boolean;
  isFavorite: boolean;
  overviewNote: string;
  overviewNoteUpdatedAt: string;
  collectables: InvestigationCollectable[];
  viewMode: InvestigationViewMode;
}

export interface InvestigationIndexSpec {
  title: string;
  owner: InvestigationPerson;
  investigationSummaries: Array<{
    title: string;
    createdByProfile: InvestigationPerson;
    hasCustomName: boolean;
    isFavorite: boolean;
    overviewNote: string;
    overviewNoteUpdatedAt: string;
    viewMode: InvestigationViewMode;
    collectableSummaries: Array<{
      id: string;
      title: string;
      logoPath: string;
      origin: string;
    }>;
  }>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function invalid(field: string, message = `${field} does not match the Investigation resource schema`): never {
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

function validateBoolean(value: unknown, field: string): void {
  if (typeof value !== "boolean") {
    invalid(field, `${field} must be a boolean`);
  }
}

function validatePerson(value: unknown, field: string): void {
  const person = asRecord(value);
  if (!person) {
    invalid(field, `${field} must be an object`);
  }
  rejectUnknownFields(person, ["uid", "name", "gravatarUrl"], field);
  requireFields(person, ["uid", "name", "gravatarUrl"], field);
  for (const key of ["uid", "name", "gravatarUrl"]) {
    validateString(person[key], `${field}.${key}`);
  }
}

function validateViewMode(value: unknown, field: string): void {
  const viewMode = asRecord(value);
  if (!viewMode) {
    invalid(field, `${field} must be an object`);
  }
  rejectUnknownFields(viewMode, ["mode", "showComments", "showTooltips"], field);
  requireFields(viewMode, ["mode", "showComments", "showTooltips"], field);
  validateString(viewMode.mode, `${field}.mode`);
  validateBoolean(viewMode.showComments, `${field}.showComments`);
  validateBoolean(viewMode.showTooltips, `${field}.showTooltips`);
}

function validateCommonInvestigationSummary(value: unknown, field: string): void {
  const summary = asRecord(value);
  if (!summary) {
    invalid(field, `${field} must be an object`);
  }
  const required = [
    "title",
    "createdByProfile",
    "hasCustomName",
    "isFavorite",
    "overviewNote",
    "overviewNoteUpdatedAt",
    "viewMode",
  ];
  rejectUnknownFields(summary, [...required, "collectableSummaries"], field);
  requireFields(summary, required, field);
  validateString(summary.title, `${field}.title`);
  validatePerson(summary.createdByProfile, `${field}.createdByProfile`);
  validateBoolean(summary.hasCustomName, `${field}.hasCustomName`);
  validateBoolean(summary.isFavorite, `${field}.isFavorite`);
  validateString(summary.overviewNote, `${field}.overviewNote`);
  validateString(summary.overviewNoteUpdatedAt, `${field}.overviewNoteUpdatedAt`);
  validateViewMode(summary.viewMode, `${field}.viewMode`);
}

function validateInvestigationSpec(spec: Record<string, unknown>): void {
  const fields = [
    "title",
    "createdByProfile",
    "hasCustomName",
    "isFavorite",
    "overviewNote",
    "overviewNoteUpdatedAt",
    "collectables",
    "viewMode",
  ];
  rejectUnknownFields(spec, fields, "spec");
  requireFields(spec, fields, "spec");
  validateString(spec.title, "spec.title");
  validatePerson(spec.createdByProfile, "spec.createdByProfile");
  validateBoolean(spec.hasCustomName, "spec.hasCustomName");
  validateBoolean(spec.isFavorite, "spec.isFavorite");
  validateString(spec.overviewNote, "spec.overviewNote");
  validateString(spec.overviewNoteUpdatedAt, "spec.overviewNoteUpdatedAt");
  validateViewMode(spec.viewMode, "spec.viewMode");
  if (!Array.isArray(spec.collectables)) {
    invalid("spec.collectables", "spec.collectables must be an array");
  }
  spec.collectables.forEach((value, index) => validateCollectable(value, `spec.collectables[${index}]`));
}

function validateCollectable(value: unknown, field: string): void {
  const collectable = asRecord(value);
  if (!collectable) {
    invalid(field, `${field} must be an object`);
  }
  const required = [
    "id",
    "createdAt",
    "title",
    "origin",
    "type",
    "queries",
    "timeRange",
    "datasource",
    "url",
    "note",
    "noteUpdatedAt",
    "fieldConfig",
  ];
  rejectUnknownFields(collectable, [...required, "logoPath"], field);
  requireFields(collectable, required, field);
  for (const key of ["id", "createdAt", "title", "origin", "type", "url", "note", "noteUpdatedAt", "fieldConfig"]) {
    validateString(collectable[key], `${field}.${key}`);
  }
  if (collectable.logoPath !== undefined) {
    validateString(collectable.logoPath, `${field}.logoPath`);
  }
  if (!Array.isArray(collectable.queries)) {
    invalid(`${field}.queries`, `${field}.queries must be an array`);
  }
  collectable.queries.forEach((query, index) => validateString(query, `${field}.queries[${index}]`));

  const datasource = asRecord(collectable.datasource);
  if (!datasource) {
    invalid(`${field}.datasource`, `${field}.datasource must be an object`);
  }
  rejectUnknownFields(datasource, ["uid"], `${field}.datasource`);
  requireFields(datasource, ["uid"], `${field}.datasource`);
  validateString(datasource.uid, `${field}.datasource.uid`);

  const timeRange = asRecord(collectable.timeRange);
  if (!timeRange) {
    invalid(`${field}.timeRange`, `${field}.timeRange must be an object`);
  }
  rejectUnknownFields(timeRange, ["from", "to", "raw"], `${field}.timeRange`);
  requireFields(timeRange, ["from", "to", "raw"], `${field}.timeRange`);
  validateString(timeRange.from, `${field}.timeRange.from`);
  validateString(timeRange.to, `${field}.timeRange.to`);
  const raw = asRecord(timeRange.raw);
  if (!raw) {
    invalid(`${field}.timeRange.raw`, `${field}.timeRange.raw must be an object`);
  }
  rejectUnknownFields(raw, ["from", "to"], `${field}.timeRange.raw`);
  requireFields(raw, ["from", "to"], `${field}.timeRange.raw`);
  validateString(raw.from, `${field}.timeRange.raw.from`);
  validateString(raw.to, `${field}.timeRange.raw.to`);
}

function validateInvestigationIndexSpec(spec: Record<string, unknown>): void {
  const fields = ["title", "owner", "investigationSummaries"];
  rejectUnknownFields(spec, fields, "spec");
  requireFields(spec, fields, "spec");
  validateString(spec.title, "spec.title");
  validatePerson(spec.owner, "spec.owner");
  if (!Array.isArray(spec.investigationSummaries)) {
    invalid("spec.investigationSummaries", "spec.investigationSummaries must be an array");
  }
  spec.investigationSummaries.forEach((value, index) => {
    const field = `spec.investigationSummaries[${index}]`;
    const summary = asRecord(value);
    if (!summary) {
      invalid(field, `${field} must be an object`);
    }
    validateCommonInvestigationSummary(value, field);
    if (!Array.isArray(summary.collectableSummaries)) {
      invalid(`${field}.collectableSummaries`, `${field}.collectableSummaries must be an array`);
    }
    summary.collectableSummaries.forEach((entry, collectableIndex) => {
      const collectableField = `${field}.collectableSummaries[${collectableIndex}]`;
      const collectable = asRecord(entry);
      if (!collectable) {
        invalid(collectableField, `${collectableField} must be an object`);
      }
      const collectableFields = ["id", "title", "logoPath", "origin"];
      rejectUnknownFields(collectable, collectableFields, collectableField);
      requireFields(collectable, collectableFields, collectableField);
      for (const key of collectableFields) {
        validateString(collectable[key], `${collectableField}.${key}`);
      }
    });
  });
}

function validateStatus(value: unknown, field: string): void {
  const status = asRecord(value);
  if (!status) {
    invalid(field, `${field} must be an object`);
  }
  rejectUnknownFields(status, ["additionalFields", "operatorStates"], field);
  if (status.additionalFields !== undefined) {
    const additionalFields = asRecord(status.additionalFields);
    if (!additionalFields) {
      invalid(`${field}.additionalFields`, `${field}.additionalFields must be an object`);
    }
    for (const [key, value] of Object.entries(additionalFields)) {
      if (!asRecord(value)) {
        invalid(`${field}.additionalFields.${key}`, `${field}.additionalFields.${key} must be an object`);
      }
    }
  }
  if (status.operatorStates !== undefined) {
    const operatorStates = asRecord(status.operatorStates);
    if (!operatorStates) {
      invalid(`${field}.operatorStates`, `${field}.operatorStates must be an object`);
    }
    for (const [key, value] of Object.entries(operatorStates)) {
      const operatorField = `${field}.operatorStates.${key}`;
      const operatorState = asRecord(value);
      if (!operatorState) {
        invalid(operatorField, `${operatorField} must be an object`);
      }
      const allowed = ["lastEvaluation", "state", "descriptiveState", "details"];
      rejectUnknownFields(operatorState, allowed, operatorField);
      requireFields(operatorState, ["lastEvaluation", "state"], operatorField);
      validateString(operatorState.lastEvaluation, `${operatorField}.lastEvaluation`);
      validateString(operatorState.state, `${operatorField}.state`);
      if (operatorState.descriptiveState !== undefined) {
        validateString(operatorState.descriptiveState, `${operatorField}.descriptiveState`);
      }
      if (operatorState.details !== undefined && !asRecord(operatorState.details)) {
        invalid(`${operatorField}.details`, `${operatorField}.details must be an object`);
      }
    }
  }
}

export function validateInvestigationStatus(status: Record<string, unknown>): void {
  validateStatus(status, "status");
}

export function validateInvestigationResourceBody(body: Record<string, unknown>, definition: ResourceDefinition): void {
  if (body.apiVersion !== `${definition.group}/${definition.version}` || body.kind !== definition.kind) {
    throw new ResourceStoreError(400, "Invalid", `apiVersion and kind must identify ${definition.kind}`, {
      apiVersion: `${definition.group}/${definition.version}`,
      kind: definition.kind,
    });
  }
  if (!asRecord(body.metadata)) {
    invalid("metadata", "metadata must be an object");
  }
  const spec = asRecord(body.spec);
  if (!spec) {
    invalid("spec", "spec must be an object");
  }
  if (!Object.hasOwn(body, "status")) {
    invalid("status", "status is required");
  }
  if (definition.resource === investigationDefinition.resource) {
    validateInvestigationSpec(spec);
  } else if (definition.resource === investigationIndexDefinition.resource) {
    validateInvestigationIndexSpec(spec);
  } else {
    throw new ResourceStoreError(500, "InternalError", "Unknown Investigation resource definition");
  }
  validateStatus(body.status, "status");
}

export function registerInvestigationsDiscovery(app: FastifyInstance): void {
  const path = `/apis/${group}/${version}`;
  const discovery = async (_request: FastifyRequest, reply: FastifyReply) => reply.send({
    apiVersion: "v1",
    kind: "APIResourceList",
    groupVersion: `${group}/${version}`,
    resources: [
      {
        name: investigationDefinition.resource,
        singularName: "investigation",
        namespaced: true,
        kind: investigationDefinition.kind,
        verbs: ["create", "delete", "deletecollection", "get", "list", "patch", "update"],
        shortNames: [],
      },
      {
        name: investigationIndexDefinition.resource,
        singularName: "investigationindex",
        namespaced: true,
        kind: investigationIndexDefinition.kind,
        verbs: ["create", "delete", "deletecollection", "get", "list", "patch", "update"],
        shortNames: [],
      },
    ],
  });
  app.get(path, discovery);
  app.get(`${path}/`, discovery);
}
