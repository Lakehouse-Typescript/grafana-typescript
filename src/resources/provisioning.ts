import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import provisioningSchemaData from "./provisioning-openapi-schemas.json" with { type: "json" };
import type { AuthenticatedIdentity } from "../identity/authentication.js";
import { ResourceStoreError, type ResourceDefinition, type SecureValueReference } from "./resource-store.js";

export const provisioningGroup = "provisioning.grafana.app";
export const provisioningVersions = ["v1beta1", "v0alpha1"] as const;
export type ProvisioningVersion = (typeof provisioningVersions)[number];

export interface ProvisioningOpenApiSchema {
  readonly $ref?: string;
  readonly type?: string;
  readonly format?: string;
  readonly enum?: readonly unknown[];
  readonly required?: readonly string[];
  readonly properties?: Readonly<Record<string, ProvisioningOpenApiSchema>>;
  readonly items?: ProvisioningOpenApiSchema;
  readonly additionalProperties?: boolean | ProvisioningOpenApiSchema;
  readonly oneOf?: readonly ProvisioningOpenApiSchema[];
  readonly anyOf?: readonly ProvisioningOpenApiSchema[];
  readonly allOf?: readonly ProvisioningOpenApiSchema[];
  readonly not?: ProvisioningOpenApiSchema;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly exclusiveMinimum?: number;
  readonly exclusiveMaximum?: number;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly pattern?: string;
  readonly uniqueItems?: boolean;
  readonly nullable?: boolean;
}

const provisioningSchemas = provisioningSchemaData.schemas as Record<string, ProvisioningOpenApiSchema>;

function schemaError(field: string): never {
  const location = field || "body";
  throw new ResourceStoreError(422, "Invalid", `${location} does not match the Provisioning OpenAPI schema`, { field: location });
}

function schemaMatches(value: unknown, schema: ProvisioningOpenApiSchema): boolean {
  try {
    validateSchema(value, schema, "");
    return true;
  } catch {
    return false;
  }
}

function validateSchema(value: unknown, schema: ProvisioningOpenApiSchema, field: string): void {
  if (value === null && schema.nullable) {
    return;
  }
  if (schema.$ref) {
    const name = schema.$ref.split("/").at(-1);
    const target = name ? provisioningSchemas[name] : undefined;
    if (!target) {
      throw new Error(`Provisioning schema reference ${schema.$ref} was not found`);
    }
    validateSchema(value, target, field);
  }
  for (const child of schema.allOf ?? []) {
    validateSchema(value, child, field);
  }
  if (schema.oneOf) {
    const matches = schema.oneOf.filter((child) => schemaMatches(value, child)).length;
    if (matches !== 1) {
      schemaError(field);
    }
  }
  if (schema.anyOf && !schema.anyOf.some((child) => schemaMatches(value, child))) {
    schemaError(field);
  }
  if (schema.not && schemaMatches(value, schema.not)) {
    schemaError(field);
  }
  if (schema.type) {
    const matches = schema.type === "object"
      ? asRecord(value) !== null
      : schema.type === "array"
        ? Array.isArray(value)
        : schema.type === "string"
          ? typeof value === "string"
          : schema.type === "boolean"
            ? typeof value === "boolean"
            : schema.type === "integer"
              ? typeof value === "number" && Number.isSafeInteger(value)
              : schema.type === "number"
                ? typeof value === "number" && Number.isFinite(value)
                : schema.type === "null"
                  ? value === null
                  : true;
    if (!matches) {
      schemaError(field);
    }
  }
  if (schema.enum && !schema.enum.some((entry) => Object.is(entry, value))) {
    schemaError(field);
  }
  if (typeof value === "string") {
    const length = Array.from(value).length;
    if (
      (schema.minLength !== undefined && length < schema.minLength) ||
      (schema.maxLength !== undefined && length > schema.maxLength) ||
      (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) ||
      (schema.format === "date-time" && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) ||
      (schema.format === "date-time" && !Number.isFinite(Date.parse(value)))
    ) {
      schemaError(field);
    }
  }
  if (typeof value === "number") {
    if (
      (schema.minimum !== undefined && value < schema.minimum) ||
      (schema.maximum !== undefined && value > schema.maximum) ||
      (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) ||
      (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum)
    ) {
      schemaError(field);
    }
  }
  const record = asRecord(value);
  if (record) {
    for (const required of schema.required ?? []) {
      if (!Object.hasOwn(record, required)) {
        schemaError(field ? `${field}.${required}` : required);
      }
    }
    for (const [key, entry] of Object.entries(record)) {
      const propertySchema = schema.properties?.[key];
      if (propertySchema) {
        validateSchema(entry, propertySchema, field ? `${field}.${key}` : key);
        continue;
      }
      if (schema.additionalProperties === false) {
        schemaError(field ? `${field}.${key}` : key);
      }
      if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
        validateSchema(entry, schema.additionalProperties, field ? `${field}.${key}` : key);
      }
    }
  }
  if (Array.isArray(value)) {
    if (
      (schema.minItems !== undefined && value.length < schema.minItems) ||
      (schema.maxItems !== undefined && value.length > schema.maxItems) ||
      (schema.uniqueItems && new Set(value.map((entry) => JSON.stringify(entry))).size !== value.length)
    ) {
      schemaError(field);
    }
    if (schema.items) {
      value.forEach((entry, index) => validateSchema(entry, schema.items!, `${field}[${index}]`));
    }
  }
}

