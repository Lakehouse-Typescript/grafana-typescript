import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";

import type { SqliteDatabase } from "../database/sqlite-database.js";
import { ResourceStoreError } from '../error-definitions.js';


export interface ResourceDefinition {
  group: string;
  version: string;
  resource: string;
  kind: string;
  maxNameLength?: number;
  namePattern?: RegExp;
  collectionDelete?: boolean;
  includeStatus?: boolean;
  statusSubresource?: boolean;
  writeStatusOnReplace?: boolean;
  folderScoped?: boolean;
  selectableFields?: readonly string[];
  emptyStringSelectableFields?: readonly string[];
  searchableFields?: Readonly<Record<string, string>>;
  defaultSearchField?: string;
  secureFields?: readonly string[];
  deriveName?: (spec: Record<string, unknown>, annotations: Record<string, string>) => string | undefined;
  validateSpec?: (spec: Record<string, unknown>) => void;
  prepareLabels?: (
    labels: Record<string, string>,
    annotations: Record<string, string>,
    spec: Record<string, unknown>,
  ) => Record<string, string>;
  prepareSpec?: (
    spec: Record<string, unknown>,
    existingStoredSpec?: Record<string, unknown>,
    inputStatus?: Record<string, unknown>,
  ) => Record<string, unknown>;
  presentSpec?: (
    storedSpec: Record<string, unknown>,
    storedStatus?: Record<string, unknown>,
  ) => Record<string, unknown>;
  prepareStatus?: (status: Record<string, unknown>) => Record<string, unknown>;
  presentStatus?: (
    storedSpec: Record<string, unknown>,
    storedStatus: Record<string, unknown>,
  ) => Record<string, unknown>;
}

export interface ResourceMetadata {
  name: string;
  namespace: string;
  uid: string;
  resourceVersion: string;
  generation: number;
  creationTimestamp: string;
  deletionTimestamp?: string;
  ownerReferences?: Array<Record<string, unknown>>;
  labels: Record<string, string>;
  annotations: Record<string, string>;
}

export interface ApiResource {
  apiVersion: string;
  kind: string;
  metadata: ResourceMetadata;
  spec: Record<string, unknown>;
  secure?: Record<string, { name: string }>;
  status?: Record<string, unknown>;
}

export type ResourceWatchEventType = "ADDED" | "MODIFIED" | "DELETED";

export interface ResourceWatchEvent {
  type: ResourceWatchEventType;
  object: ApiResource;
}

export type ResourceWatchListener = (event: ResourceWatchEvent) => void;

interface StoredResourceWatchEvent extends ResourceWatchEvent {
  group: string;
  version: string;
  resource: string;
  namespace: string;
  revision: number;
}

const resourceWatchHistoryLimit = 1_024;
const maximumSelectorLength = 8_192;

interface ResourceWatchSubscription {
  group: string;
  version: string;
  resource: string;
  namespace: string;
  name?: string;
  listener: ResourceWatchListener;
}

export interface InlineSecureValue {
  value: string;
  description?: string;
}

export interface SecureValueReference {
  name: string;
  value?: string;
  description?: string;
}

export interface ResourcePage {
  items: ApiResource[];
  resourceVersion: string;
  continue?: string;
}

export interface ResourceWithStoredSpec {
  resource: ApiResource;
  storedSpec: Record<string, unknown>;
}

export interface ClassicDashboardSnapshot {
  id: number;
  namespace: string;
  uid: string;
  generation: number;
  data: Record<string, unknown>;
}

export interface DashboardVersionSnapshot {
  id: number;
  dashboardId: number;
  uid: string;
  namespace: string;
  parentVersion: number;
  restoredFrom: number;
  version: number;
  apiVersion: string;
  created: string;
  createdBy: string;
  message: string;
  data: Record<string, unknown>;
}

export type ResourcePermissionLevel = 1 | 2 | 4;

export type ResourceAccessGrantInput =
  | { subjectKind: "user" | "team"; subjectId: number; permission: ResourcePermissionLevel }
  | { subjectKind: "role"; subjectId: "Viewer" | "Editor" | "Admin"; permission: ResourcePermissionLevel };

export type ResourceAccessGrant = ResourceAccessGrantInput & {
  organizationId: number;
  group: string;
  resource: string;
  namespace: string;
  name: string;
  createdAt: string;
  updatedAt: string;
};

interface StoredResourceRow {
  group_name: string;
  api_version: string;
  resource_name: string;
  kind: string;
  namespace: string;
  name: string;
  uid: string;
  resource_version: number;
  generation: number;
  creation_timestamp: string;
  deletion_timestamp: string | null;
  owner_references_json: string;
  labels_json: string;
  annotations_json: string;
  spec_json: string;
  secure_json: string;
  status_json: string;
}

interface StoredSecureValue {
  name: string;
  encryptedValue?: string;
  description?: string;
}

interface ClassicDashboardSnapshotRow {
  legacy_id: number;
  namespace: string;
  uid: string;
  generation: number;
  data_json: string;
}

interface DashboardVersionRow {
  id: number;
  dashboard_id: number;
  namespace: string;
  uid: string;
  parent_version: number;
  restored_from: number;
  version: number;
  api_version: string;
  created_at: string;
  created_by: string;
  message: string;
  data_json: string;
}

interface LegacyFolderIdRow {
  legacy_id: number;
  namespace: string;
  uid: string;
}

interface LegacyAnnotationIdRow {
  legacy_id: number;
  namespace: string;
  uid: string;
}

interface LegacyPlaylistIdRow {
  legacy_id: number;
  namespace: string;
  uid: string;
}

interface ResourceAccessGrantRow {
  organization_id: number;
  group_name: string;
  resource_name: string;
  namespace: string;
  name: string;
  subject_kind: "user" | "team" | "role";
  subject_id: string;
  permission: ResourcePermissionLevel;
  created_at: string;
  updated_at: string;
}

interface ContinuePayload {
  group: string;
  resource: string;
  namespace: string;
  labelSelector: string;
  fieldSelector: string;
  accessScope: string;
  resourceVersion: string;
  name: string;
  includeDeleted: boolean;
}

export { ResourceStoreError } from '../error-definitions.js';

const resourceSchema = `
  CREATE TABLE grafana_resource_revision (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE grafana_resource (
    group_name TEXT NOT NULL,
    api_version TEXT NOT NULL,
    resource_name TEXT NOT NULL,
    kind TEXT NOT NULL,
    namespace TEXT NOT NULL,
    name TEXT NOT NULL,
    uid TEXT NOT NULL UNIQUE,
    resource_version INTEGER NOT NULL,
    generation INTEGER NOT NULL,
    creation_timestamp TEXT NOT NULL,
    deletion_timestamp TEXT,
    owner_references_json TEXT NOT NULL DEFAULT '[]',
    labels_json TEXT NOT NULL,
    annotations_json TEXT NOT NULL,
    spec_json TEXT NOT NULL,
    secure_json TEXT NOT NULL DEFAULT '{}',
    status_json TEXT NOT NULL,
    PRIMARY KEY (group_name, resource_name, namespace, name)
  );

  CREATE INDEX grafana_resource_list_idx
    ON grafana_resource(group_name, resource_name, namespace, name);
`;

const rowSelect = `
  SELECT group_name, api_version, resource_name, kind, namespace, name, uid,
    resource_version, generation, creation_timestamp, deletion_timestamp, owner_references_json,
    labels_json, annotations_json, spec_json, secure_json, status_json
  FROM grafana_resource
`;

const resourceAccessSelect = `
  SELECT organization_id, group_name, resource_name, namespace, name,
    subject_kind, subject_id, permission, created_at, updated_at
  FROM grafana_resource_access
`;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function requiredRecord(value: unknown, field: string): Record<string, unknown> {
  const record = asRecord(value);
  if (!record) {
    throw new ResourceStoreError(400, "Invalid", `${field} must be an object`, { field });
  }
  return record;
}

function stringMap(value: unknown, field: string): Record<string, string> {
  if (value === undefined) {
    return {};
  }
  const source = requiredRecord(value, field);
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(source)) {
    if (typeof entry !== "string") {
      throw new ResourceStoreError(400, "Invalid", `${field}.${key} must be a string`, { field: `${field}.${key}` });
    }
    result[key] = entry;
  }
  return result;
}

function ownerReferences(value: unknown): Array<Record<string, unknown>> {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new ResourceStoreError(400, "Invalid", "metadata.ownerReferences must be an array", {
      field: "metadata.ownerReferences",
    });
  }
  return value.map((reference, index) => {
    const record = asRecord(reference);
    if (!record) {
      throw new ResourceStoreError(400, "Invalid", `metadata.ownerReferences[${index}] must be an object`, {
        field: `metadata.ownerReferences[${index}]`,
      });
    }
    return structuredClone(record);
  });
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function invalidSelector(selector: string, field: string): never {
  throw new ResourceStoreError(400, "BadRequest", `The ${field} selector is invalid`, { selector, field });
}

type SelectorMatcher = (resource: ApiResource) => boolean;

function selectorExpressions(selector: string, field: string): string[] {
  if (selector.length > maximumSelectorLength) {
    throw new ResourceStoreError(400, "BadRequest", `The ${field} selector exceeds ${maximumSelectorLength} characters`, { field });
  }
  const expressions: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < selector.length; index += 1) {
    const character = selector[index];
    if (character === "(") {
      depth += 1;
    } else if (character === ")") {
      depth -= 1;
      if (depth < 0) {
        invalidSelector(selector, field);
      }
    } else if (character === "," && depth === 0) {
      expressions.push(selector.slice(start, index).trim());
      start = index + 1;
    }
  }
  if (depth !== 0) {
    invalidSelector(selector, field);
  }
  expressions.push(selector.slice(start).trim());
  if (expressions.some((expression) => !expression)) {
    invalidSelector(selector, field);
  }
  return expressions;
}

