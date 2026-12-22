import type { FastifyInstance } from "fastify";

import type { AuthenticatedIdentity } from "../identity/authentication.js";
import { ResourceStoreError, type ResourceDefinition } from "./resource-store.js";

const group = "userstorage.grafana.app";
const version = "v0alpha1";
const resource = "user-storage";
const kind = "UserStorage";

export const userStorageDefinition: ResourceDefinition = {
  group,
  version,
  resource,
  kind,
  maxNameLength: 253,
  namePattern: /^[A-Za-z0-9_.-]+:[A-Za-z0-9_-]+$/,
};

export function isUserStorageDefinition(definition: ResourceDefinition): boolean {
  return definition.group === group && definition.resource === resource;
}

export function isUserStorageAdministrator(identity: AuthenticatedIdentity): boolean {
  return identity.user.serverAdmin;
}

export function canAccessUserStorage(identity: AuthenticatedIdentity, name: string): boolean {
  if (isUserStorageAdministrator(identity)) {
    return true;
  }
  const parts = name.split(":");
  return parts.length === 2 && parts[0] !== "" && parts[1] === identity.user.uid;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function invalid(field: string, message = `${field} does not match the user storage resource schema`): never {
  throw new ResourceStoreError(422, "Invalid", message, { field });
}

export function validateUserStorageResourceBody(body: Record<string, unknown>, definition: ResourceDefinition): void {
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
  for (const key of Object.keys(spec)) {
    if (key !== "data") {
      invalid(`spec.${key}`, `spec.${key} is not supported`);
    }
  }
  const data = asRecord(spec.data);
  if (!data) {
    invalid("spec.data", "spec.data must be an object of string values");
  }
  for (const [key, value] of Object.entries(data)) {
    if (typeof value !== "string") {
      invalid(`spec.data.${key}`, `spec.data.${key} must be a string`);
    }
  }
  if (body.status !== undefined) {
    invalid("status", "status is not supported for UserStorage");
  }
}

export function registerUserStorageDiscovery(app: FastifyInstance): void {
  const path = `/apis/${group}/${version}`;
  const discovery = async () => ({
    apiVersion: "v1",
    kind: "APIResourceList",
    groupVersion: `${group}/${version}`,
    resources: [
      {
        name: resource,
        singularName: resource,
        namespaced: true,
        kind,
        verbs: ["create", "delete", "deletecollection", "get", "list", "patch", "update"],
        shortNames: [],
      },
    ],
  });
  app.get(path, discovery);
  app.get(`${path}/`, discovery);
}