function validateResourceSchema(value: unknown, schemaName: string): void {
  const schema = provisioningSchemas[schemaName];
  if (!schema) {
    throw new Error(`Provisioning schema ${schemaName} was not found`);
  }
  validateSchema(value, schema, "");
}

export interface ProvisioningQueryContext {
  identity: AuthenticatedIdentity;
  namespace: string;
  version: ProvisioningVersion;
}

export interface ProvisioningRepositoryView {
  name: string;
  title: string;
  type: "bitbucket" | "git" | "github" | "githubEnterprise" | "gitlab" | "local";
  target: "folder" | "folderless" | "instance";
  branch?: string;
  url?: string;
  path?: string;
  workflows: Array<"branch" | "write">;
  commit?: Record<string, unknown>;
  branchOptions?: Record<string, unknown>;
  pullRequest?: Record<string, unknown>;
}

export interface ProvisioningSettings {
  apiVersion?: string;
  kind?: string;
  allowedTargets?: Array<"folder" | "folderless" | "instance">;
  allowImageRendering: boolean;
  folderCountsEnabled?: boolean;
  maxRepositories: number;
  availableRepositoryTypes?: ProvisioningRepositoryView["type"][];
  availableConnectionTypes?: Array<
    "bitbucketOAuth" | "gitOAuth" | "github" | "githubEnterprise" |
    "githubEnterpriseOAuth" | "githubOAuth" | "gitlabOAuth"
  >;
  availableResources?: Array<{ group: string; kind: string; disabled?: boolean }>;
  items: ProvisioningRepositoryView[];
}

export interface ProvisioningResourceCount {
  group: string;
  resource: string;
  count: number;
}

export interface ProvisioningResourceStats {
  apiVersion?: string;
  kind?: string;
  instance?: ProvisioningResourceCount[];
  unmanaged?: ProvisioningResourceCount[];
  managed?: Array<{
    id?: string;
    kind?: string;
    stats: ProvisioningResourceCount[];
  }>;
}

export interface ProvisioningQueryProvider {
  getSettings(context: ProvisioningQueryContext): Promise<ProvisioningSettings>;
  getStats(context: ProvisioningQueryContext): Promise<ProvisioningResourceStats>;
}