function labelRequirement(expression: string, invalid: () => never): (labels: Record<string, string>) => boolean {
  const requireKey = (value: string): string => {
    const key = value.trim();
    return !key || key.includes(" ") ? invalid() : key;
  };

  const valuesStart = expression.endsWith(")") ? expression.lastIndexOf("(") : -1;
  if (valuesStart >= 0) {
    const prefix = expression.slice(0, valuesStart).trimEnd();
    const operator = ["notin", "in"].find((candidate) => prefix.endsWith(candidate));
    const keyPart = operator ? prefix.slice(0, -operator.length) : "";
    if (operator && keyPart !== keyPart.trimEnd()) {
      const key = requireKey(keyPart);
      const values = new Set(expression.slice(valuesStart + 1, -1).split(",").map((entry) => entry.trim()));
      if (values.has("")) {
        invalid();
      }
      const included = (labels: Record<string, string>) => Object.hasOwn(labels, key) && values.has(labels[key]!);
      return operator === "in" ? included : (labels) => !included(labels);
    }
  }

  const equals = ["==", "!=", "="].find((candidate) => expression.includes(candidate));
  if (!equals) {
    if (expression.startsWith("!")) {
      const key = requireKey(expression.slice(1));
      return (labels) => !Object.hasOwn(labels, key);
    }
    const key = requireKey(expression);
    return (labels) => Object.hasOwn(labels, key);
  }

  const position = expression.indexOf(equals);
  const key = requireKey(expression.slice(0, position));
  const value = expression.slice(position + equals.length).trim();
  return equals === "!="
    ? (labels) => !Object.hasOwn(labels, key) || labels[key] !== value
    : (labels) => labels[key] === value;
}

function labelSelectorMatcher(selector: string | undefined): SelectorMatcher {
  if (!selector?.trim()) {
    return () => true;
  }
  const requirements = selectorExpressions(selector, "label")
    .map((expression) => labelRequirement(expression, () => invalidSelector(selector, "label")));
  return (resource) => requirements.every((matches) => matches(resource.metadata.labels));
}

function fieldValue(resource: ApiResource, field: string): unknown {
  let value: unknown = resource;
  for (const segment of field.split(".")) {
    if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, segment)) {
      return undefined;
    }
    value = (value as Record<string, unknown>)[segment];
  }
  return value;
}

function fieldSelectorMatcher(selector: string | undefined, definition: ResourceDefinition): SelectorMatcher {
  if (!selector?.trim()) {
    return () => true;
  }
  const selectableFields = new Set(["metadata.name", "metadata.namespace", ...(definition.selectableFields ?? [])]);
  const requirements = selectorExpressions(selector, "field").map((expression) => {
    const equals = expression.indexOf("=");
    const field = expression.slice(0, Math.max(equals, 0)).trim();
    if (!selectableFields.has(field)) {
      invalidSelector(selector, "field");
    }
    return { field, expected: expression.slice(equals + 1).trim() };
  });
  return (resource) => requirements.every(({ field, expected }) => {
    const value = fieldValue(resource, field);
    const actualValue = value === undefined && definition.emptyStringSelectableFields?.includes(field)
      ? ""
      : value;
    return actualValue !== undefined && String(actualValue) === expected;
  });
}

function labelsWithFolder(
  definition: ResourceDefinition,
  labels: Record<string, string>,
  annotations: Record<string, string>,
): Record<string, string> {
  if (!definition.folderScoped) {
    return labels;
  }
  const folder = annotations["grafana.app/folder"];
  if (!folder) {
    delete labels["grafana.app/folder"];
    return labels;
  }
  return { ...labels, "grafana.app/folder": folder };
}

function continueScope(
  definition: ResourceDefinition,
  namespace: string,
  options: { labelSelector?: string; fieldSelector?: string; includeDeleted?: boolean; accessScope?: string },
): Omit<ContinuePayload, "name" | "resourceVersion"> {
  return {
    group: definition.group,
    resource: definition.resource,
    namespace,
    labelSelector: options.labelSelector ?? "",
    fieldSelector: options.fieldSelector ?? "",
    accessScope: options.accessScope ?? "",
    includeDeleted: options.includeDeleted ?? false,
  };
}

function decodeContinue(
  value: string | undefined,
  scope: Omit<ContinuePayload, "name" | "resourceVersion">,
): { name: string; resourceVersion: string } | undefined {
  if (!value) {
    return undefined;
  }

  try {
    const decoded = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Partial<ContinuePayload>;
    if (
      typeof decoded.name !== "string" ||
      decoded.group !== scope.group ||
      decoded.resource !== scope.resource ||
      decoded.namespace !== scope.namespace ||
      decoded.labelSelector !== scope.labelSelector ||
      decoded.fieldSelector !== scope.fieldSelector ||
      decoded.accessScope !== scope.accessScope ||
      decoded.includeDeleted !== scope.includeDeleted ||
      typeof decoded.resourceVersion !== "string"
    ) {
      throw new Error("invalid scope");
    }
    return { name: decoded.name, resourceVersion: decoded.resourceVersion };
  } catch {
    throw new ResourceStoreError(400, "BadRequest", "The continue token is invalid");
  }
}

function encodeContinue(
  name: string,
  resourceVersion: string,
  scope: Omit<ContinuePayload, "name" | "resourceVersion">,
): string {
  return Buffer.from(JSON.stringify({ ...scope, name, resourceVersion }), "utf8").toString("base64url");
}

function validateName(name: string, maximumLength = 40, namePattern?: RegExp): string {
  const pattern = namePattern ?? /^[A-Za-z0-9_-]+$/;
  const previousIndex = pattern.lastIndex;
  pattern.lastIndex = 0;
  const matchesPattern = pattern.test(name);
  pattern.lastIndex = previousIndex;
  if (!matchesPattern || name.length > maximumLength || name.length < 1) {
    const message = namePattern
      ? `metadata.name does not match the resource naming rules or exceeds ${maximumLength} characters`
      : `metadata.name must contain 1 to ${maximumLength} letters, numbers, underscores, or hyphens`;
    throw new ResourceStoreError(400, "Invalid", message, {
      field: "metadata.name",
    });
  }
  return name;
}

function resolveName(
  metadata: Record<string, unknown>,
  maximumLength = 40,
  namePattern?: RegExp,
  derivedName?: string,
): string {
  if (typeof metadata.name === "string" && metadata.name) {
    const name = validateName(metadata.name, maximumLength, namePattern);
    if (derivedName !== undefined && name !== derivedName) {
      throw new ResourceStoreError(422, "Invalid", "metadata.name must match the name derived from spec.spec.name and folder scope", {
        field: "metadata.name",
      });
    }
    return name;
  }
  if (derivedName !== undefined) {
    if (metadata.generateName !== undefined) {
      throw new ResourceStoreError(400, "Invalid", "metadata.generateName is not supported when metadata.name is derived from the resource spec", {
        field: "metadata.generateName",
      });
    }
    return validateName(derivedName, maximumLength, namePattern);
  }
  if (typeof metadata.generateName !== "string" || !metadata.generateName) {
    throw new ResourceStoreError(400, "Invalid", "metadata.name or metadata.generateName is required", {
      field: "metadata.name",
    });
  }
  const prefix = metadata.generateName;
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(prefix)) {
    throw new ResourceStoreError(400, "Invalid", "metadata.generateName must be 1 to 32 letters, numbers, underscores, or hyphens", {
      field: "metadata.generateName",
    });
  }
  return validateName(`${prefix}${randomBytes(4).toString("hex")}`, maximumLength, namePattern);
}

export class ResourceStore {
  private readonly encryptionKey: Buffer | undefined;
  private readonly resourceWatchSubscriptions = new Set<ResourceWatchSubscription>();
  private readonly resourceWatchHistory: StoredResourceWatchEvent[] = [];
  private resourceWatchHistoryFloor = 0;

  constructor(private readonly database: SqliteDatabase, encryptionKey?: string) {
    if (encryptionKey && Buffer.byteLength(encryptionKey, "utf8") < 32) {
      throw new Error("GRAFANA_TYPESCRIPT_SECRET_KEY must contain at least 32 UTF-8 bytes");
    }
    this.encryptionKey = encryptionKey ? createHash("sha256").update(encryptionKey, "utf8").digest() : undefined;
    this.applyMigration();
    this.resourceWatchHistoryFloor = this.latestResourceVersion();
  }

  withTransaction<Result>(operation: () => Result): Result {
    return this.database.transaction(operation);
  }

