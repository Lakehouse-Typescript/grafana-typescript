import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

import integrationSchemaData from "./integration-types-v1beta1.json" with { type: "json" };
import type { ReceiverTestIntegration } from "./receiver-testing.js";
import { ResourceStoreError, type ResourceDefinition, type ResourceStore } from "./resource-store.js";

const notificationGroup = "notifications.alerting.grafana.app";
const notificationVersion = "v1beta1";
const secretStorageField = "secureSettings";

interface IntegrationFieldSchema {
  propertyName: string;
  secure: boolean;
  required?: boolean;
  showWhen?: { field: string; is: string };
  subformOptions?: IntegrationFieldSchema[] | null;
}

interface IntegrationSchemaVersion {
  version: string;
  canCreate: boolean;
  options: IntegrationFieldSchema[];
}

interface IntegrationTypeSchema {
  type: string;
  currentVersion: string;
  name: string;
  heading?: string;
  description?: string;
  info?: string;
  deprecated?: boolean;
  versions: IntegrationSchemaVersion[];
}

const integrationSchemas = integrationSchemaData as unknown as IntegrationTypeSchema[];
const schemasByType = new Map(integrationSchemas.map((schema) => [schema.type.toLocaleLowerCase(), schema]));

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function invalid(field: string, message = `${field} does not match the receiver resource schema`): never {
  throw new ResourceStoreError(422, "Invalid", message, { field });
}

function badRequest(message: string, details?: Record<string, unknown>): never {
  throw new ResourceStoreError(400, "BadRequest", message, details);
}

function rejectUnknownFields(value: Record<string, unknown>, allowed: readonly string[], field: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      invalid(`${field}.${key}`, `${field}.${key} is not supported`);
    }
  }
}

function schemaForType(type: string): IntegrationTypeSchema | undefined {
  return schemasByType.get(type.toLocaleLowerCase());
}

function schemaVersionFor(schema: IntegrationTypeSchema, version: string): IntegrationSchemaVersion | undefined {
  return schema.versions.find((candidate) => candidate.version === version);
}

function securePaths(options: readonly IntegrationFieldSchema[], prefix = ""): string[] {
  const result: string[] = [];
  for (const option of options) {
    if (typeof option.propertyName !== "string" || option.propertyName.length === 0) {
      continue;
    }
    const path = prefix ? `${prefix}.${option.propertyName}` : option.propertyName;
    if (option.secure) {
      result.push(path);
    }
    if (Array.isArray(option.subformOptions)) {
      result.push(...securePaths(option.subformOptions, path));
    }
  }
  return [...new Set(result)];
}

function matchingKeys(record: Record<string, unknown>, key: string): string[] {
  const normalized = key.toLocaleLowerCase();
  return Object.keys(record).filter((candidate) => candidate.toLocaleLowerCase() === normalized);
}

interface LocatedValue {
  parent: Record<string, unknown>;
  key: string;
  value: unknown;
}

function locateSettings(settings: Record<string, unknown>, path: string): LocatedValue[] {
  const segments = path.split(".");
  const locations: LocatedValue[] = segments.length > 1
    ? matchingKeys(settings, path).map((key) => ({ parent: settings, key, value: settings[key] }))
    : [];
  const visitNested = (current: Record<string, unknown>, index: number): void => {
    const segment = segments[index];
    if (segment === undefined) {
      return;
    }
    if (index === segments.length - 1) {
      for (const key of matchingKeys(current, segment)) {
        locations.push({ parent: current, key, value: current[key] });
      }
      return;
    }
    for (const key of matchingKeys(current, segment)) {
      const child = asRecord(current[key]);
      if (child) {
        visitNested(child, index + 1);
      }
    }
  };
  visitNested(settings, 0);
  return locations;
}

function locateSetting(settings: Record<string, unknown>, path: string): LocatedValue | undefined {
  return locateSettings(settings, path)[0];
}

function cleanSettingPath(settings: Record<string, unknown>, path: string): void {
  for (const located of locateSettings(settings, path)) {
    delete located.parent[located.key];
  }
}

function cloneRecord(value: Record<string, unknown>): Record<string, unknown> {
  return structuredClone(value);
}