export const provisioningActionRoutes = [
  {
    method: "POST",
    template: "/connections/{name}/authorize",
    path: "/connections/:name/authorize",
    operation: "createConnectionAuthorize",
    bodyRequired: true,
    bodySchema: {
      type: "object",
      required: ["spec"],
      properties: { apiVersion: { type: "string" }, kind: { type: "string" } },
    },
  },
  { method: "GET", template: "/connections/{name}/repositories", path: "/connections/:name/repositories", operation: "getConnectionRepositories" },
  { method: "GET", template: "/repositories/{name}/files/", path: "/repositories/:name/files/", operation: "getRepositoryFiles" },
  { method: "GET", template: "/repositories/{name}/files/{path}", path: "/repositories/:name/files/*", operation: "getRepositoryFilesWithPath", wildcardParam: "path" },
  {
    method: "PUT",
    template: "/repositories/{name}/files/{path}",
    path: "/repositories/:name/files/*",
    operation: "replaceRepositoryFilesWithPath",
    wildcardParam: "path",
    bodySchema: {
      oneOf: [
        { type: "object", additionalProperties: true },
        { type: "string" },
      ],
    },
  },
  {
    method: "POST",
    template: "/repositories/{name}/files/{path}",
    path: "/repositories/:name/files/*",
    operation: "createRepositoryFilesWithPath",
    wildcardParam: "path",
    bodySchema: {
      oneOf: [
        { type: "object", additionalProperties: true },
        { type: "string" },
      ],
    },
  },
  { method: "DELETE", template: "/repositories/{name}/files/{path}", path: "/repositories/:name/files/*", operation: "deleteRepositoryFilesWithPath", wildcardParam: "path" },
  { method: "GET", template: "/repositories/{name}/history", path: "/repositories/:name/history", operation: "getRepositoryHistory" },
  { method: "GET", template: "/repositories/{name}/history/{path}", path: "/repositories/:name/history/*", operation: "getRepositoryHistoryWithPath", wildcardParam: "path" },
  { method: "GET", template: "/repositories/{name}/jobs", path: "/repositories/:name/jobs", operation: "getRepositoryJobs" },
  { method: "POST", template: "/repositories/{name}/jobs", path: "/repositories/:name/jobs", operation: "createRepositoryJobs", bodySchema: "JobSpec" },
  { method: "GET", template: "/repositories/{name}/jobs/{uid}", path: "/repositories/:name/jobs/:uid", operation: "getRepositoryJobsWithPath" },
  { method: "GET", template: "/repositories/{name}/refs", path: "/repositories/:name/refs", operation: "getRepositoryRefs" },
  { method: "GET", template: "/repositories/{name}/render/{guid}", path: "/repositories/:name/render/:guid", operation: "getRepositoryRenderWithPath" },
  { method: "GET", template: "/repositories/{name}/resources", path: "/repositories/:name/resources", operation: "getRepositoryResources" },
  { method: "GET", template: "/repositories/{name}/stats", path: "/repositories/:name/stats", operation: "getRepositoryStats" },
  { method: "POST", template: "/repositories/{name}/test", path: "/repositories/:name/test", operation: "createRepositoryTest", bodySchema: "Repository" },
  { method: "POST", template: "/repositories/{name}/webhook", path: "/repositories/:name/webhook", operation: "createRepositoryWebhook" },
] as const;

export type ProvisioningOperation = (typeof provisioningActionRoutes)[number]["operation"];

export type ProvisioningActionBodySchema = string | ProvisioningOpenApiSchema;

export interface ProvisioningActionContext extends ProvisioningQueryContext {
  operation: ProvisioningOperation;
  method: (typeof provisioningActionRoutes)[number]["method"];
  path: string;
  params: Record<string, string>;
  query: URLSearchParams;
  getSecureValues?: (
    resource: "connections" | "repositories",
    name: string,
  ) => Record<string, SecureValueReference>;
  body?: unknown;
}

export interface ProvisioningActionResult {
  body?: unknown;
  headers?: Record<string, string>;
  statusCode?: number;
}

export interface ProvisioningActionProvider {
  execute(context: ProvisioningActionContext): Promise<ProvisioningActionResult>;
}