  create(definition: ResourceDefinition, namespace: string, body: Record<string, unknown>): ApiResource {
    const metadata = requiredRecord(body.metadata, "metadata");
    this.validateBodyIdentity(definition, namespace, body, metadata);
    const inputSpec = requiredRecord(body.spec, "spec");
    const inputStatus = body.status === undefined ? undefined : requiredRecord(body.status, "status");
    const inputSecure = body.secure === undefined ? undefined : requiredRecord(body.secure, "secure");
    definition.validateSpec?.(inputSpec);
    const spec = definition.prepareSpec ? definition.prepareSpec(inputSpec, undefined, inputStatus) : inputSpec;
    const status = definition.prepareStatus ? definition.prepareStatus(inputStatus ?? {}) : {};
    const annotations = stringMap(metadata.annotations, "metadata.annotations");
    const resourceOwnerReferences = ownerReferences(metadata.ownerReferences);
    const name = resolveName(
      metadata,
      definition.maxNameLength,
      definition.namePattern,
      definition.deriveName?.(inputSpec, annotations),
    );
    const secure = this.prepareSecureValues(definition, inputSecure, {});
    const baseLabels = labelsWithFolder(definition, stringMap(metadata.labels, "metadata.labels"), annotations);
    const labels = definition.prepareLabels?.(baseLabels, annotations, spec) ?? baseLabels;
    const createdAt = new Date().toISOString();

    try {
      this.database.transaction(() => {
        this.ensureFolderParent(definition, namespace, name, annotations);
        const revision = this.insertRevision(createdAt);
        this.database.run(
          `INSERT INTO grafana_resource
            (group_name, api_version, resource_name, kind, namespace, name, uid, resource_version,
             generation, creation_timestamp, owner_references_json, labels_json, annotations_json,
             spec_json, secure_json, status_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          definition.group,
          `${definition.group}/${definition.version}`,
          definition.resource,
          definition.kind,
          namespace,
          name,
          randomBytes(32).toString("base64url"),
          revision,
          1,
          createdAt,
          JSON.stringify(resourceOwnerReferences),
          JSON.stringify(labels),
          JSON.stringify(annotations),
          JSON.stringify(spec),
          JSON.stringify(secure),
          JSON.stringify(status),
        );
      });
    } catch (error) {
      if (error instanceof ResourceStoreError) {
        throw error;
      }
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        throw new ResourceStoreError(409, "AlreadyExists", `${definition.kind} ${name} already exists`, { name });
      }
      throw error;
    }

    const created = this.get(definition, namespace, name);
    if (!created) {
      throw new Error("Created resource could not be read from the database");
    }
    this.publishResourceWatchEvent(definition, namespace, "ADDED", created);
    return created;
  }

  watch(
    definition: ResourceDefinition,
    namespace: string,
    listener: ResourceWatchListener,
    options: { name?: string; resourceVersion?: string } = {},
  ): () => void {
    if (options.resourceVersion !== undefined) {
      if (!/^\d+$/.test(options.resourceVersion)) {
        throw new ResourceStoreError(400, "BadRequest", "resourceVersion must be a non-negative integer", {
          field: "resourceVersion",
        });
      }
      const requestedVersion = Number(options.resourceVersion);
      const currentVersion = this.latestResourceVersion();
      if (!Number.isSafeInteger(requestedVersion) || requestedVersion > currentVersion || requestedVersion < this.resourceWatchHistoryFloor) {
        throw new ResourceStoreError(410, "Expired", "The resource version is no longer available. List the resource again.", {
          resourceVersion: options.resourceVersion,
        });
      }
      for (const event of this.resourceWatchHistory) {
        if (
          event.revision > requestedVersion && event.group === definition.group && event.version === definition.version &&
          event.resource === definition.resource && event.namespace === namespace &&
          (options.name === undefined || options.name === event.object.metadata.name)
        ) {
          try {
            listener({ type: event.type, object: structuredClone(event.object) });
          } catch {
            continue;
          }
        }
      }
    }
    const subscription: ResourceWatchSubscription = {
      group: definition.group,
      version: definition.version,
      resource: definition.resource,
      namespace,
      ...(options.name === undefined ? {} : { name: options.name }),
      listener,
    };
    this.resourceWatchSubscriptions.add(subscription);
    return () => this.resourceWatchSubscriptions.delete(subscription);
  }

  private publishResourceWatchEvent(
    definition: ResourceDefinition,
    namespace: string,
    type: ResourceWatchEventType,
    resource: ApiResource,
  ): void {
    const event: StoredResourceWatchEvent = {
      group: definition.group,
      version: definition.version,
      resource: definition.resource,
      namespace,
      revision: Number(resource.metadata.resourceVersion),
      type,
      object: structuredClone(resource),
    };
    this.resourceWatchHistory.push(event);
    if (this.resourceWatchHistory.length > resourceWatchHistoryLimit) {
      const expired = this.resourceWatchHistory.shift();
      if (expired) {
        this.resourceWatchHistoryFloor = Math.max(this.resourceWatchHistoryFloor, expired.revision);
      }
    }
    for (const subscription of this.resourceWatchSubscriptions) {
      if (
        subscription.group === definition.group && subscription.version === definition.version &&
        subscription.resource === definition.resource && subscription.namespace === namespace &&
        (subscription.name === undefined || subscription.name === resource.metadata.name)
      ) {
        try {
          subscription.listener({ type, object: structuredClone(resource) });
        } catch {
          continue;
        }
      }
    }
  }

  get(definition: ResourceDefinition, namespace: string, name: string): ApiResource | null {
    const row = this.database.get<StoredResourceRow>(
      `${rowSelect} WHERE group_name = ? AND resource_name = ? AND namespace = ? AND name = ?`,
      definition.group,
      definition.resource,
      namespace,
      name,
    );
    return row ? this.toResource(row, definition) : null;
  }

  count(group: string, resource: string, namespace: string): number {
    const result = this.database.get<{ count: number }>(
      "SELECT COUNT(*) AS count FROM grafana_resource WHERE group_name = ? AND resource_name = ? AND namespace = ?",
      group,
      resource,
      namespace,
    );
    return result?.count ?? 0;
  }

  private latestResourceVersion(): number {
    return this.database.get<{ version: number }>(
      "SELECT COALESCE(MAX(id), 0) AS version FROM grafana_resource_revision",
    )?.version ?? 0;
  }

  getInlineSecureValues(
    definition: ResourceDefinition,
    namespace: string,
    name: string,
  ): Record<string, InlineSecureValue> {
    const references = this.getSecureValueReferences(definition, namespace, name);
    return Object.fromEntries(Object.entries(references).flatMap(([field, reference]) =>
      reference.value === undefined
        ? []
        : [[field, { value: reference.value, ...(reference.description !== undefined ? { description: reference.description } : {}) }]],
    ));
  }

  getSecureValueReferences(
    definition: ResourceDefinition,
    namespace: string,
    name: string,
  ): Record<string, SecureValueReference> {
    const row = this.database.get<{ secure_json: string }>(
      "SELECT secure_json FROM grafana_resource WHERE group_name = ? AND resource_name = ? AND namespace = ? AND name = ?",
      definition.group,
      definition.resource,
      namespace,
      name,
    );
    if (!row) {
      throw new ResourceStoreError(404, "NotFound", `${definition.kind} ${name} was not found`, { name });
    }
    const stored = JSON.parse(row.secure_json) as Record<string, StoredSecureValue>;
    const values: Record<string, SecureValueReference> = {};
    for (const [field, secureValue] of Object.entries(stored)) {
      values[field] = {
        name: secureValue.name,
        ...(secureValue.encryptedValue !== undefined ? { value: this.decryptInlineSecureValue(secureValue.encryptedValue) } : {}),
        ...(secureValue.description !== undefined ? { description: secureValue.description } : {}),
      };
    }
    return values;
  }

  getWithStoredSpec(definition: ResourceDefinition, namespace: string, name: string): ResourceWithStoredSpec | null {
    const row = this.database.get<StoredResourceRow>(
      `${rowSelect} WHERE group_name = ? AND resource_name = ? AND namespace = ? AND name = ?`,
      definition.group,
      definition.resource,
      namespace,
      name,
    );
    if (!row) {
      return null;
    }
    return {
      resource: this.toResource(row, definition),
      storedSpec: JSON.parse(row.spec_json) as Record<string, unknown>,
    };
  }

  listAccessGrants(
    definition: ResourceDefinition,
    namespace: string,
    name: string,
    organizationId: number,
  ): ResourceAccessGrant[] {
    return this.database.all<ResourceAccessGrantRow>(
      `${resourceAccessSelect}
        WHERE organization_id = ? AND group_name = ? AND resource_name = ? AND namespace = ? AND name = ?
        ORDER BY subject_kind, subject_id`,
      organizationId,
      definition.group,
      definition.resource,
      namespace,
      name,
    ).map((row) => this.toAccessGrant(row));
  }

  listNamespaceAccessGrants(namespace: string, organizationId: number): ResourceAccessGrant[] {
    return this.database.all<ResourceAccessGrantRow>(
      `${resourceAccessSelect} WHERE organization_id = ? AND namespace = ?`,
      organizationId,
      namespace,
    ).map((row) => this.toAccessGrant(row));
  }

  listFolderParents(namespace: string): Map<string, string> {
    const rows = this.database.all<{ name: string; annotations_json: string }>(
      "SELECT name, annotations_json FROM grafana_resource WHERE group_name = ? AND resource_name = ? AND namespace = ?",
      "folder.grafana.app",
      "folders",
      namespace,
    );
    return new Map(rows.flatMap((row): Array<[string, string]> => {
      const parent = (JSON.parse(row.annotations_json) as Record<string, string>)["grafana.app/folder"];
      return parent ? [[row.name, parent]] : [];
    }));
  }

  replaceAccessGrants(
    definition: ResourceDefinition,
    namespace: string,
    name: string,
    organizationId: number,
    grants: ResourceAccessGrantInput[],
  ): ResourceAccessGrant[] {
    const generalFolder = definition.group === "folder.grafana.app" &&
      definition.resource === "folders" && name === "general";
    if (!generalFolder && !this.get(definition, namespace, name)) {
      throw new ResourceStoreError(404, "NotFound", `${definition.kind} ${name} was not found`, { name });
    }
    const previous = this.listAccessGrants(definition, namespace, name, organizationId);
    const previousCreated = new Map(previous.map((grant) => [this.accessGrantKey(grant), grant.createdAt]));
    const updatedAt = new Date().toISOString();
    this.database.transaction(() => {
      this.database.run(
        `DELETE FROM grafana_resource_access
          WHERE organization_id = ? AND group_name = ? AND resource_name = ? AND namespace = ? AND name = ?`,
        organizationId,
        definition.group,
        definition.resource,
        namespace,
        name,
      );
      for (const grant of grants) {
        const subjectId = String(grant.subjectId);
        this.database.run(
          `INSERT INTO grafana_resource_access
            (organization_id, group_name, resource_name, namespace, name, subject_kind, subject_id,
             permission, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          organizationId,
          definition.group,
          definition.resource,
          namespace,
          name,
          grant.subjectKind,
          subjectId,
          grant.permission,
          previousCreated.get(`${grant.subjectKind}:${subjectId}`) ?? updatedAt,
          updatedAt,
        );
      }
    });
    return this.listAccessGrants(definition, namespace, name, organizationId);
  }

  private accessGrantKey(grant: ResourceAccessGrant): string {
    return `${grant.subjectKind}:${grant.subjectId}`;
  }

  private toAccessGrant(row: ResourceAccessGrantRow): ResourceAccessGrant {
    const common = {
      organizationId: row.organization_id,
      group: row.group_name,
      resource: row.resource_name,
      namespace: row.namespace,
      name: row.name,
      permission: row.permission,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
    if (row.subject_kind === "role") {
      return {
        ...common,
        subjectKind: "role",
        subjectId: row.subject_id as "Viewer" | "Editor" | "Admin",
      };
    }
    return {
      ...common,
      subjectKind: row.subject_kind,
      subjectId: Number(row.subject_id),
    };
  }

  list(
    definition: ResourceDefinition,
    namespace: string,
    options: {
      limit?: number;
      continue?: string;
      labelSelector?: string;
      fieldSelector?: string;
      includeDeleted?: boolean;
      accessScope?: string;
      accessFilter?: (resource: ApiResource) => boolean;
    } = {},
  ): ResourcePage {
    if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 0)) {
      throw new ResourceStoreError(400, "BadRequest", "limit must be a non-negative integer", { limit: options.limit });
    }
    const scope = continueScope(definition, namespace, options);
    const startAfter = decodeContinue(options.continue, scope);
    const matchesLabels = labelSelectorMatcher(options.labelSelector);
    const matchesFields = fieldSelectorMatcher(options.fieldSelector, definition);
    const snapshot = this.database.transaction(() => ({
      rows: this.database.all<StoredResourceRow>(
        `${rowSelect} WHERE group_name = ? AND resource_name = ? AND namespace = ? ORDER BY name`,
        definition.group,
        definition.resource,
        namespace,
      ),
      resourceVersion: this.database.get<{ version: number }>(
        "SELECT COALESCE(MAX(id), 0) AS version FROM grafana_resource_revision",
      )?.version ?? 0,
    }));
    if (startAfter && startAfter.resourceVersion !== String(snapshot.resourceVersion)) {
      throw new ResourceStoreError(410, "Expired", "The resource list changed while it was being paginated. Restart the list request.");
    }
    const limit = options.limit && options.limit > 0 ? options.limit : Number.POSITIVE_INFINITY;
    const items: ApiResource[] = [];
    let next: string | undefined;
    for (const row of snapshot.rows) {
      if ((startAfter && row.name <= startAfter.name) || (row.deletion_timestamp && !options.includeDeleted)) {
        continue;
      }
      const resource = this.toResource(row, definition);
      if (!matchesLabels(resource) || !matchesFields(resource) || !(options.accessFilter?.(resource) ?? true)) {
        continue;
      }
      if (items.length === limit) {
        next = items.at(-1)?.metadata.name;
        break;
      }
      items.push(resource);
    }

    return {
      items,
      resourceVersion: String(snapshot.resourceVersion),
      ...(next ? { continue: encodeContinue(next, String(snapshot.resourceVersion), scope) } : {}),
    };
  }

