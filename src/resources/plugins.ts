import { randomBytes } from "node:crypto";

import type { ResourceDefinition } from "./resource-store.js";
import { ResourceStoreError } from "./resource-store.js";

const pluginGroup = "plugins.grafana.app";
const pluginVersion = "v0alpha1";

export const pluginDefinition: ResourceDefinition = {
  group: pluginGroup,
  version: pluginVersion,
  resource: "plugins",
  kind: "Plugin",
  collectionDelete: true,
  includeStatus: true,
  statusSubresource: true,
};

export interface PluginMetadataReference {
  id: string;
  version: string;
  parentId?: string;
}

export interface PluginMetadataProvider {
  resolve(
    reference: PluginMetadataReference,
  ): Record<string, unknown> | null | undefined | Promise<Record<string, unknown> | null | undefined>;
}

function metadataKey(reference: PluginMetadataReference): string {
  return JSON.stringify([reference.id, reference.version, reference.parentId ?? ""]);
}

export class PluginMetaRegistry implements PluginMetadataProvider {
  private readonly metadata = new Map<string, Record<string, unknown>>();

  register(reference: PluginMetadataReference, spec: Record<string, unknown>): this {
    if (!reference.id || !reference.version || !spec || typeof spec !== "object" || Array.isArray(spec)) {
      throw new TypeError("Plugin metadata requires an ID, version, and spec object");
    }
    this.metadata.set(metadataKey(reference), structuredClone(spec));
    return this;
  }

  unregister(reference: PluginMetadataReference): boolean {
    return this.metadata.delete(metadataKey(reference));
  }

  resolve(reference: PluginMetadataReference): Record<string, unknown> | undefined {
    const spec = this.metadata.get(metadataKey(reference));
    return spec ? structuredClone(spec) : undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function invalid(field: string, message = `${field} does not match the Plugin resource schema`): never {
  throw new ResourceStoreError(422, "Invalid", message, { field });
}

function validateOperatorState(value: unknown, field: string): void {
  const state = asRecord(value);
  if (!state) {
    invalid(field, `${field} must be an object`);
  }
  for (const key of Object.keys(state)) {
    if (!["lastEvaluation", "state", "descriptiveState", "details"].includes(key)) {
      invalid(`${field}.${key}`, `${field}.${key} is not supported`);
    }
  }
  if (typeof state.lastEvaluation !== "string") {
    invalid(`${field}.lastEvaluation`, `${field}.lastEvaluation must be a string`);
  }
  if (!(state.state === "success" || state.state === "in_progress" || state.state === "failed")) {
    invalid(`${field}.state`, `${field}.state must be success, in_progress, or failed`);
  }
  if (state.descriptiveState !== undefined && typeof state.descriptiveState !== "string") {
    invalid(`${field}.descriptiveState`, `${field}.descriptiveState must be a string`);
  }
  if (state.details !== undefined && !asRecord(state.details)) {
    invalid(`${field}.details`, `${field}.details must be an object`);
  }
}

export function validatePluginResourceBody(body: Record<string, unknown>): void {
  const metadata = asRecord(body.metadata);
  const spec = asRecord(body.spec);
  if (!metadata || !spec) {
    invalid("body", "metadata and spec are required objects");
  }
  const resourceName = metadata.name;
  if (resourceName !== undefined && typeof resourceName !== "string") {
    invalid("metadata.name", "metadata.name must be a string");
  }
  if (spec.id === undefined || spec.id === "") {
    let normalizedName = typeof resourceName === "string" && resourceName.length > 0 ? resourceName : undefined;
    if (!normalizedName && typeof metadata.generateName === "string") {
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(metadata.generateName)) {
        invalid("metadata.generateName", "metadata.generateName must be 1 to 32 letters, numbers, underscores, or hyphens");
      }
      normalizedName = `${metadata.generateName}${randomBytes(4).toString("hex")}`;
      metadata.name = normalizedName;
      delete metadata.generateName;
    }
    if (!normalizedName) {
      invalid("spec.id", "spec.id or metadata.name is required");
    }
    spec.id = normalizedName;
  }
  if (typeof spec.id !== "string" || spec.id.length === 0) {
    invalid("spec.id", "spec.id must be a non-empty string");
  }
  if (typeof spec.version !== "string" || spec.version.length === 0) {
    invalid("spec.version", "spec.version must be a non-empty string");
  }
  for (const key of Object.keys(spec)) {
    if (!["id", "version", "url", "parentId"].includes(key)) {
      invalid(`spec.${key}`, `spec.${key} is not supported`);
    }
  }
  for (const key of ["url", "parentId"] as const) {
    if (spec[key] !== undefined && typeof spec[key] !== "string") {
      invalid(`spec.${key}`, `spec.${key} must be a string`);
    }
  }

  const status = asRecord(body.status);
  if (body.status !== undefined && !status) {
    invalid("status", "status must be an object");
  }
  if (!status) {
    return;
  }
  for (const key of Object.keys(status)) {
    if (!["operatorStates", "additionalFields"].includes(key)) {
      invalid(`status.${key}`, `status.${key} is not supported`);
    }
  }
  for (const field of ["operatorStates", "additionalFields"] as const) {
    if (status[field] === undefined) {
      continue;
    }
    const values = asRecord(status[field]);
    if (!values) {
      invalid(`status.${field}`, `status.${field} must be an object`);
    }
    if (field === "operatorStates") {
      for (const [name, state] of Object.entries(values)) {
        validateOperatorState(state, `status.operatorStates.${name}`);
      }
    }
  }
}

export function validatePluginStatus(status: Record<string, unknown>): void {
  validatePluginResourceBody({
    metadata: { name: "plugin" },
    spec: { id: "plugin", version: "0" },
    status,
  });
}

export function isPluginDefinition(definition: ResourceDefinition): boolean {
  return definition.group === pluginGroup && definition.resource === pluginDefinition.resource;
}