function createProvisioningResourceDefinition(
  version: ProvisioningVersion,
  resource: "connections" | "jobs" | "repositories",
): ResourceDefinition {
  const kind = resource === "connections" ? "Connection" : resource === "jobs" ? "Job" : "Repository";
  const searchableFields = resource === "connections"
    ? { title: "spec.title", type: "spec.type" }
    : resource === "jobs"
      ? { action: "spec.action", repository: "spec.repository" }
      : { title: "spec.title", type: "spec.type" };
  return {
    group: provisioningGroup,
    version,
    resource,
    kind,
    collectionDelete: true,
    includeStatus: true,
    ...(resource !== "jobs" ? { statusSubresource: true } : {}),
    ...(resource === "connections" ? { secureFields: ["clientSecret", "privateKey", "token"] } : {}),
    ...(resource === "repositories" ? { secureFields: ["commitSigningKey", "token", "webhookSecret"] } : {}),
    searchableFields,
    defaultSearchField: resource === "jobs" ? "action" : "title",
    ...(resource === "connections" ? {
      prepareStatus: (status: Record<string, unknown>) => ({ observedGeneration: 0, health: { healthy: false }, ...status }),
    } : {}),
    ...(resource === "repositories" ? {
      prepareStatus: (status: Record<string, unknown>) => ({
        observedGeneration: 0,
        health: { healthy: false },
        sync: { state: "pending", message: [] },
        webhook: {},
        ...status,
      }),
    } : {}),
    validateSpec: (spec) => validateResourceSchema(spec, `${kind}Spec`),
  };
}

export const provisioningResourceDefinitions: ResourceDefinition[] = provisioningVersions.flatMap((version) => [
  createProvisioningResourceDefinition(version, "connections"),
  createProvisioningResourceDefinition(version, "jobs"),
  createProvisioningResourceDefinition(version, "repositories"),
]);

export function isProvisioningDefinition(definition: ResourceDefinition): boolean {
  return definition.group === provisioningGroup &&
    provisioningResourceDefinitions.some((item) => item.version === definition.version && item.resource === definition.resource);
}

export function validateProvisioningResourceBody(body: Record<string, unknown>, definition: ResourceDefinition): void {
  if (body.apiVersion !== `${definition.group}/${definition.version}` || body.kind !== definition.kind) {
    throw new ResourceStoreError(400, "Invalid", `apiVersion and kind must identify ${definition.kind}`, {
      apiVersion: `${definition.group}/${definition.version}`,
      kind: definition.kind,
    });
  }
  validateResourceSchema(body, definition.kind);
}

export function validateProvisioningResourceStatus(status: Record<string, unknown>, definition: ResourceDefinition): void {
  validateResourceSchema(status, `${definition.kind}Status`);
}

