import type { FastifyInstance } from "fastify";

import { ResourceStoreError, type ResourceDefinition } from "./resource-store.js";

const group = "correlations.grafana.app";
const version = "v0alpha1";
const resource = "correlations";
const kind = "Correlation";
const sourceReferenceLabel = "correlations.grafana.app/sourceDS-ref";
const sourceProvisionedLabel = "correlations.grafana.app/sourceDSProv-ref";

export const correlationDefinition: ResourceDefinition = {
  group,
  version,
  resource,
  kind,
  collectionDelete: true,
  selectableFields: [
    "spec.source.name",
    "spec.source.group",
    "spec.target.name",
    "spec.target.group",
  ],
  emptyStringSelectableFields: ["spec.target.name", "spec.target.group"],
  validateSpec: validateCorrelationSpec,
  prepareSpec: prepareCorrelationSpec,
  prepareLabels(labels, annotations, spec) {
    const source = asRecord(spec.source);
    const sourceRef = `${String(source?.group ?? "")}.${String(source?.name ?? "")}`;
    const isProvisioned = Boolean(annotations["grafana.app/managedBy"]);
    return {
      ...labels,
      [sourceReferenceLabel]: sourceRef,
      [sourceProvisionedLabel]: `${sourceRef}.${isProvisioned}`,
    };
  },
};

export function isCorrelationDefinition(definition: ResourceDefinition): boolean {
  return definition.group === group && definition.resource === resource;
}

export function registerCorrelationDiscovery(app: FastifyInstance): void {
  const path = `/apis/${group}/${version}`;
  const discovery = async () => ({
    apiVersion: "v1",
    kind: "APIResourceList",
    groupVersion: `${group}/${version}`,
    resources: [{
      name: resource,
      singularName: "correlation",
      namespaced: true,
      kind,
      verbs: ["create", "delete", "deletecollection", "get", "list", "patch", "update"],
      shortNames: [],
    }],
  });
  app.get(path, discovery);
  app.get(`${path}/`, discovery);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function invalid(field: string, message = `${field} does not match the correlation resource schema`): never {
  throw new ResourceStoreError(422, "Invalid", message, { field });
}

function rejectUnknownFields(value: Record<string, unknown>, allowed: readonly string[], field: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      invalid(`${field}.${key}`, `${field}.${key} is not supported`);
    }
  }
}

function validateDataSourceRef(value: unknown, field: string): void {
  const reference = asRecord(value);
  if (!reference) {
    invalid(field, `${field} must be an object`);
  }
  rejectUnknownFields(reference, ["group", "name"], field);
  if (typeof reference.group !== "string") {
    invalid(`${field}.group`, `${field}.group must be a string`);
  }
  if (typeof reference.name !== "string") {
    invalid(`${field}.name`, `${field}.name must be a string`);
  }
}

export function validateCorrelationSpec(spec: Record<string, unknown>): void {
  rejectUnknownFields(spec, ["type", "source", "target", "description", "label", "config"], "spec");
  if (spec.type !== "query" && spec.type !== "external") {
    invalid("spec.type", "spec.type must be query or external");
  }
  validateDataSourceRef(spec.source, "spec.source");
  if (spec.target !== undefined && spec.target !== null) {
    validateDataSourceRef(spec.target, "spec.target");
  }
  if (spec.description !== undefined && typeof spec.description !== "string") {
    invalid("spec.description", "spec.description must be a string");
  }
  if (typeof spec.label !== "string") {
    invalid("spec.label", "spec.label must be a string");
  }

  const config = asRecord(spec.config);
  if (!config) {
    invalid("spec.config", "spec.config must be an object");
  }
  rejectUnknownFields(config, ["field", "target", "transformations"], "spec.config");
  if (typeof config.field !== "string") {
    invalid("spec.config.field", "spec.config.field must be a string");
  }
  if (!asRecord(config.target)) {
    invalid("spec.config.target", "spec.config.target must be an object");
  }
  if (config.transformations === undefined) {
    return;
  }
  if (!Array.isArray(config.transformations)) {
    invalid("spec.config.transformations", "spec.config.transformations must be an array");
  }
  for (const [index, rawTransformation] of config.transformations.entries()) {
    const field = `spec.config.transformations[${index}]`;
    const transformation = asRecord(rawTransformation);
    if (!transformation) {
      invalid(field, `${field} must be an object`);
    }
    rejectUnknownFields(transformation, ["type", "expression", "field", "mapValue"], field);
    if (transformation.type !== "regex" && transformation.type !== "logfmt") {
      invalid(`${field}.type`, `${field}.type must be regex or logfmt`);
    }
    for (const key of ["expression", "field", "mapValue"]) {
      if (transformation[key] !== undefined && typeof transformation[key] !== "string") {
        invalid(`${field}.${key}`, `${field}.${key} must be a string`);
      }
    }
  }
}

function prepareCorrelationSpec(spec: Record<string, unknown>): Record<string, unknown> {
  if (spec.target !== null) {
    return { ...spec };
  }
  const { target: _target, ...prepared } = spec;
  return prepared;
}

export function validateCorrelationResourceBody(body: Record<string, unknown>, definition: ResourceDefinition): void {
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
  if (body.status !== undefined) {
    invalid("status", "status is not supported for Correlation");
  }
  validateCorrelationSpec(spec);
}