  getRevisionTimestamp(resourceVersion: string): string | null {
    if (!/^\d+$/.test(resourceVersion)) {
      return null;
    }
    return this.database.get<{ created_at: string }>(
      "SELECT created_at FROM grafana_resource_revision WHERE id = ?",
      Number(resourceVersion),
    )?.created_at ?? null;
  }

  getRevisionTimestamps(resourceVersions: readonly string[]): Map<string, string> {
    const versions = [...new Set(resourceVersions.filter((version) => /^\d+$/.test(version)))];
    const timestamps = new Map<string, string>();
    for (let offset = 0; offset < versions.length; offset += 500) {
      const chunk = versions.slice(offset, offset + 500);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.database.all<{ id: number; created_at: string }>(
        `SELECT id, created_at FROM grafana_resource_revision WHERE id IN (${placeholders})`,
        ...chunk.map(Number),
      );
      for (const row of rows) {
        timestamps.set(String(row.id), row.created_at);
      }
    }
    return timestamps;
  }

  replace(
    definition: ResourceDefinition,
    namespace: string,
    name: string,
    body: Record<string, unknown>,
  ): { resource: ApiResource; created: boolean } {
    validateName(name, definition.maxNameLength, definition.namePattern);
    const metadata = requiredRecord(body.metadata, "metadata");
    if (metadata.name !== undefined && metadata.name !== name) {
      throw new ResourceStoreError(400, "Invalid", "metadata.name must match the resource name in the URL", {
        field: "metadata.name",
      });
    }
    this.validateBodyIdentity(definition, namespace, body, metadata);
    const inputSpec = requiredRecord(body.spec, "spec");
    const inputStatus = body.status === undefined ? undefined : requiredRecord(body.status, "status");
    const inputSecure = body.secure === undefined ? undefined : requiredRecord(body.secure, "secure");
    const replacementStatus = definition.writeStatusOnReplace && inputStatus !== undefined
      ? definition.prepareStatus?.(inputStatus) ?? inputStatus
      : undefined;
    definition.validateSpec?.(inputSpec);
    const annotations = stringMap(metadata.annotations, "metadata.annotations");
    const resourceOwnerReferences = ownerReferences(metadata.ownerReferences);
    const derivedName = definition.deriveName?.(inputSpec, annotations);
    if (derivedName !== undefined && name !== derivedName) {
      throw new ResourceStoreError(422, "Invalid", "The resource name must match the name derived from spec.spec.name and folder scope", {
        name,
        field: "metadata.name",
      });
    }
    const baseLabels = labelsWithFolder(definition, stringMap(metadata.labels, "metadata.labels"), annotations);
    const result = this.database.transaction(() => {
      const existing = this.database.get<StoredResourceRow>(
        `${rowSelect} WHERE group_name = ? AND resource_name = ? AND namespace = ? AND name = ?`,
        definition.group,
        definition.resource,
        namespace,
        name,
      );
      const existingSpec = existing ? JSON.parse(existing.spec_json) as Record<string, unknown> : undefined;
      const existingSecure = existing ? JSON.parse(existing.secure_json) as Record<string, StoredSecureValue> : {};
      const spec = definition.prepareSpec ? definition.prepareSpec(inputSpec, existingSpec, inputStatus) : inputSpec;
      const secure = inputSecure === undefined
        ? existingSecure
        : this.prepareSecureValues(definition, inputSecure, existingSecure);
      const labels = definition.prepareLabels?.(baseLabels, annotations, spec) ?? baseLabels;
      if (!existing) {
        if (metadata.resourceVersion !== undefined) {
          throw new ResourceStoreError(409, "Conflict", `${definition.kind} ${name} does not exist`, { name });
        }
        this.ensureFolderParent(definition, namespace, name, annotations);
        const createdAt = new Date().toISOString();
        const revision = this.insertRevision(createdAt);
        this.database.run(
          `INSERT INTO grafana_resource
            (group_name, api_version, resource_name, kind, namespace, name, uid, resource_version,
             generation, creation_timestamp, owner_references_json, labels_json, annotations_json,
             spec_json, secure_json, status_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          definition.group,
          `${definition.group}/${definition.version}`,
          definition.resource,
          definition.kind,
          namespace,
          name,
          randomBytes(32).toString("base64url"),
          revision,
          1,
          createdAt,
          JSON.stringify(resourceOwnerReferences),
          JSON.stringify(labels),
          JSON.stringify(annotations),
          JSON.stringify(spec),
          JSON.stringify(secure),
          JSON.stringify(replacementStatus ?? {}),
        );
        return { created: true };
      }

      this.ensureResourceIsLive(existing);
      this.checkVersion(definition, name, metadata, existing);
      this.ensureFolderParent(definition, namespace, name, annotations);
      const storedExistingSpec = JSON.parse(existing.spec_json) as Record<string, unknown>;
      const generation = stableJson(spec) === stableJson(storedExistingSpec) ? existing.generation : existing.generation + 1;
      const revision = this.insertRevision(new Date().toISOString());
      const status = replacementStatus === undefined ? existing.status_json : JSON.stringify(replacementStatus);
      this.database.run(
        `UPDATE grafana_resource SET api_version = ?, kind = ?, resource_version = ?, generation = ?,
          owner_references_json = ?, labels_json = ?, annotations_json = ?, spec_json = ?, secure_json = ?, status_json = ?
          WHERE group_name = ? AND resource_name = ? AND namespace = ? AND name = ?`,
        `${definition.group}/${definition.version}`,
        definition.kind,
        revision,
        generation,
        JSON.stringify(resourceOwnerReferences),
        JSON.stringify(labels),
        JSON.stringify(annotations),
        JSON.stringify(spec),
        JSON.stringify(secure),
        status,
        definition.group,
        definition.resource,
        namespace,
        name,
      );
      return { created: false };
    });

    const resource = this.get(definition, namespace, name);
    if (!resource) {
      throw new Error(`Updated resource ${name} could not be read from the database`);
    }
    this.publishResourceWatchEvent(definition, namespace, result.created ? "ADDED" : "MODIFIED", resource);
    return { resource, created: result.created };
  }

  patch(
    definition: ResourceDefinition,
    namespace: string,
    name: string,
    patch: Record<string, unknown>,
  ): ApiResource {
    const existing = this.get(definition, namespace, name);
    if (!existing) {
      throw new ResourceStoreError(404, "NotFound", `${definition.kind} ${name} was not found`, { name });
    }
    const merged = mergeResourcePatch(existing as unknown as Record<string, unknown>, patch, definition);
    const metadata = requiredRecord(merged.metadata, "metadata");
    metadata.resourceVersion ||= existing.metadata.resourceVersion;
    const result = this.replace(definition, namespace, name, { ...merged, metadata });
    return result.resource;
  }

  updateStatus(
    definition: ResourceDefinition,
    namespace: string,
    name: string,
    status: Record<string, unknown>,
    resourceVersion: string | undefined,
  ): ApiResource {
    this.database.transaction(() => {
      const row = this.database.get<StoredResourceRow>(
        `${rowSelect} WHERE group_name = ? AND resource_name = ? AND namespace = ? AND name = ?`,
        definition.group,
        definition.resource,
        namespace,
        name,
      );
      if (!row) {
        throw new ResourceStoreError(404, "NotFound", `${definition.kind} ${name} was not found`, { name });
      }
      this.ensureResourceIsLive(row);
      if (!resourceVersion || resourceVersion !== String(row.resource_version)) {
        throw new ResourceStoreError(409, "Conflict", `${definition.kind} ${name} has changed`, {
          name,
          resourceVersion: String(row.resource_version),
        });
      }
      const revision = this.insertRevision(new Date().toISOString());
      this.database.run(
        "UPDATE grafana_resource SET resource_version = ?, status_json = ? WHERE group_name = ? AND resource_name = ? AND namespace = ? AND name = ?",
        revision,
        JSON.stringify(status),
        definition.group,
        definition.resource,
        namespace,
        name,
      );
    });
    const updated = this.get(definition, namespace, name);
    if (!updated) {
      throw new Error(`Updated status for ${definition.kind} ${name} could not be read from the database`);
    }
    this.publishResourceWatchEvent(definition, namespace, "MODIFIED", updated);
    return updated;
  }

  delete(definition: ResourceDefinition, namespace: string, name: string): ApiResource {
    const resource = this.database.transaction(() => {
      const row = this.database.get<StoredResourceRow>(
        `${rowSelect} WHERE group_name = ? AND resource_name = ? AND namespace = ? AND name = ?`,
        definition.group,
        definition.resource,
        namespace,
        name,
      );
      if (!row) {
        throw new ResourceStoreError(404, "NotFound", `${definition.kind} ${name} was not found`, { name });
      }
      if (definition.group === "folder.grafana.app" && definition.resource === "folders") {
        this.ensureFolderIsEmpty(namespace, name);
        this.database.run(
          "DELETE FROM grafana_legacy_folder_id WHERE namespace = ? AND uid = ?",
          namespace,
          name,
        );
      }
      if (definition.group === "annotation.grafana.app" && definition.resource === "annotations") {
        this.database.run(
          "DELETE FROM grafana_legacy_annotation_id WHERE namespace = ? AND uid = ?",
          namespace,
          name,
        );
      }
      if (definition.group === "playlist.grafana.app" && definition.resource === "playlists") {
        this.database.run(
          "DELETE FROM grafana_legacy_playlist_id WHERE namespace = ? AND uid = ?",
          namespace,
          name,
        );
      }
      this.database.run(
        "DELETE FROM grafana_resource WHERE group_name = ? AND resource_name = ? AND namespace = ? AND name = ?",
        definition.group,
        definition.resource,
        namespace,
        name,
      );
      this.database.run(
        "DELETE FROM grafana_resource_access WHERE group_name = ? AND resource_name = ? AND namespace = ? AND name = ?",
        definition.group,
        definition.resource,
        namespace,
        name,
      );
      if (definition.group === "dashboard.grafana.app" && definition.resource === "dashboards") {
        this.database.run(
          "DELETE FROM grafana_classic_dashboard_snapshot WHERE namespace = ? AND uid = ?",
          namespace,
          name,
        );
        this.database.run(
          "DELETE FROM grafana_dashboard_version WHERE namespace = ? AND uid = ?",
          namespace,
          name,
        );
      }
      const revision = this.insertRevision(new Date().toISOString());
      return this.toResource({ ...row, resource_version: revision }, definition);
    });
    this.publishResourceWatchEvent(definition, namespace, "DELETED", resource);
    return resource;
  }

  softDeleteAnnotation(definition: ResourceDefinition, namespace: string, name: string): ApiResource {
    if (definition.group !== "annotation.grafana.app" || definition.resource !== "annotations") {
      throw new Error("Soft deletion is only supported for annotations");
    }
    return this.database.transaction(() => {
      const row = this.database.get<StoredResourceRow>(
        `${rowSelect} WHERE group_name = ? AND resource_name = ? AND namespace = ? AND name = ?`,
        definition.group,
        definition.resource,
        namespace,
        name,
      );
      if (!row) {
        throw new ResourceStoreError(404, "NotFound", `${definition.kind} ${name} was not found`, { name });
      }
      if (row.deletion_timestamp) {
        return this.toResource(row, definition);
      }
      const deletionTimestamp = new Date().toISOString();
      const revision = this.insertRevision(deletionTimestamp);
      this.database.run(
        "UPDATE grafana_resource SET resource_version = ?, deletion_timestamp = ? WHERE group_name = ? AND resource_name = ? AND namespace = ? AND name = ?",
        revision,
        deletionTimestamp,
        definition.group,
        definition.resource,
        namespace,
        name,
      );
      return this.toResource({
        ...row,
        resource_version: revision,
        deletion_timestamp: deletionTimestamp,
      }, definition);
    });
  }

  deleteNamespace(namespace: string): number {
    return this.database.transaction(() => {
      const result = this.database.run("DELETE FROM grafana_resource WHERE namespace = ?", namespace);
      this.database.run("DELETE FROM grafana_resource_access WHERE namespace = ?", namespace);
      this.database.run("DELETE FROM grafana_classic_dashboard_snapshot WHERE namespace = ?", namespace);
      this.database.run("DELETE FROM grafana_dashboard_version WHERE namespace = ?", namespace);
      this.database.run("DELETE FROM grafana_legacy_folder_id WHERE namespace = ?", namespace);
      this.database.run("DELETE FROM grafana_legacy_annotation_id WHERE namespace = ?", namespace);
      this.database.run("DELETE FROM grafana_legacy_playlist_id WHERE namespace = ?", namespace);
      if (result.changes > 0) {
        this.insertRevision(new Date().toISOString());
      }
      return result.changes;
    });
  }

  getClassicDashboardSnapshot(namespace: string, uid: string): ClassicDashboardSnapshot | null {
    const row = this.database.get<ClassicDashboardSnapshotRow>(
      "SELECT legacy_id, namespace, uid, generation, data_json FROM grafana_classic_dashboard_snapshot WHERE namespace = ? AND uid = ?",
      namespace,
      uid,
    );
    return row
      ? {
        id: row.legacy_id,
        namespace: row.namespace,
        uid: row.uid,
        generation: row.generation,
        data: JSON.parse(row.data_json) as Record<string, unknown>,
      }
      : null;
  }

  listClassicDashboardSnapshots(namespace: string): Map<string, ClassicDashboardSnapshot> {
    const rows = this.database.all<ClassicDashboardSnapshotRow>(
      "SELECT legacy_id, namespace, uid, generation, data_json FROM grafana_classic_dashboard_snapshot WHERE namespace = ?",
      namespace,
    );
    return new Map(rows.map((row) => [row.uid, {
      id: row.legacy_id,
      namespace: row.namespace,
      uid: row.uid,
      generation: row.generation,
      data: JSON.parse(row.data_json) as Record<string, unknown>,
    }]));
  }

  listClassicDashboardIds(namespace: string): Map<string, number> {
    const rows = this.database.all<{ uid: string; legacy_id: number }>(
      "SELECT uid, legacy_id FROM grafana_classic_dashboard_snapshot WHERE namespace = ?",
      namespace,
    );
    return new Map(rows.map((row) => [row.uid, row.legacy_id]));
  }

  listLegacyFolderIds(namespace: string): Map<string, number> {
    const rows = this.database.all<{ uid: string; legacy_id: number }>(
      "SELECT uid, legacy_id FROM grafana_legacy_folder_id WHERE namespace = ?",
      namespace,
    );
    return new Map(rows.map((row) => [row.uid, row.legacy_id]));
  }

  findClassicDashboardById(namespace: string, id: number): ClassicDashboardSnapshot | null {
    const row = this.database.get<ClassicDashboardSnapshotRow>(
      "SELECT legacy_id, namespace, uid, generation, data_json FROM grafana_classic_dashboard_snapshot WHERE namespace = ? AND legacy_id = ?",
      namespace,
      id,
    );
    return row
      ? {
        id: row.legacy_id,
        namespace: row.namespace,
        uid: row.uid,
        generation: row.generation,
        data: JSON.parse(row.data_json) as Record<string, unknown>,
      }
      : null;
  }

  getLegacyFolderId(namespace: string, uid: string): number {
    const existing = this.database.get<LegacyFolderIdRow>(
      "SELECT legacy_id, namespace, uid FROM grafana_legacy_folder_id WHERE namespace = ? AND uid = ?",
      namespace,
      uid,
    );
    if (existing) {
      return existing.legacy_id;
    }
    return this.database.transaction(() => {
      const current = this.database.get<LegacyFolderIdRow>(
        "SELECT legacy_id, namespace, uid FROM grafana_legacy_folder_id WHERE namespace = ? AND uid = ?",
        namespace,
        uid,
      );
      if (current) {
        return current.legacy_id;
      }
      const inserted = this.database.run(
        "INSERT INTO grafana_legacy_folder_id (namespace, uid) VALUES (?, ?)",
        namespace,
        uid,
      );
      return Number(inserted.lastInsertRowid);
    });
  }

  findLegacyFolderUidById(namespace: string, id: number): string | null {
    return this.database.get<LegacyFolderIdRow>(
      "SELECT legacy_id, namespace, uid FROM grafana_legacy_folder_id WHERE namespace = ? AND legacy_id = ?",
      namespace,
      id,
    )?.uid ?? null;
  }

  getLegacyAnnotationId(namespace: string, uid: string): number {
    const existing = this.database.get<LegacyAnnotationIdRow>(
      "SELECT legacy_id, namespace, uid FROM grafana_legacy_annotation_id WHERE namespace = ? AND uid = ?",
      namespace,
      uid,
    );
    if (existing) {
      return existing.legacy_id;
    }
    return this.database.transaction(() => {
      const current = this.database.get<LegacyAnnotationIdRow>(
        "SELECT legacy_id, namespace, uid FROM grafana_legacy_annotation_id WHERE namespace = ? AND uid = ?",
        namespace,
        uid,
      );
      if (current) {
        return current.legacy_id;
      }
      const inserted = this.database.run(
        "INSERT INTO grafana_legacy_annotation_id (namespace, uid) VALUES (?, ?)",
        namespace,
        uid,
      );
      return Number(inserted.lastInsertRowid);
    });
  }

  findLegacyAnnotationUidById(namespace: string, id: number): string | null {
    return this.database.get<LegacyAnnotationIdRow>(
      "SELECT legacy_id, namespace, uid FROM grafana_legacy_annotation_id WHERE namespace = ? AND legacy_id = ?",
      namespace,
      id,
    )?.uid ?? null;
  }

  getLegacyPlaylistId(namespace: string, uid: string): number {
    const existing = this.database.get<LegacyPlaylistIdRow>(
      "SELECT legacy_id, namespace, uid FROM grafana_legacy_playlist_id WHERE namespace = ? AND uid = ?",
      namespace,
      uid,
    );
    if (existing) {
      return existing.legacy_id;
    }
    return this.database.transaction(() => {
      const current = this.database.get<LegacyPlaylistIdRow>(
        "SELECT legacy_id, namespace, uid FROM grafana_legacy_playlist_id WHERE namespace = ? AND uid = ?",
        namespace,
        uid,
      );
      if (current) {
        return current.legacy_id;
      }
      const inserted = this.database.run(
        "INSERT INTO grafana_legacy_playlist_id (namespace, uid) VALUES (?, ?)",
        namespace,
        uid,
      );
      return Number(inserted.lastInsertRowid);
    });
  }

  findLegacyPlaylistUidById(namespace: string, id: number): string | null {
    return this.database.get<LegacyPlaylistIdRow>(
      "SELECT legacy_id, namespace, uid FROM grafana_legacy_playlist_id WHERE namespace = ? AND legacy_id = ?",
      namespace,
      id,
    )?.uid ?? null;
  }

  saveClassicDashboardSnapshot(
    namespace: string,
    uid: string,
    generation: number,
    data: Record<string, unknown>,
    requestedId?: number,
  ): number {
    if (requestedId !== undefined && (!Number.isSafeInteger(requestedId) || requestedId <= 0)) {
      throw new ResourceStoreError(400, "Invalid", "The legacy dashboard id must be a positive safe integer", {
        id: requestedId,
      });
    }
    return this.database.transaction(() => {
      const existing = this.database.get<ClassicDashboardSnapshotRow>(
        "SELECT legacy_id, namespace, uid, generation, data_json FROM grafana_classic_dashboard_snapshot WHERE namespace = ? AND uid = ?",
        namespace,
        uid,
      );
      const id = requestedId ?? existing?.legacy_id;
      try {
        if (existing) {
          this.database.run(
            "UPDATE grafana_classic_dashboard_snapshot SET legacy_id = ?, generation = ?, data_json = ? WHERE namespace = ? AND uid = ?",
            id,
            generation,
            JSON.stringify(data),
            namespace,
            uid,
          );
          return id!;
        }
        if (id !== undefined) {
          this.database.run(
            "INSERT INTO grafana_classic_dashboard_snapshot (legacy_id, namespace, uid, generation, data_json) VALUES (?, ?, ?, ?, ?)",
            id,
            namespace,
            uid,
            generation,
            JSON.stringify(data),
          );
          return id;
        }
        const result = this.database.run(
          "INSERT INTO grafana_classic_dashboard_snapshot (namespace, uid, generation, data_json) VALUES (?, ?, ?, ?)",
          namespace,
          uid,
          generation,
          JSON.stringify(data),
        );
        return Number(result.lastInsertRowid);
      } catch (error) {
        if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
          throw new ResourceStoreError(409, "AlreadyExists", `Legacy dashboard id ${id} already exists`, { id });
        }
        throw error;
      }
    });
  }

  recordDashboardVersion(
    namespace: string,
    uid: string,
    version: number,
    data: Record<string, unknown>,
    options: { dashboardId?: number; apiVersion?: string; createdBy?: string; message?: string } = {},
  ): DashboardVersionSnapshot {
    if (!Number.isSafeInteger(version) || version < 1) {
      throw new ResourceStoreError(400, "Invalid", "The dashboard version must be a positive safe integer", { version });
    }
    const existing = this.database.get<DashboardVersionRow>(
      "SELECT * FROM grafana_dashboard_version WHERE namespace = ? AND uid = ? AND version = ?",
      namespace,
      uid,
      version,
    );
    if (existing) {
      return this.toDashboardVersion(existing);
    }
    const message = options.message ?? "";
    const restoredMatch = /^Restored from version ([1-9][0-9]*)$/.exec(message);
    const restoredFrom = restoredMatch ? Number(restoredMatch[1]) : 0;
    const created = new Date().toISOString();
    try {
      this.database.run(
        `INSERT INTO grafana_dashboard_version
          (dashboard_id, namespace, uid, parent_version, restored_from, version, api_version,
           created_at, created_by, message, data_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        options.dashboardId ?? this.getClassicDashboardSnapshot(namespace, uid)?.id ?? 0,
        namespace,
        uid,
        Math.max(0, version - 1),
        restoredFrom,
        version,
        options.apiVersion ?? "dashboard.grafana.app/v2",
        created,
        options.createdBy ?? "Anonymous",
        message,
        JSON.stringify(data),
      );
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        const stored = this.database.get<DashboardVersionRow>(
          "SELECT * FROM grafana_dashboard_version WHERE namespace = ? AND uid = ? AND version = ?",
          namespace,
          uid,
          version,
        );
        if (stored) return this.toDashboardVersion(stored);
      }
      throw error;
    }
    const stored = this.database.get<DashboardVersionRow>(
      "SELECT * FROM grafana_dashboard_version WHERE namespace = ? AND uid = ? AND version = ?",
      namespace,
      uid,
      version,
    );
    if (!stored) {
      throw new Error(`Dashboard version ${version} for ${uid} could not be read from the database`);
    }
    return this.toDashboardVersion(stored);
  }

  getDashboardVersion(namespace: string, uid: string, version: number): DashboardVersionSnapshot | null {
    const row = this.database.get<DashboardVersionRow>(
      "SELECT * FROM grafana_dashboard_version WHERE namespace = ? AND uid = ? AND version = ?",
      namespace,
      uid,
      version,
    );
    return row ? this.toDashboardVersion(row) : null;
  }

  listDashboardVersions(
    namespace: string,
    uid: string,
    options: { limit?: number; start?: number; continueToken?: string } = {},
  ): { versions: DashboardVersionSnapshot[]; continueToken: string } {
    const limit = options.limit && options.limit > 0 ? options.limit : 1_000;
    const start = options.continueToken ? 0 : options.start ?? 0;
    if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(start) || start < 0) {
      throw new ResourceStoreError(400, "BadRequest", "Dashboard version pagination is invalid");
    }
    let afterVersion: number | undefined;
    if (options.continueToken) {
      try {
        const token = JSON.parse(Buffer.from(options.continueToken, "base64url").toString("utf8")) as Record<string, unknown>;
        if (token.namespace !== namespace || token.uid !== uid || !Number.isSafeInteger(token.afterVersion)) {
          throw new Error("scope mismatch");
        }
        afterVersion = token.afterVersion as number;
      } catch {
        throw new ResourceStoreError(400, "BadRequest", "The dashboard version continue token is invalid");
      }
    }
    const rows = this.database.all<DashboardVersionRow>(
      `SELECT * FROM grafana_dashboard_version
        WHERE namespace = ? AND uid = ?
        ORDER BY version DESC`,
      namespace,
      uid,
    );
    const filtered = rows
      .filter((row) => afterVersion === undefined || row.version < afterVersion)
      .slice(start);
    const selected = filtered.slice(0, limit);
    const nextVersion = selected.at(-1)?.version;
    const continueToken = nextVersion !== undefined && filtered.length > selected.length
      ? Buffer.from(JSON.stringify({ namespace, uid, afterVersion: nextVersion })).toString("base64url")
      : "";
    return { versions: selected.map((row) => this.toDashboardVersion(row)), continueToken };
  }

  private toDashboardVersion(row: DashboardVersionRow): DashboardVersionSnapshot {
    return {
      id: row.version,
      dashboardId: row.dashboard_id,
      uid: row.uid,
      namespace: row.namespace,
      parentVersion: row.parent_version,
      restoredFrom: row.restored_from,
      version: row.version,
      apiVersion: row.api_version,
      created: row.created_at,
      createdBy: row.created_by,
      message: row.message,
      data: JSON.parse(row.data_json) as Record<string, unknown>,
    };
  }

  private validateBodyIdentity(
    definition: ResourceDefinition,
    namespace: string,
    body: Record<string, unknown>,
    metadata: Record<string, unknown>,
  ): void {
    const expectedApiVersion = `${definition.group}/${definition.version}`;
    if (body.apiVersion !== undefined && body.apiVersion !== expectedApiVersion) {
      throw new ResourceStoreError(400, "Invalid", `apiVersion must be ${expectedApiVersion}`, { field: "apiVersion" });
    }
    if (body.kind !== undefined && body.kind !== definition.kind) {
      throw new ResourceStoreError(400, "Invalid", `kind must be ${definition.kind}`, { field: "kind" });
    }
    if (metadata.namespace !== undefined && metadata.namespace !== namespace) {
      throw new ResourceStoreError(400, "Invalid", "metadata.namespace must match the namespace in the URL", {
        field: "metadata.namespace",
      });
    }
  }

  private checkVersion(
    definition: ResourceDefinition,
    name: string,
    metadata: Record<string, unknown>,
    existing: StoredResourceRow,
  ): void {
    const requestedVersion = metadata.resourceVersion;
    if (requestedVersion !== undefined && typeof requestedVersion !== "string") {
      throw new ResourceStoreError(400, "Invalid", "metadata.resourceVersion must be a string", {
        field: "metadata.resourceVersion",
      });
    }
    if (requestedVersion === undefined || requestedVersion === "") {
      throw new ResourceStoreError(409, "Conflict", `metadata.resourceVersion is required to update ${definition.kind} ${name}`, {
        name,
        resourceVersion: String(existing.resource_version),
      });
    }
    if (requestedVersion !== String(existing.resource_version)) {
      throw new ResourceStoreError(409, "Conflict", `${definition.kind} ${name} has changed`, {
        name,
        resourceVersion: String(existing.resource_version),
      });
    }
    if (metadata.uid !== undefined && metadata.uid !== existing.uid) {
      throw new ResourceStoreError(409, "Conflict", `${definition.kind} ${name} has a different UID`, { name });
    }
  }

  private insertRevision(createdAt: string): number {
    const revision = this.database.run(
      "INSERT INTO grafana_resource_revision (created_at) VALUES (?)",
      createdAt,
    );
    return Number(revision.lastInsertRowid);
  }

  private ensureFolderParent(
    definition: ResourceDefinition,
    namespace: string,
    name: string,
    annotations: Record<string, string>,
  ): void {
    const parentName = annotations["grafana.app/folder"];
    if (!parentName) {
      return;
    }
    const parent = this.database.get<StoredResourceRow>(
      `${rowSelect} WHERE group_name = ? AND resource_name = ? AND namespace = ? AND name = ?`,
      "folder.grafana.app",
      "folders",
      namespace,
      parentName,
    );
    if (!parent) {
      throw new ResourceStoreError(404, "NotFound", `Folder ${parentName} was not found`, { name: parentName });
    }
    if (definition.group !== "folder.grafana.app" || definition.resource !== "folders") {
      return;
    }

    const visited = new Set<string>([name]);
    let current: StoredResourceRow | undefined = parent;
    while (current) {
      if (visited.has(current.name)) {
        throw new ResourceStoreError(400, "Invalid", "A folder cannot be moved beneath itself or one of its descendants", {
          name,
        });
      }
      visited.add(current.name);
      const parentOfCurrent: string | undefined = (JSON.parse(current.annotations_json) as Record<string, string>)["grafana.app/folder"];
      if (!parentOfCurrent) {
        break;
      }
      current = this.database.get<StoredResourceRow>(
        `${rowSelect} WHERE group_name = ? AND resource_name = ? AND namespace = ? AND name = ?`,
        "folder.grafana.app",
        "folders",
        namespace,
        parentOfCurrent,
      );
    }
  }

  private ensureFolderIsEmpty(namespace: string, name: string): void {
    const children = this.database.all<StoredResourceRow>(
      `${rowSelect} WHERE group_name = ? AND resource_name = ? AND namespace = ?`,
      "folder.grafana.app",
      "folders",
      namespace,
    );
    const hasChildFolder = children.some(
      (resource) => (JSON.parse(resource.annotations_json) as Record<string, string>)["grafana.app/folder"] === name,
    );
    const hasResource = this.database.all<StoredResourceRow>(
      `${rowSelect} WHERE namespace = ? AND group_name != ?`,
      namespace,
      "folder.grafana.app",
    ).some(
      (resource) => (JSON.parse(resource.annotations_json) as Record<string, string>)["grafana.app/folder"] === name,
    );
    if (hasChildFolder || hasResource) {
      throw new ResourceStoreError(400, "FolderNotEmpty", `Folder ${name} contains resources`, { name });
    }
  }

  private prepareSecureValues(
    definition: ResourceDefinition,
    input: Record<string, unknown> | undefined,
    existing: Record<string, StoredSecureValue>,
  ): Record<string, StoredSecureValue> {
    const values = structuredClone(existing);
    if (!input) {
      return values;
    }
    const allowedFields = new Set(definition.secureFields ?? []);
    for (const [field, rawValue] of Object.entries(input)) {
      if (!allowedFields.has(field)) {
        throw new ResourceStoreError(422, "Invalid", `secure.${field} is not supported`, { field: `secure.${field}` });
      }
      const secureValue = asRecord(rawValue);
      if (!secureValue) {
        throw new ResourceStoreError(422, "Invalid", `secure.${field} must be an object`, { field: `secure.${field}` });
      }
      const allowedProperties = ["create", "description", "name", "remove"];
      const unsupported = Object.keys(secureValue).find((key) => !allowedProperties.includes(key));
      if (unsupported) {
        throw new ResourceStoreError(422, "Invalid", `secure.${field}.${unsupported} is not supported`, {
          field: `secure.${field}.${unsupported}`,
        });
      }
      const actions = ["create", "name", "remove"].filter((key) => Object.hasOwn(secureValue, key));
      if (actions.length !== 1) {
        throw new ResourceStoreError(422, "Invalid", `secure.${field} must contain exactly one of create, name, or remove`, {
          field: `secure.${field}`,
        });
      }
      if (Object.hasOwn(secureValue, "description") && !Object.hasOwn(secureValue, "create")) {
        throw new ResourceStoreError(422, "Invalid", `secure.${field}.description requires create`, {
          field: `secure.${field}.description`,
        });
      }
      const createValue = secureValue.create;
      if (Object.hasOwn(secureValue, "create")) {
        if (
          typeof createValue !== "string" ||
          Array.from(createValue).length < 1 ||
          Array.from(createValue).length > 24_576 ||
          (secureValue.description !== undefined && typeof secureValue.description !== "string")
        ) {
          throw new ResourceStoreError(422, "Invalid", `secure.${field}.create must be a non-empty string of at most 24576 characters`, {
            field: `secure.${field}.create`,
          });
        }
        values[field] = {
          name: `provisioning:${randomUUID()}`,
          encryptedValue: this.encryptInlineSecureValue(createValue),
          ...(typeof secureValue.description === "string" ? { description: secureValue.description } : {}),
        };
        continue;
      }
      if (Object.hasOwn(secureValue, "name")) {
        const reference = secureValue.name;
        if (typeof reference !== "string" || Array.from(reference).length < 1 || Array.from(reference).length > 253) {
          throw new ResourceStoreError(422, "Invalid", `secure.${field}.name must be a non-empty string of at most 253 characters`, {
            field: `secure.${field}.name`,
          });
        }
        if (values[field]?.name !== reference) {
          values[field] = { name: reference };
        }
        continue;
      }
      if (typeof secureValue.remove !== "boolean") {
        throw new ResourceStoreError(422, "Invalid", `secure.${field}.remove must be a boolean`, {
          field: `secure.${field}.remove`,
        });
      }
      if (secureValue.remove) {
        delete values[field];
      }
    }
    return values;
  }

  private encryptInlineSecureValue(value: string): string {
    if (!this.encryptionKey) {
      throw new ResourceStoreError(503, "Unavailable", "Set GRAFANA_TYPESCRIPT_SECRET_KEY to store secure resource fields");
    }
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.encryptionKey, iv);
    const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return `v1:${iv.toString("base64url")}:${cipher.getAuthTag().toString("base64url")}:${ciphertext.toString("base64url")}`;
  }