function secretFields(value: unknown, field: string): Record<string, boolean> {
  if (value === undefined) {
    return {};
  }
  const record = asRecord(value);
  if (!record) {
    invalid(field, `${field} must be an object whose values are booleans`);
  }
  const fields: Record<string, boolean> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry !== "boolean") {
      invalid(`${field}.${key}`, `${field}.${key} must be a boolean`);
    }
    fields[key] = entry;
  }
  return fields;
}

function secureFieldIsSet(fields: Record<string, boolean>, path: string): boolean {
  return Object.entries(fields).some(([field, enabled]) => enabled && field.toLocaleLowerCase() === path.toLocaleLowerCase());
}

function validateRequiredSettings(
  options: readonly IntegrationFieldSchema[],
  settings: Record<string, unknown>,
  requestedSecureFields: Record<string, boolean>,
  field: string,
  prefix = "",
): void {
  for (const option of options) {
    if (!option.propertyName) {
      continue;
    }
    const path = prefix ? `${prefix}.${option.propertyName}` : option.propertyName;
    if (option.showWhen?.field) {
      const conditionValue = locateSetting(settings, option.showWhen.field)?.value;
      if (conditionValue === undefined || String(conditionValue) !== option.showWhen.is) {
        continue;
      }
    }
    const located = locateSetting(settings, path);
    const preservedSecureValue = option.secure && !located && secureFieldIsSet(requestedSecureFields, path);
    if (option.required && (!located || located.value === null || located.value === "") && !preservedSecureValue) {
      invalid(`${field}.settings.${path}`, `${field}.settings.${path} is required by the integration schema`);
    }
    const child = located ? asRecord(located.value) : null;
    if (child && Array.isArray(option.subformOptions)) {
      validateRequiredSettings(option.subformOptions, settings, requestedSecureFields, field, path);
    }
  }
}

function validateReceiverIntegration(
  value: unknown,
  field: string,
  existingIntegrations: Record<string, unknown>[],
  uidSet: Set<string>,
): void {
  const integration = asRecord(value);
  if (!integration) {
    invalid(field, `${field} must be an object`);
  }
  rejectUnknownFields(integration, ["disableResolveMessage", "secureFields", "settings", "type", "uid", "version"], field);
  if (typeof integration.type !== "string" || !integration.type.trim()) {
    invalid(`${field}.type`, `${field}.type is required and must be a non-empty string`);
  }
  if (typeof integration.version !== "string" || !integration.version.trim()) {
    invalid(`${field}.version`, `${field}.version is required and must be a non-empty string`);
  }
  if (integration.uid !== undefined && typeof integration.uid !== "string") {
    invalid(`${field}.uid`, `${field}.uid must be a string`);
  }
  if (integration.disableResolveMessage !== undefined && typeof integration.disableResolveMessage !== "boolean") {
    invalid(`${field}.disableResolveMessage`, `${field}.disableResolveMessage must be a boolean`);
  }
  if (!asRecord(integration.settings)) {
    invalid(`${field}.settings`, `${field}.settings is required and must be an object`);
  }
  secretFields(integration.secureFields, `${field}.secureFields`);

  const schema = schemaForType(integration.type);
  if (!schema) {
    badRequest(`Integration type ${integration.type} is not supported`, { field: `${field}.type`, type: integration.type });
  }
  const version = schemaVersionFor(schema, integration.version);
  if (!version) {
    badRequest(`Integration type ${schema.type} does not support version ${integration.version}`, {
      field: `${field}.version`,
      type: schema.type,
      version: integration.version,
    });
  }

  const uid = typeof integration.uid === "string" ? integration.uid : "";
  if (uid) {
    if (uidSet.has(uid)) {
      invalid(`${field}.uid`, `${field}.uid must be unique within a receiver`);
    }
    uidSet.add(uid);
  }
  const existing = existingIntegrations.find((candidate) => asRecord(candidate)?.uid === uid);
  const existingRecord = asRecord(existing);
  const matchingExistingIntegration = Boolean(
    uid && existingRecord?.type === schema.type && existingRecord.version === version.version,
  );
  if (!version.canCreate && !matchingExistingIntegration) {
    badRequest(`Integration type ${schema.type} cannot be created or changed to schema version ${version.version}`, {
      field: `${field}.version`,
      type: schema.type,
      version: version.version,
    });
  }
  const settings = asRecord(integration.settings)!;
  const requestedSecureFields = secretFields(integration.secureFields, `${field}.secureFields`);
  const existingSecureFields = secretFields(existingRecord?.secureFields, `${field}.secureFields`);
  const effectiveSecureFields: Record<string, boolean> = {};
  if (matchingExistingIntegration) {
    for (const [secureFieldName, enabled] of Object.entries(requestedSecureFields)) {
      if (enabled && secureFieldIsSet(existingSecureFields, secureFieldName)) {
        effectiveSecureFields[secureFieldName] = true;
      }
    }
  }
  validateRequiredSettings(version.options, settings, effectiveSecureFields, field);
}

