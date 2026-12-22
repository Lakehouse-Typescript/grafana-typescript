import type { FastifyInstance } from "fastify";

import { ResourceStoreError, type ResourceDefinition } from "./resource-store.js";

const group = "logsdrilldown.grafana.app";
const alphaVersion = "v1alpha1";
const betaVersion = "v1beta1";

export const logsDrilldownDefinition: ResourceDefinition = {
  group,
  version: alphaVersion,
  resource: "logsdrilldowns",
  kind: "LogsDrilldown",
  collectionDelete: true,
  includeStatus: true,
  statusSubresource: true,
  validateSpec: validateLogsDrilldownSettings,
  prepareSpec: prepareLogsDrilldownSettings,
};

export const logsDrilldownDefaultsDefinition: ResourceDefinition = {
  ...logsDrilldownDefinition,
  resource: "logsdrilldowndefaults",
  kind: "LogsDrilldownDefaults",
};

export const logsDrilldownDefaultColumnsDefinition: ResourceDefinition = {
  group,
  version: betaVersion,
  resource: "logsdrilldowndefaultcolumns",
  kind: "LogsDrilldownDefaultColumns",
  collectionDelete: true,
  includeStatus: true,
  statusSubresource: true,
  validateSpec: validateDefaultColumnsSpec,
};

export const logsDrilldownDefaultLabelsDefinition: ResourceDefinition = {
  group,
  version: betaVersion,
  resource: "logsdrilldowndefaultlabels",
  kind: "LogsDrilldownDefaultLabels",
  collectionDelete: true,
  includeStatus: true,
  statusSubresource: true,
  validateSpec: validateDefaultLabelsSpec,
};

export const logsDrilldownResourceDefinitions = [
  logsDrilldownDefinition,
  logsDrilldownDefaultsDefinition,
  logsDrilldownDefaultColumnsDefinition,
  logsDrilldownDefaultLabelsDefinition,
] as const;

export function isLogsDrilldownDefinition(definition: ResourceDefinition): boolean {
  return definition.group === group && logsDrilldownResourceDefinitions.some((item) =>
    item.version === definition.version && item.resource === definition.resource,
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function invalid(field: string, message = `${field} does not match the Logs Drilldown resource schema`): never {
  throw new ResourceStoreError(422, "Invalid", message, { field });
}

function objectField(value: unknown, field: string): Record<string, unknown> {
  const object = asRecord(value);
  if (!object) {
    invalid(field, `${field} must be an object`);
  }
  return object;
}

function rejectUnknownFields(value: Record<string, unknown>, allowed: readonly string[], field: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      invalid(`${field}.${key}`, `${field}.${key} is not supported`);
    }
  }
}

function stringArray(value: unknown, field: string): void {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    invalid(field, `${field} must be an array of strings`);
  }
}

function validateLogsDrilldownSettings(spec: Record<string, unknown>): void {
  rejectUnknownFields(spec, ["defaultFields", "prettifyJSON", "wrapLogMessage", "interceptDismissed"], "spec");
  if (spec.defaultFields !== undefined) {
    stringArray(spec.defaultFields, "spec.defaultFields");
  }
  for (const field of ["prettifyJSON", "wrapLogMessage", "interceptDismissed"]) {
    if (typeof spec[field] !== "boolean") {
      invalid(`spec.${field}`, `spec.${field} must be a boolean`);
    }
  }
}

function prepareLogsDrilldownSettings(spec: Record<string, unknown>): Record<string, unknown> {
  return spec.defaultFields === undefined ? { ...spec, defaultFields: [] } : { ...spec };
}

function validateDefaultColumnsSpec(spec: Record<string, unknown>): void {
  rejectUnknownFields(spec, ["records"], "spec");
  if (!Array.isArray(spec.records)) {
    invalid("spec.records", "spec.records must be an array");
  }
  for (const [index, rawRecord] of spec.records.entries()) {
    const field = `spec.records[${index}]`;
    const record = objectField(rawRecord, field);
    rejectUnknownFields(record, ["columns", "labels"], field);
    stringArray(record.columns, `${field}.columns`);
    if (!Array.isArray(record.labels)) {
      invalid(`${field}.labels`, `${field}.labels must be an array`);
    }
    for (const [labelIndex, rawLabel] of record.labels.entries()) {
      const labelField = `${field}.labels[${labelIndex}]`;
      const label = objectField(rawLabel, labelField);
      rejectUnknownFields(label, ["key", "value"], labelField);
      if (typeof label.key !== "string") {
        invalid(`${labelField}.key`, `${labelField}.key must be a string`);
      }
      if (typeof label.value !== "string") {
        invalid(`${labelField}.value`, `${labelField}.value must be a string`);
      }
    }
  }
}

function validateDefaultLabelsSpec(spec: Record<string, unknown>): void {
  rejectUnknownFields(spec, ["records"], "spec");
  if (!Array.isArray(spec.records)) {
    invalid("spec.records", "spec.records must be an array");
  }
  for (const [index, rawRecord] of spec.records.entries()) {
    const field = `spec.records[${index}]`;
    const record = objectField(rawRecord, field);
    rejectUnknownFields(record, ["label", "values"], field);
    if (typeof record.label !== "string") {
      invalid(`${field}.label`, `${field}.label must be a string`);
    }
    stringArray(record.values, `${field}.values`);
  }
}

export function validateLogsDrilldownResourceBody(body: Record<string, unknown>, definition: ResourceDefinition): void {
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
  definition.validateSpec?.(spec);
}

function validateObjectValues(value: unknown, field: string): void {
  const entries = objectField(value, field);
  for (const [key, entry] of Object.entries(entries)) {
    if (!asRecord(entry)) {
      invalid(`${field}.${key}`, `${field}.${key} must be an object`);
    }
  }
}

export function validateLogsDrilldownStatus(status: Record<string, unknown>): void {
  rejectUnknownFields(status, ["operatorStates", "additionalFields"], "status");
  if (status.additionalFields !== undefined) {
    validateObjectValues(status.additionalFields, "status.additionalFields");
  }
  if (status.operatorStates === undefined) {
    return;
  }
  const states = objectField(status.operatorStates, "status.operatorStates");
  for (const [operatorId, rawState] of Object.entries(states)) {
    const field = `status.operatorStates.${operatorId}`;
    const state = objectField(rawState, field);
    rejectUnknownFields(state, ["lastEvaluation", "state", "descriptiveState", "details"], field);
    if (typeof state.lastEvaluation !== "string" ||
        !["success", "in_progress", "failed"].includes(String(state.state))) {
      invalid(field, `${field} requires a lastEvaluation string and a supported state`);
    }
    if (state.descriptiveState !== undefined && typeof state.descriptiveState !== "string") {
      invalid(`${field}.descriptiveState`, `${field}.descriptiveState must be a string`);
    }
    if (state.details !== undefined) {
      validateObjectValues(state.details, `${field}.details`);
    }
  }
}

export function registerLogsDrilldownDiscovery(app: FastifyInstance): void {
  for (const version of [alphaVersion, betaVersion]) {
    const path = `/apis/${group}/${version}`;
    const definitions = logsDrilldownResourceDefinitions.filter((definition) => definition.version === version);
    const discovery = async () => ({
      apiVersion: "v1",
      kind: "APIResourceList",
      groupVersion: `${group}/${version}`,
      resources: definitions.flatMap((definition) => [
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
    });
    app.get(path, discovery);
    app.get(`${path}/`, discovery);
  }
}