export function validateProvisioningActionBody(value: unknown, schema: ProvisioningActionBodySchema): void {
  if (typeof schema === "string") {
    validateResourceSchema(value, schema);
    return;
  }
  validateSchema(value, schema, "");
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function invalidResponse(): never {
  throw new ResourceStoreError(500, "InternalError", "The provisioning provider returned an invalid response");
}

function oneOf(value: unknown, choices: readonly string[]): boolean {
  return typeof value === "string" && choices.includes(value);
}

const repositoryTypes = ["bitbucket", "git", "github", "githubEnterprise", "gitlab", "local"] as const;
const repositoryTargets = ["folder", "folderless", "instance"] as const;
const connectionTypes = [
  "bitbucketOAuth", "gitOAuth", "github", "githubEnterprise", "githubEnterpriseOAuth", "githubOAuth", "gitlabOAuth",
] as const;

function validateRepositoryView(value: unknown): value is ProvisioningRepositoryView {
  const view = asRecord(value);
  return Boolean(
    view &&
    typeof view.name === "string" &&
    typeof view.title === "string" &&
    oneOf(view.type, repositoryTypes) &&
    oneOf(view.target, repositoryTargets) &&
    Array.isArray(view.workflows) &&
    view.workflows.every((workflow) => workflow === "branch" || workflow === "write") &&
    (view.branch === undefined || typeof view.branch === "string") &&
    (view.url === undefined || typeof view.url === "string") &&
    (view.path === undefined || typeof view.path === "string") &&
    (view.commit === undefined || asRecord(view.commit) !== null) &&
    (view.branchOptions === undefined || asRecord(view.branchOptions) !== null) &&
    (view.pullRequest === undefined || asRecord(view.pullRequest) !== null),
  );
}

function validateProvisioningSettings(value: unknown): asserts value is ProvisioningSettings {
  const settings = asRecord(value);
  if (
    !settings ||
    typeof settings.allowImageRendering !== "boolean" ||
    typeof settings.maxRepositories !== "number" ||
    !Number.isSafeInteger(settings.maxRepositories) ||
    !Array.isArray(settings.items) ||
    !settings.items.every(validateRepositoryView)
  ) {
    invalidResponse();
  }
  if (
    (settings.allowedTargets !== undefined &&
      (!Array.isArray(settings.allowedTargets) || !settings.allowedTargets.every((target) => oneOf(target, repositoryTargets)))) ||
    (settings.folderCountsEnabled !== undefined && typeof settings.folderCountsEnabled !== "boolean") ||
    (settings.availableRepositoryTypes !== undefined &&
      (!Array.isArray(settings.availableRepositoryTypes) || !settings.availableRepositoryTypes.every((type) => oneOf(type, repositoryTypes)))) ||
    (settings.availableConnectionTypes !== undefined &&
      (!Array.isArray(settings.availableConnectionTypes) || !settings.availableConnectionTypes.every((type) => oneOf(type, connectionTypes))))
  ) {
    invalidResponse();
  }
  if (settings.availableResources !== undefined) {
    if (!Array.isArray(settings.availableResources)) {
      invalidResponse();
    }
    for (const item of settings.availableResources) {
      const resource = asRecord(item);
      if (
        !resource ||
        typeof resource.group !== "string" ||
        typeof resource.kind !== "string" ||
        (resource.disabled !== undefined && typeof resource.disabled !== "boolean")
      ) {
        invalidResponse();
      }
    }
  }
}

function validateResourceCount(value: unknown): value is ProvisioningResourceCount {
  const count = asRecord(value);
  return Boolean(
    count &&
    typeof count.group === "string" &&
    typeof count.resource === "string" &&
    typeof count.count === "number" &&
    Number.isSafeInteger(count.count),
  );
}

function validateProvisioningStats(value: unknown): asserts value is ProvisioningResourceStats {
  const stats = asRecord(value);
  if (!stats) {
    invalidResponse();
  }
  for (const key of ["instance", "unmanaged"] as const) {
    const counts = stats[key];
    if (counts !== undefined && (!Array.isArray(counts) || !counts.every(validateResourceCount))) {
      invalidResponse();
    }
  }
  if (stats.managed !== undefined) {
    if (!Array.isArray(stats.managed)) {
      invalidResponse();
    }
    for (const item of stats.managed) {
      const manager = asRecord(item);
      if (
        !manager ||
        (manager.id !== undefined && typeof manager.id !== "string") ||
        (manager.kind !== undefined && typeof manager.kind !== "string") ||
        !Array.isArray(manager.stats) ||
        !manager.stats.every(validateResourceCount)
      ) {
        invalidResponse();
      }
    }
  }
}

export function registerProvisioningDiscovery(
  app: FastifyInstance,
  definitions: readonly ResourceDefinition[] = [],
): void {
  for (const version of provisioningVersions) {
    const path = `/apis/${provisioningGroup}/${version}`;
    const discovery = async (_request: FastifyRequest, reply: FastifyReply) => reply.send({
      apiVersion: "v1",
      kind: "APIResourceList",
      groupVersion: `${provisioningGroup}/${version}`,
      resources: definitions
        .filter((definition) => definition.version === version)
        .flatMap((definition) => [
          {
            name: definition.resource,
            singularName: definition.kind.toLowerCase(),
            namespaced: true,
            kind: definition.kind,
            verbs: ["create", "delete", "deletecollection", "get", "list", "patch", "update", "watch"],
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

export function validateProvisioningSettingsResponse(value: unknown): asserts value is ProvisioningSettings {
  validateProvisioningSettings(value);
}

export function validateProvisioningStatsResponse(value: unknown): asserts value is ProvisioningResourceStats {
  validateProvisioningStats(value);
}