export function validateReceiverResourceBody(
  store: ResourceStore,
  namespace: string,
  body: Record<string, unknown>,
  definition: ResourceDefinition,
  currentName?: string,
): void {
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
  rejectUnknownFields(spec, ["integrations", "title"], "spec");
  if (typeof spec.title !== "string" || !spec.title.trim()) {
    invalid("spec.title", "spec.title is required and must be a non-empty string");
  }
  if (!Array.isArray(spec.integrations)) {
    invalid("spec.integrations", "spec.integrations is required and must be an array");
  }
  const current = currentName ? store.get(definition, namespace, currentName) : null;
  const currentSpec = asRecord(current?.spec);
  const existingIntegrations = Array.isArray(currentSpec?.integrations)
    ? currentSpec.integrations.map(asRecord).filter((entry): entry is Record<string, unknown> => entry !== null)
    : [];
  const uidSet = new Set<string>();
  for (const [index, integration] of spec.integrations.entries()) {
    validateReceiverIntegration(integration, `spec.integrations[${index}]`, existingIntegrations, uidSet);
  }
}

function encryptionKey(value: string | undefined): Buffer | undefined {
  if (!value) {
    return undefined;
  }
  if (Buffer.byteLength(value, "utf8") < 32) {
    throw new Error("GRAFANA_TYPESCRIPT_SECRET_KEY must contain at least 32 UTF-8 bytes");
  }
  return createHash("sha256").update(value, "utf8").digest();
}

function encryptSecret(value: string, key: Buffer | undefined): string {
  if (!key) {
    throw new ResourceStoreError(503, "Unavailable", "Set GRAFANA_TYPESCRIPT_SECRET_KEY to store secure receiver fields");
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return `v1:${iv.toString("base64url")}:${cipher.getAuthTag().toString("base64url")}:${ciphertext.toString("base64url")}`;
}

function decryptSecret(value: string, key: Buffer | undefined): string {
  if (!key) {
    throw new ResourceStoreError(503, "Unavailable", "Set GRAFANA_TYPESCRIPT_SECRET_KEY to read secure receiver fields");
  }
  try {
    const [version, ivText, authTagText, ciphertextText] = value.split(":");
    if (version !== "v1" || !ivText || !authTagText || ciphertextText === undefined) {
      throw new Error("invalid encrypted receiver secret");
    }
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivText, "base64url"));
    decipher.setAuthTag(Buffer.from(authTagText, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(ciphertextText, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    throw new ResourceStoreError(503, "Unavailable", "The stored receiver secret could not be decrypted with GRAFANA_TYPESCRIPT_SECRET_KEY");
  }
}

function previousSecureSettings(value: unknown): Record<string, string> {
  const record = asRecord(value);
  if (!record) {
    return {};
  }
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry === "string") {
      result[key] = entry;
    }
  }
  return result;
}

