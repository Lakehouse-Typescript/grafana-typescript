import type { ResourceDefinition } from "./resource-store.js";
import { ResourceStoreError } from "./resource-store.js";
import type { AuthenticatedIdentity } from "../identity/authentication.js";

export const starsDefinition: ResourceDefinition = {
  group: "collections.grafana.app",
  version: "v1alpha1",
  resource: "stars",
  kind: "Stars",
  prepareSpec(spec) {
    return normalizeStarsSpec(spec);
  },
};

export interface StarsResource {
  group: string;
  kind: string;
  names: string[];
}

export interface StarsSpec {
  resource: StarsResource[];
}

export function isStarsDefinition(definition: ResourceDefinition): boolean {
  return definition.group === starsDefinition.group && definition.resource === starsDefinition.resource;
}

export function isStarsAdministrator(identity: AuthenticatedIdentity): boolean {
  return identity.user.serverAdmin || identity.user.organizationRole === "Admin";
}

export function userStarsName(userUID: string): string {
  return `user-${userUID}`;
}

export function canAccessStars(identity: AuthenticatedIdentity, name: string): boolean {
  return isStarsAdministrator(identity) || name === userStarsName(identity.user.uid);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function invalid(field: string, message = `${field} does not match the Stars resource schema`): never {
  throw new ResourceStoreError(422, "Invalid", message, { field });
}

export function validateStarsResourceBody(body: Record<string, unknown>, definition: ResourceDefinition): void {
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
    if (key !== "resource") {
      invalid(`spec.${key}`, `spec.${key} is not supported`);
    }
  }
  if (!Array.isArray(spec.resource)) {
    invalid("spec.resource", "spec.resource must be an array");
  }
  for (const [index, value] of spec.resource.entries()) {
    const item = asRecord(value);
    if (!item) {
      invalid(`spec.resource[${index}]`, `spec.resource[${index}] must be an object`);
    }
    for (const key of Object.keys(item)) {
      if (key !== "group" && key !== "kind" && key !== "names") {
        invalid(`spec.resource[${index}].${key}`, `spec.resource[${index}].${key} is not supported`);
      }
    }
    if (typeof item.group !== "string") {
      invalid(`spec.resource[${index}].group`);
    }
    if (typeof item.kind !== "string") {
      invalid(`spec.resource[${index}].kind`);
    }
    if (!Array.isArray(item.names) || !item.names.every((name) => typeof name === "string")) {
      invalid(`spec.resource[${index}].names`, `spec.resource[${index}].names must be an array of strings`);
    }
  }
  if (body.status !== undefined) {
    invalid("status", "status is not supported for Stars");
  }
}

export function normalizeStarsSpec(spec: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(spec.resource)) {
    return { ...spec };
  }
  const resources = spec.resource.flatMap((value): StarsResource[] => {
    const item = asRecord(value);
    if (!item || typeof item.group !== "string" || typeof item.kind !== "string" || !Array.isArray(item.names)) {
      return [];
    }
    const seen = new Set<string>();
    const names: string[] = [];
    for (const name of item.names) {
      if (typeof name === "string" && !seen.has(name)) {
        seen.add(name);
        names.push(name);
      }
    }
    return names.length > 0 ? [{ group: item.group, kind: item.kind, names }] : [];
  });
  resources.sort((left, right) => {
    const leftKey = left.group + left.kind;
    const rightKey = right.group + right.kind;
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
  return { ...spec, resource: resources };
}

export function updateStarInSpec(
  spec: Record<string, unknown>,
  group: string,
  kind: string,
  name: string,
  remove: boolean,
): Record<string, unknown> {
  const normalized = normalizeStarsSpec(spec);
  const resources = Array.isArray(normalized.resource)
    ? normalized.resource.map((value) => {
      const item = asRecord(value)!;
      return { group: item.group as string, kind: item.kind as string, names: [...item.names as string[]] };
    })
    : [];
  const index = resources.findIndex((resource) => resource.group === group && resource.kind === kind);
  if (index < 0) {
    if (!remove) {
      resources.push({ group, kind, names: [name] });
    }
    return normalizeStarsSpec({ resource: resources });
  }

  if (remove) {
    resources[index]!.names = resources[index]!.names.filter((existing) => existing !== name);
  } else {
    resources[index]!.names.push(name);
  }
  return normalizeStarsSpec({ resource: resources });
}