  private decryptInlineSecureValue(value: string): string {
    if (!this.encryptionKey) {
      throw new ResourceStoreError(503, "Unavailable", "Set GRAFANA_TYPESCRIPT_SECRET_KEY to read secure resource fields");
    }
    try {
      const [version, ivText, authTagText, ciphertextText] = value.split(":");
      if (version !== "v1" || !ivText || !authTagText || ciphertextText === undefined) {
        throw new Error("invalid format");
      }
      const decipher = createDecipheriv("aes-256-gcm", this.encryptionKey, Buffer.from(ivText, "base64url"));
      decipher.setAuthTag(Buffer.from(authTagText, "base64url"));
      return Buffer.concat([decipher.update(Buffer.from(ciphertextText, "base64url")), decipher.final()]).toString("utf8");
    } catch {
      throw new ResourceStoreError(500, "InternalError", "A secure resource field could not be decrypted");
    }
  }

  private presentSecureValues(secureJson: string): Record<string, { name: string }> | undefined {
    const stored = JSON.parse(secureJson) as Record<string, StoredSecureValue>;
    const values = Object.fromEntries(
      Object.entries(stored).map(([field, value]) => [field, { name: value.name }]),
    );
    return Object.keys(values).length > 0 ? values : undefined;
  }

  private toResource(row: StoredResourceRow, definition: ResourceDefinition): ApiResource {
    const storedSpec = JSON.parse(row.spec_json) as Record<string, unknown>;
    const storedStatus = JSON.parse(row.status_json) as Record<string, unknown>;
    const storedOwnerReferences = JSON.parse(row.owner_references_json) as Array<Record<string, unknown>>;
    const secure = this.presentSecureValues(row.secure_json);
    return {
      apiVersion: `${definition.group}/${definition.version}`,
      kind: definition.kind,
      metadata: {
        name: row.name,
        namespace: row.namespace,
        uid: row.uid,
        resourceVersion: String(row.resource_version),
        generation: row.generation,
        creationTimestamp: row.creation_timestamp,
        ...(row.deletion_timestamp ? { deletionTimestamp: row.deletion_timestamp } : {}),
        ...(storedOwnerReferences.length > 0 ? { ownerReferences: storedOwnerReferences } : {}),
        labels: JSON.parse(row.labels_json) as Record<string, string>,
        annotations: JSON.parse(row.annotations_json) as Record<string, string>,
      },
      spec: definition.presentSpec ? definition.presentSpec(storedSpec, storedStatus) : storedSpec,
      ...(secure ? { secure } : {}),
      ...(definition.includeStatus ? {
        status: definition.presentStatus ? definition.presentStatus(storedSpec, storedStatus) : storedStatus,
      } : {}),
    };
  }

