import { ResourceStoreError, type ResourceDefinition } from "./resource-store.js";

const group = "dashboard.grafana.app";
const resource = "librarypanels";
const kind = "LibraryPanel";

const panelFields = new Set([
  "type",
  "pluginVersion",
  "title",
  "description",
  "options",
  "fieldConfig",
  "datasource",
  "gridPos",
  "transparent",
  "links",
  "targets",
  "id",
  "libraryPanel",
]);
const dataSourceRefFields = new Set(["uid", "type", "apiVersion"]);
const gridPositionFields = new Set(["x", "y", "w", "h"]);

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function invalid(field: string, message: string): never {
  throw new ResourceStoreError(422, "Invalid", message, { field });
}

function validateDataSourceRef(value: unknown, field: string, allowString = false): void {
  if (value === undefined || value === null || (allowString && typeof value === "string")) {
    return;
  }
  const dataSource = asRecord(value);
  if (!dataSource) {
    invalid(field, `${field} must be a data-source reference object`);
  }
  for (const [key, entry] of Object.entries(dataSource)) {
    if (!dataSourceRefFields.has(key)) {
      invalid(`${field}.${key}`, `${field}.${key} is not supported by the alpha data-source reference`);
    }
    if (typeof entry !== "string") {
      invalid(`${field}.${key}`, `${field}.${key} must be a string`);
    }
  }
}

function validateGridPosition(value: unknown, field: string): void {
  if (value === undefined || value === null) {
    return;
  }
  const gridPos = asRecord(value);
  if (!gridPos) {
    invalid(field, `${field} must be an object`);
  }
  for (const [key, entry] of Object.entries(gridPos)) {
    if (!gridPositionFields.has(key)) {
      invalid(`${field}.${key}`, `${field}.${key} is not supported by the alpha grid-position model`);
    }
    if (!Number.isInteger(entry)) {
      invalid(`${field}.${key}`, `${field}.${key} must be an integer`);
    }
  }
}

function validateQueryLimit(value: unknown, field: string): void {
  if (value === undefined || value === null) {
    return;
  }
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return;
  }
  if (typeof value === "string" && /^[+-]?\d+$/.test(value)) {
    try {
      const parsed = BigInt(value);
      if (parsed >= -(1n << 63n) && parsed <= (1n << 63n) - 1n) return;
    } catch {
      invalid(field, `${field} must be a 64-bit integer or null`);
    }
  }
  invalid(field, `${field} must be a 64-bit integer or null`);
}

function validatePanelStorageShape(panel: Record<string, unknown>, field: string): void {
  for (const key of ["type", "pluginVersion", "title", "description"]) {
    if (panel[key] !== undefined && typeof panel[key] !== "string") {
      invalid(`${field}.${key}`, `${field}.${key} must be a string`);
    }
  }
  for (const key of ["options", "fieldConfig"]) {
    if (panel[key] !== undefined && panel[key] !== null && !asRecord(panel[key])) {
      invalid(`${field}.${key}`, `${field}.${key} must be an object`);
    }
  }
  if (panel.transparent !== undefined && typeof panel.transparent !== "boolean") {
    invalid(`${field}.transparent`, `${field}.transparent must be a boolean`);
  }
  if (panel.links !== undefined && panel.links !== null && (!Array.isArray(panel.links) || panel.links.some((link) => !asRecord(link)))) {
    invalid(`${field}.links`, `${field}.links must be an array of objects`);
  }
  validateGridPosition(panel.gridPos, `${field}.gridPos`);
  validateDataSourceRef(panel.datasource, `${field}.datasource`);
  if (panel.targets !== undefined && !Array.isArray(panel.targets)) {
    invalid(`${field}.targets`, `${field}.targets must be an array`);
  }
  for (const [index, value] of (Array.isArray(panel.targets) ? panel.targets : []).entries()) {
    const target = asRecord(value);
    if (!target) invalid(`${field}.targets[${index}]`, `${field}.targets[${index}] must be an object`);
    validateDataSourceRef(target.datasource, `${field}.targets[${index}].datasource`, true);
    validateQueryLimit(target.maxDataPoints, `${field}.targets[${index}].maxDataPoints`);
  }
}

function unknownPanelFields(panel: Record<string, unknown> | null): Record<string, unknown> {
  if (!panel) {
    return {};
  }
  return Object.fromEntries(Object.entries(panel).filter(([key]) => !panelFields.has(key)));
}

function statusWarnings(status: Record<string, unknown>): Record<string, unknown> {
  if (status.warnings === undefined) {
    return {};
  }
  if (!Array.isArray(status.warnings) || status.warnings.some((warning) => typeof warning !== "string")) {
    invalid("status.warnings", "status.warnings must be an array of strings");
  }
  return status.warnings.length > 0 ? { warnings: status.warnings } : {};
}