export function resolveReceiverIntegrationForTest(
  input: Record<string, unknown>,
  receiverName: string,
  existingStoredSpec: Record<string, unknown> | undefined,
  secretKey?: string,
  resolveSecrets = true,
): ReceiverTestIntegration {
  if (typeof input.type !== "string" || !input.type.trim()) {
    invalid("integration.type", "integration.type is required and must be a non-empty string");
  }
  if (input.version !== undefined && typeof input.version !== "string") {
    invalid("integration.version", "integration.version must be a string");
  }
  if (input.uid !== undefined && typeof input.uid !== "string") {
    invalid("integration.uid", "integration.uid must be a string");
  }
  if (input.disableResolveMessage !== undefined && typeof input.disableResolveMessage !== "boolean") {
    invalid("integration.disableResolveMessage", "integration.disableResolveMessage must be a boolean");
  }
  const schema = schemaForType(input.type);
  if (!schema) {
    badRequest(`Integration type ${input.type} is not supported`, { field: "integration.type", type: input.type });
  }
  const versionName = typeof input.version === "string" && input.version ? input.version : schema.currentVersion;
  const version = schemaVersionFor(schema, versionName);
  if (!version) {
    badRequest(`Integration type ${schema.type} does not support version ${versionName}`, {
      field: "integration.version",
      type: schema.type,
      version: versionName,
    });
  }
  const settingsValue = asRecord(input.settings);
  if (!settingsValue) {
    invalid("integration.settings", "integration.settings is required and must be an object");
  }
  const settings = cloneRecord(settingsValue);
  const requestedSecureFields = secretFields(input.secureFields, "integration.secureFields");
  const uid = typeof input.uid === "string" ? input.uid : "";
  const newReceiver = receiverName === "-";
  if (newReceiver && (input.uid !== undefined || Object.keys(requestedSecureFields).length > 0)) {
    badRequest("A new receiver integration must not include a UID or secure fields");
  }
  if (!newReceiver && !uid && Object.keys(requestedSecureFields).length > 0) {
    badRequest("An integration must have a UID to be tested with secure fields");
  }

  const storedSpec = asRecord(existingStoredSpec);
  const storedIntegrations = Array.isArray(storedSpec?.integrations) ? storedSpec.integrations : [];
  const existingIntegration = uid
    ? storedIntegrations.map(asRecord).find((candidate) => candidate?.uid === uid)
    : undefined;
  if (!newReceiver && uid && !existingIntegration) {
    throw new ResourceStoreError(404, "NotFound", `Receiver integration ${uid} was not found`, { uid });
  }
  if (existingIntegration && existingIntegration.version !== version.version) {
    badRequest(`Integration version cannot be changed when testing an existing integration`, {
      field: "integration.version",
      storedVersion: existingIntegration.version,
      requestedVersion: version.version,
    });
  }

  const oldSecureSettings = previousSecureSettings(existingIntegration?.[secretStorageField]);
  const secureSettings: Record<string, string> = {};
  const availableSecureFields: Record<string, boolean> = {};
  for (const path of securePaths(version.options)) {
    const providedSecrets = locateSettings(settings, path);
    if (providedSecrets.length > 0) {
      const value = providedSecrets[0]!.value;
      if (typeof value !== "string" || providedSecrets.some((entry) => entry.value !== value)) {
        invalid(`integration.settings.${path}`, `integration.settings.${path} must be a string`);
      }
      availableSecureFields[path] = true;
      if (resolveSecrets) {
        secureSettings[path] = value;
      }
      cleanSettingPath(settings, path);
      continue;
    }
    if (!secureFieldIsSet(requestedSecureFields, path)) {
      continue;
    }
    if (existingIntegration?.type !== schema.type) {
      badRequest(`Stored secrets cannot be used with integration type ${schema.type}`, { field: `integration.settings.${path}` });
    }
    const encryptedValue = oldSecureSettings[path];
    if (encryptedValue === undefined) {
      badRequest(`Secure field ${path} is not available on the stored integration`, { field: `integration.secureFields.${path}` });
    }
    availableSecureFields[path] = true;
    if (resolveSecrets) {
      secureSettings[path] = decryptSecret(encryptedValue, encryptionKey(secretKey));
    }
  }

  validateRequiredSettings(version.options, settings, availableSecureFields, "integration");

  return {
    type: schema.type,
    version: version.version,
    settings,
    secureSettings,
    ...(uid ? { uid } : {}),
    ...(typeof input.disableResolveMessage === "boolean" ? { disableResolveMessage: input.disableResolveMessage } : {}),
  };
}