  private applyMigration(): void {
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS grafana_resource_schema_migration (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);
    const applied = this.database.get<{ version: number }>(
      "SELECT MAX(version) AS version FROM grafana_resource_schema_migration",
    )?.version ?? 0;
    if (applied < 1) {
      this.database.transaction(() => {
        this.database.exec(resourceSchema);
        this.database.run(
          "INSERT INTO grafana_resource_schema_migration (version, applied_at) VALUES (?, ?)",
          1,
          new Date().toISOString(),
        );
      });
    }
    if (applied < 2) {
      this.database.transaction(() => {
        this.database.exec(`
          CREATE TABLE grafana_classic_dashboard_snapshot (
            legacy_id INTEGER PRIMARY KEY AUTOINCREMENT,
            namespace TEXT NOT NULL,
            uid TEXT NOT NULL,
            generation INTEGER NOT NULL,
            data_json TEXT NOT NULL,
            UNIQUE (namespace, uid)
          );
        `);
        this.database.run(
          "INSERT INTO grafana_resource_schema_migration (version, applied_at) VALUES (?, ?)",
          2,
          new Date().toISOString(),
        );
      });
    }
    if (applied < 3) {
      this.database.transaction(() => {
        this.database.exec("DROP INDEX IF EXISTS grafana_classic_dashboard_uid_idx");
        this.database.run(
          "INSERT INTO grafana_resource_schema_migration (version, applied_at) VALUES (?, ?)",
          3,
          new Date().toISOString(),
        );
      });
    }
    const latestVersion = this.database.get<{ version: number }>(
      "SELECT MAX(version) AS version FROM grafana_resource_schema_migration",
    )?.version ?? 0;
    if (latestVersion < 4) {
      this.database.transaction(() => {
        this.database.exec(`
          CREATE TABLE grafana_resource_access (
            organization_id INTEGER NOT NULL,
            group_name TEXT NOT NULL,
            resource_name TEXT NOT NULL,
            namespace TEXT NOT NULL,
            name TEXT NOT NULL,
            subject_kind TEXT NOT NULL CHECK (subject_kind IN ('user', 'team', 'role')),
            subject_id TEXT NOT NULL,
            permission INTEGER NOT NULL CHECK (permission IN (1, 2, 4)),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (organization_id, group_name, resource_name, namespace, name, subject_kind, subject_id)
          );
          CREATE INDEX grafana_resource_access_subject_idx
            ON grafana_resource_access(organization_id, subject_kind, subject_id);
        `);
        this.database.run(
          "INSERT INTO grafana_resource_schema_migration (version, applied_at) VALUES (?, ?)",
          4,
          new Date().toISOString(),
        );
      });
    }
    const versionAfterAccess = this.database.get<{ version: number }>(
      "SELECT MAX(version) AS version FROM grafana_resource_schema_migration",
    )?.version ?? 0;
    if (versionAfterAccess < 5) {
      this.database.transaction(() => {
        this.database.exec(`
          CREATE TABLE grafana_dashboard_version (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            dashboard_id INTEGER NOT NULL DEFAULT 0,
            namespace TEXT NOT NULL,
            uid TEXT NOT NULL,
            parent_version INTEGER NOT NULL,
            restored_from INTEGER NOT NULL DEFAULT 0,
            version INTEGER NOT NULL,
            api_version TEXT NOT NULL,
            created_at TEXT NOT NULL,
            created_by TEXT NOT NULL,
            message TEXT NOT NULL DEFAULT '',
            data_json TEXT NOT NULL,
            UNIQUE (namespace, uid, version)
          );
          CREATE INDEX grafana_dashboard_version_list_idx
            ON grafana_dashboard_version(namespace, uid, version DESC);
          INSERT INTO grafana_dashboard_version
            (dashboard_id, namespace, uid, parent_version, restored_from, version, api_version,
             created_at, created_by, message, data_json)
          SELECT COALESCE(snapshot.legacy_id, 0), resource.namespace, resource.name,
            MAX(resource.generation - 1, 0), 0, resource.generation, resource.api_version,
            resource.creation_timestamp, 'Anonymous', '', resource.spec_json
          FROM grafana_resource AS resource
          LEFT JOIN grafana_classic_dashboard_snapshot AS snapshot
            ON snapshot.namespace = resource.namespace AND snapshot.uid = resource.name
          WHERE resource.group_name = 'dashboard.grafana.app' AND resource.resource_name = 'dashboards';
        `);
        this.database.run(
          "INSERT INTO grafana_resource_schema_migration (version, applied_at) VALUES (?, ?)",
          5,
          new Date().toISOString(),
        );
      });
    }
    const legacyFolderIdTable = this.database.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
      "grafana_legacy_folder_id",
    );
    if (!legacyFolderIdTable) {
      this.database.transaction(() => {
        this.database.exec(`
          CREATE TABLE grafana_legacy_folder_id (
            legacy_id INTEGER PRIMARY KEY AUTOINCREMENT,
            namespace TEXT NOT NULL,
            uid TEXT NOT NULL,
            UNIQUE (namespace, uid)
          );
          CREATE INDEX grafana_legacy_folder_namespace_idx
            ON grafana_legacy_folder_id(namespace, legacy_id);
          INSERT INTO grafana_legacy_folder_id (namespace, uid)
          SELECT namespace, name
          FROM grafana_resource
          WHERE group_name = 'folder.grafana.app' AND resource_name = 'folders'
          ORDER BY namespace, creation_timestamp, name;
        `);
      });
    }
    const folderIdMigration = this.database.get<{ version: number }>(
      "SELECT version FROM grafana_resource_schema_migration WHERE version = ?",
      6,
    );
    if (!folderIdMigration) {
      this.database.run(
        "INSERT INTO grafana_resource_schema_migration (version, applied_at) VALUES (?, ?)",
        6,
        new Date().toISOString(),
      );
    }
    const legacyAnnotationIdTable = this.database.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
      "grafana_legacy_annotation_id",
    );
    if (!legacyAnnotationIdTable) {
      this.database.transaction(() => {
        this.database.exec(`
          CREATE TABLE grafana_legacy_annotation_id (
            legacy_id INTEGER PRIMARY KEY AUTOINCREMENT,
            namespace TEXT NOT NULL,
            uid TEXT NOT NULL,
            UNIQUE (namespace, uid)
          );
          CREATE INDEX grafana_legacy_annotation_namespace_idx
            ON grafana_legacy_annotation_id(namespace, legacy_id);
          INSERT INTO grafana_legacy_annotation_id (namespace, uid)
          SELECT namespace, name
          FROM grafana_resource
          WHERE group_name = 'annotation.grafana.app' AND resource_name = 'annotations'
          ORDER BY namespace, creation_timestamp, name;
        `);
      });
    }
    const annotationIdMigration = this.database.get<{ version: number }>(
      "SELECT version FROM grafana_resource_schema_migration WHERE version = ?",
      7,
    );
    if (!annotationIdMigration) {
      this.database.run(
        "INSERT INTO grafana_resource_schema_migration (version, applied_at) VALUES (?, ?)",
        7,
        new Date().toISOString(),
      );
    }
    const deletionTimestampColumn = this.database.get<{ name: string }>(
      "SELECT name FROM pragma_table_info('grafana_resource') WHERE name = ?",
      "deletion_timestamp",
    );
    if (!deletionTimestampColumn) {
      this.database.exec("ALTER TABLE grafana_resource ADD COLUMN deletion_timestamp TEXT");
    }
    const annotationDeletionMigration = this.database.get<{ version: number }>(
      "SELECT version FROM grafana_resource_schema_migration WHERE version = ?",
      8,
    );
    if (!annotationDeletionMigration) {
      this.database.run(
        "INSERT INTO grafana_resource_schema_migration (version, applied_at) VALUES (?, ?)",
        8,
        new Date().toISOString(),
      );
    }
    const legacyPlaylistIdTable = this.database.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
      "grafana_legacy_playlist_id",
    );
    if (!legacyPlaylistIdTable) {
      this.database.transaction(() => {
        this.database.exec(`
          CREATE TABLE grafana_legacy_playlist_id (
            legacy_id INTEGER PRIMARY KEY AUTOINCREMENT,
            namespace TEXT NOT NULL,
            uid TEXT NOT NULL,
            UNIQUE (namespace, uid)
          );
          CREATE INDEX grafana_legacy_playlist_namespace_idx
            ON grafana_legacy_playlist_id(namespace, legacy_id);
          INSERT INTO grafana_legacy_playlist_id (namespace, uid)
          SELECT namespace, name
          FROM grafana_resource
          WHERE group_name = 'playlist.grafana.app' AND resource_name = 'playlists'
          ORDER BY namespace, creation_timestamp, name;
        `);
      });
    }
    const legacyPlaylistIdMigration = this.database.get<{ version: number }>(
      "SELECT version FROM grafana_resource_schema_migration WHERE version = ?",
      9,
    );
    if (!legacyPlaylistIdMigration) {
      this.database.run(
        "INSERT INTO grafana_resource_schema_migration (version, applied_at) VALUES (?, ?)",
        9,
        new Date().toISOString(),
      );
    }
    const secureColumn = this.database.get<{ name: string }>(
      "SELECT name FROM pragma_table_info('grafana_resource') WHERE name = ?",
      "secure_json",
    );
    if (!secureColumn) {
      this.database.exec("ALTER TABLE grafana_resource ADD COLUMN secure_json TEXT NOT NULL DEFAULT '{}'");
    }
    const secureValueMigration = this.database.get<{ version: number }>(
      "SELECT version FROM grafana_resource_schema_migration WHERE version = ?",
      10,
    );
    if (!secureValueMigration) {
      this.database.run(
        "INSERT INTO grafana_resource_schema_migration (version, applied_at) VALUES (?, ?)",
        10,
        new Date().toISOString(),
      );
    }
    const ownerReferencesColumn = this.database.get<{ name: string }>(
      "SELECT name FROM pragma_table_info('grafana_resource') WHERE name = ?",
      "owner_references_json",
    );
    if (!ownerReferencesColumn) {
      this.database.exec("ALTER TABLE grafana_resource ADD COLUMN owner_references_json TEXT NOT NULL DEFAULT '[]'");
    }
    const ownerReferencesMigration = this.database.get<{ version: number }>(
      "SELECT version FROM grafana_resource_schema_migration WHERE version = ?",
      11,
    );
    if (!ownerReferencesMigration) {
      this.database.run(
        "INSERT INTO grafana_resource_schema_migration (version, applied_at) VALUES (?, ?)",
        11,
        new Date().toISOString(),
      );
    }
    const roleGrantMigration = this.database.get<{ version: number }>(
      "SELECT version FROM grafana_resource_schema_migration WHERE version = ?",
      12,
    );
    if (!roleGrantMigration) {
      // Grants that are stored at the top of a folder chain used to add to the access of the organization
      // role, and now they replace it. Store the role access next to them, so that an upgrade locks nobody out.
      this.database.transaction(() => {
        const appliedAt = new Date().toISOString();
        this.database.run(
          `INSERT INTO grafana_resource_access
            (organization_id, group_name, resource_name, namespace, name, subject_kind, subject_id,
             permission, created_at, updated_at)
          SELECT granted.organization_id, granted.group_name, granted.resource_name, granted.namespace, granted.name,
            'role', role_default.subject_id, role_default.permission, ?, ?
          FROM (
            SELECT DISTINCT organization_id, group_name, resource_name, namespace, name FROM grafana_resource_access
          ) AS granted
          LEFT JOIN grafana_resource AS resource
            ON resource.group_name = granted.group_name AND resource.resource_name = granted.resource_name
              AND resource.namespace = granted.namespace AND resource.name = granted.name
          CROSS JOIN (
            SELECT 'Editor' AS subject_id, 2 AS permission UNION ALL SELECT 'Viewer', 1
          ) AS role_default
          WHERE COALESCE(json_extract(resource.annotations_json, '$."grafana.app/folder"'), '') IN ('', 'general')
          ON CONFLICT (organization_id, group_name, resource_name, namespace, name, subject_kind, subject_id)
          DO UPDATE SET permission = MAX(permission, excluded.permission)`,
          appliedAt,
          appliedAt,
        );
        this.database.run(
          "INSERT INTO grafana_resource_schema_migration (version, applied_at) VALUES (?, ?)",
          12,
          appliedAt,
        );
      });
    }
  }

  private ensureResourceIsLive(row: StoredResourceRow): void {
    if (row.deletion_timestamp) {
      throw new ResourceStoreError(410, "Gone", `${row.kind.toLowerCase()} \"${row.name}\" has been deleted`, { name: row.name });
    }
  }
}

export function mergePatch(target: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const result = structuredClone(target);
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete result[key];
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      const current = result[key];
      const base = current && typeof current === "object" && !Array.isArray(current)
        ? current as Record<string, unknown>
        : {};
      result[key] = mergePatch(base, value as Record<string, unknown>);
    } else {
      result[key] = value;
    }
  }
  return result;
}

export function mergeResourcePatch(
  target: Record<string, unknown>,
  patch: Record<string, unknown>,
  definition: ResourceDefinition,
): Record<string, unknown> {
  const result = mergePatch(target, patch);
  if (!definition.secureFields || !Object.hasOwn(patch, "secure")) {
    return result;
  }
  if (patch.secure === null) {
    delete result.secure;
    return result;
  }
  const patchSecure = asRecord(patch.secure);
  if (!patchSecure) {
    return result;
  }
  const secure = { ...(asRecord(target.secure) ?? {}) };
  for (const [field, value] of Object.entries(patchSecure)) {
    if (value === null) {
      delete secure[field];
    } else {
      secure[field] = structuredClone(value);
    }
  }
  if (Object.keys(secure).length > 0) {
    result.secure = secure;
  } else {
    delete result.secure;
  }
  return result;
}