function betaStatus(_spec: Record<string, unknown>, status: Record<string, unknown>): Record<string, unknown> {
  return statusWarnings(status);
}

function alphaStatus(spec: Record<string, unknown>, status: Record<string, unknown>): Record<string, unknown> {
  const result = statusWarnings(status);
  const panel = asRecord(spec.panel);
  const savedMissing = asRecord(status.missing);
  const missing = savedMissing ?? unknownPanelFields(panel);
  if (Object.keys(missing).length > 0) {
    result.missing = missing;
  }
  return result;
}

function storeStatus(status: Record<string, unknown>): Record<string, unknown> {
  return statusWarnings(status);
}

function normalizeAlphaQuery(value: unknown): unknown {
  const query = asRecord(value);
  if (!query) {
    return value;
  }
  const result = { ...query };
  if (result.maxDataPoints === null) {
    delete result.maxDataPoints;
  } else if (typeof result.maxDataPoints === "string") {
    const parsed = Number(result.maxDataPoints);
    if (Number.isSafeInteger(parsed)) {
      result.maxDataPoints = parsed;
    }
  }
  if (typeof result.datasource === "string") {
    result.datasource = {
      type: "",
      ...(result.datasource ? { uid: result.datasource } : {}),
    };
  }
  return result;
}

function normalizeGridPos(value: unknown): Record<string, unknown> | null {
  const gridPos = asRecord(value);
  if (!gridPos) {
    return null;
  }
  return {
    ...gridPos,
    h: gridPos.h === undefined ? 9 : gridPos.h,
    w: gridPos.w === undefined ? 12 : gridPos.w,
  };
}

function alphaSpecToCanonical(
  spec: Record<string, unknown>,
  existingSpec?: Record<string, unknown>,
  inputStatus?: Record<string, unknown>,
): Record<string, unknown> {
  const existingPanel = asRecord(existingSpec?.panel);
  const submittedMissing = inputStatus && Object.hasOwn(inputStatus, "missing")
    ? asRecord(inputStatus.missing)
    : undefined;
  const additionalProperties = asRecord(spec.additionalProperties);
  const extras = submittedMissing ?? additionalProperties ?? unknownPanelFields(existingPanel);
  const panel: Record<string, unknown> = { ...extras };
  for (const key of panelFields) delete panel[key];
  panel.type = spec.type;
  panel.title = typeof spec.panelTitle === "string" ? spec.panelTitle : "";
  panel.description = typeof spec.description === "string" ? spec.description : "";
  panel.options = asRecord(spec.options) ?? {};
  const fieldConfig = asRecord(spec.fieldConfig) ?? {};
  if (Object.keys(fieldConfig).length > 0) panel.fieldConfig = fieldConfig;

  if (typeof spec.pluginVersion === "string" && spec.pluginVersion) {
    panel.pluginVersion = spec.pluginVersion;
  }
  if (spec.datasource !== undefined && spec.datasource !== null) {
    panel.datasource = spec.datasource;
  }
  if (asRecord(spec.gridPos)) {
    const gridPos = normalizeGridPos(spec.gridPos)!;
    if (!["x", "y", "w", "h"].every((key) => (gridPos[key] ?? 0) === 0)) {
      panel.gridPos = gridPos;
    }
  }
  if (spec.transparent === true) {
    panel.transparent = true;
  }
  if (Array.isArray(spec.links) && spec.links.length > 0) {
    panel.links = spec.links;
  }
  if (Array.isArray(spec.targets) && spec.targets.length > 0) {
    panel.targets = spec.targets.map(normalizeAlphaQuery);
  }

  delete panel.id;
  delete panel.libraryPanel;
  return {
    title: typeof spec.title === "string" ? spec.title : "",
    panel,
  };
}