function prepareReceiverSpec(
  inputSpec: Record<string, unknown>,
  existingStoredSpec: Record<string, unknown> | undefined,
  key: Buffer | undefined,
): Record<string, unknown> {
  const spec = cloneRecord(inputSpec);
  const inputIntegrations = Array.isArray(spec.integrations) ? spec.integrations : [];
  const existingSpec = asRecord(existingStoredSpec);
  const oldIntegrations = Array.isArray(existingSpec?.integrations) ? existingSpec.integrations : [];
  const storedIntegrations: Record<string, unknown>[] = [];

  for (const input of inputIntegrations) {
    const integration = asRecord(input);
    if (!integration) {
      continue;
    }
    const schema = schemaForType(String(integration.type));
    const version = schema ? schemaVersionFor(schema, String(integration.version)) : undefined;
    const settings = cloneRecord(asRecord(integration.settings) ?? {});
    const inputSecureFields = secretFields(integration.secureFields, "spec.integrations.secureFields");
    const uid = typeof integration.uid === "string" && integration.uid ? integration.uid : randomBytes(16).toString("hex");
    const existingIntegration = oldIntegrations
      .map(asRecord)
      .find((candidate) => candidate?.uid === uid);
    const oldSecureSettings = previousSecureSettings(existingIntegration?.[secretStorageField]);
    const nextSecureSettings: Record<string, string> = {};

    for (const path of schema && version ? securePaths(version.options) : []) {
      const providedSecrets = locateSettings(settings, path);
      if (providedSecrets.length > 0) {
        const providedSecret = providedSecrets[0]!.value;
        if (typeof providedSecret !== "string" || providedSecrets.some((item) => item.value !== providedSecret)) {
          invalid(`spec.integrations.settings.${path}`, `spec.integrations.settings.${path} must be a string`);
        }
        nextSecureSettings[path] = encryptSecret(providedSecret, key);
        cleanSettingPath(settings, path);
        continue;
      }
      const requestedSecureField = Object.entries(inputSecureFields).some(
        ([field, enabled]) => enabled && field.toLocaleLowerCase() === path.toLocaleLowerCase(),
      );
      if (requestedSecureField && existingIntegration && oldSecureSettings[path] !== undefined) {
        nextSecureSettings[path] = oldSecureSettings[path]!;
      }
    }

    const storedIntegration: Record<string, unknown> = {
      ...integration,
      type: schema?.type ?? integration.type,
      uid,
      settings,
      secureFields: Object.fromEntries(Object.keys(nextSecureSettings).map((path) => [path, true])),
    };
    if (Object.keys(nextSecureSettings).length > 0) {
      storedIntegration[secretStorageField] = nextSecureSettings;
    } else {
      delete storedIntegration[secretStorageField];
    }
    storedIntegrations.push(storedIntegration);
  }
  spec.integrations = storedIntegrations;
  return spec;
}

function presentReceiverSpec(storedSpec: Record<string, unknown>): Record<string, unknown> {
  const spec = cloneRecord(storedSpec);
  const integrations = Array.isArray(spec.integrations) ? spec.integrations : [];
  spec.integrations = integrations.map((value) => {
    const integration = asRecord(value);
    if (!integration) {
      return value;
    }
    const secureValues = previousSecureSettings(integration[secretStorageField]);
    const presented: Record<string, unknown> = { ...integration };
    delete presented[secretStorageField];
    presented.secureFields = Object.fromEntries(Object.keys(secureValues).map((path) => [path, true]));
    return presented;
  });
  return spec;
}

export function createReceiverResourceDefinition(secretKey?: string, version = notificationVersion): ResourceDefinition {
  const key = encryptionKey(secretKey);
  return {
    group: notificationGroup,
    version,
    resource: "receivers",
    kind: "Receiver",
    collectionDelete: false,
    selectableFields: ["spec.title"],
    searchableFields: { title: "spec.title" },
    defaultSearchField: "title",
    prepareSpec: (spec, existingStoredSpec) => prepareReceiverSpec(spec, existingStoredSpec, key),
    presentSpec: presentReceiverSpec,
  };
}

export function integrationTypeSchemaList(namespace: string, version = notificationVersion) {
  const schemas = [...integrationSchemas].sort((left, right) => left.type < right.type ? -1 : left.type > right.type ? 1 : 0);
  return {
    apiVersion: `${notificationGroup}/${version}`,
    kind: "IntegrationTypeSchemaList",
    metadata: {},
    items: schemas.map((schema) => ({
      metadata: { name: schema.type, namespace },
      spec: schema,
    })),
  };
}