function canonicalToAlphaSpec(storedSpec: Record<string, unknown>, storedStatus: Record<string, unknown> = {}): Record<string, unknown> {
  const panel = asRecord(storedSpec.panel) ?? {};
  const missing = asRecord(storedStatus.missing) ?? unknownPanelFields(panel);
  const spec: Record<string, unknown> = {
    type: typeof panel.type === "string" ? panel.type : "",
    title: typeof storedSpec.title === "string" ? storedSpec.title : "",
    options: asRecord(panel.options) ?? {},
    fieldConfig: asRecord(panel.fieldConfig) ?? {},
  };
  if (typeof panel.pluginVersion === "string" && panel.pluginVersion) spec.pluginVersion = panel.pluginVersion;
  if (typeof panel.title === "string" && panel.title) spec.panelTitle = panel.title;
  if (typeof panel.description === "string" && panel.description) spec.description = panel.description;
  if (panel.datasource !== undefined && panel.datasource !== null) spec.datasource = panel.datasource;
  if (asRecord(panel.gridPos)) spec.gridPos = normalizeGridPos(panel.gridPos);
  if (panel.transparent === true) spec.transparent = true;
  if (Array.isArray(panel.links) && panel.links.length > 0) spec.links = panel.links;
  if (Array.isArray(panel.targets) && panel.targets.length > 0) spec.targets = panel.targets.map(normalizeAlphaQuery);
  if (Object.keys(missing).length > 0) spec.additionalProperties = missing;
  return spec;
}

export const libraryPanelDefinition: ResourceDefinition = {
  group,
  version: "v1beta1",
  resource,
  kind,
  includeStatus: true,
  statusSubresource: true,
  prepareStatus: storeStatus,
  presentStatus: betaStatus,
};

export const libraryPanelAlphaDefinition: ResourceDefinition = {
  group,
  version: "v0alpha1",
  resource,
  kind,
  includeStatus: true,
  statusSubresource: true,
  prepareSpec: alphaSpecToCanonical,
  presentSpec: canonicalToAlphaSpec,
  prepareStatus: storeStatus,
  presentStatus: alphaStatus,
};

export function validateLibraryPanelResource(body: Record<string, unknown>, definition: ResourceDefinition): void {
  const spec = asRecord(body.spec);
  if (!spec) {
    throw new ResourceStoreError(422, "Invalid", "spec must be an object", { field: "spec" });
  }

  if (definition.version === "v1beta1") {
    if (typeof spec.title !== "string" || !spec.title) {
      invalid("spec.title", "spec.title must be a non-empty string");
    }
    const panel = asRecord(spec.panel);
    if (!panel) {
      invalid("spec.panel", "spec.panel must be an object");
    }
    if (typeof panel.type !== "string" || !panel.type) {
      invalid("spec.panel.type", "spec.panel.type must be a non-empty string");
    }
    for (const key of ["id", "libraryPanel"]) {
      if (key in panel) {
        invalid(`spec.panel.${key}`, `spec.panel.${key} is not supported`);
      }
    }
    validatePanelStorageShape(panel, "spec.panel");
  } else {
    if (typeof spec.type !== "string" || !spec.type) {
      invalid("spec.type", "spec.type must be a non-empty string");
    }
    if (!asRecord(spec.options)) {
      invalid("spec.options", "spec.options must be an object");
    }
    if (!asRecord(spec.fieldConfig)) {
      invalid("spec.fieldConfig", "spec.fieldConfig must be an object");
    }
    for (const field of ["title", "panelTitle", "pluginVersion", "description"]) {
      if (spec[field] !== undefined && typeof spec[field] !== "string") {
        invalid(`spec.${field}`, `spec.${field} must be a string`);
      }
    }
    validateDataSourceRef(spec.datasource, "spec.datasource");
    validateGridPosition(spec.gridPos, "spec.gridPos");
    if (spec.transparent !== undefined && typeof spec.transparent !== "boolean") {
      invalid("spec.transparent", "spec.transparent must be a boolean");
    }
    for (const field of ["links", "targets"]) {
      if (spec[field] !== undefined && (!Array.isArray(spec[field]) || spec[field].some((item) => !asRecord(item)))) {
        invalid(`spec.${field}`, `spec.${field} must be an array of objects`);
      }
    }
    validatePanelStorageShape({ targets: spec.targets }, "spec");
    if (spec.additionalProperties !== undefined && !asRecord(spec.additionalProperties)) {
      invalid("spec.additionalProperties", "spec.additionalProperties must be an object");
    }
  }

  if (body.status !== undefined) {
    const status = asRecord(body.status);
    if (!status) {
      invalid("status", "status must be an object");
    }
    validateLibraryPanelStatus(status, definition);
  }
}

export function validateLibraryPanelStatus(status: Record<string, unknown>, definition: ResourceDefinition): void {
  if (status.warnings !== undefined && (!Array.isArray(status.warnings) || status.warnings.some((warning) => typeof warning !== "string"))) {
    invalid("status.warnings", "status.warnings must be an array of strings");
  }
  if (definition.version === "v0alpha1" && status.missing !== undefined && !asRecord(status.missing)) {
    invalid("status.missing", "status.missing must be an object");
  }
  if (definition.version === "v1beta1" && status.missing !== undefined) {
    invalid("status.missing", "status.missing is only supported by the v0alpha1 library-panel API");
  }
}
