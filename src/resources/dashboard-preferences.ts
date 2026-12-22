import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import type { GrafanaConfig } from "../config.js";
import type { AuthenticatedIdentity, AuthenticationService } from "../identity/authentication.js";
import type { TeamStore } from "../identity/team-store.js";
import type { UserStore } from "../identity/user-store.js";
import { effectiveResourcePermission, permissionAllows } from "./permissions.js";
import {
  ResourceStore,
  ResourceStoreError,
  mergePatch,
  type ApiResource,
  type ResourceDefinition,
} from "./resource-store.js";

const group = "dashboard.grafana.app";
const resource = "dashboardpreferences";
const kind = "DashboardPreferences";
const tierLabel = "dashboard.grafana.app/preferences-tier";
const folderAnnotation = "grafana.app/folder";
const rootFolderUID = "general";
const sharedWithMeFolderUID = "sharedwithme";
const maximumNameLength = 253;
const defaultMinimumRefreshInterval = "5s";

const folderDefinition: ResourceDefinition = {
  group: "folder.grafana.app",
  version: "v1",
  resource: "folders",
  kind: "Folder",
};

type DashboardPreferencesTier = "org" | "folder" | "user";

export interface DashboardMinimumRefreshIntervalProvider {
  getMinimumRefreshInterval(namespace: string): string | undefined | Promise<string | undefined>;
}

interface DashboardPreferencesScope {
  tier: DashboardPreferencesTier;
  name: string;
  folderUID?: string;
  userUID?: string;
}

interface DashboardPreferencesParams {
  namespace: string;
  name?: string;
}

interface DashboardPreferencesQuery {
  limit?: string;
  continue?: string;
  fieldSelector?: string;
  labelSelector?: string;
}

interface MergedPreferencesQuery {
  folder?: string;
  includeUser?: string;
}

interface DashboardPreferencesRequestContext {
  identity: AuthenticatedIdentity;
  namespace: string;
  organizationId: number;
  userTeamIds: ReadonlySet<number>;
}

interface DashboardPreferencesContinuePayload {
  namespace: string;
  resourceVersion: string;
  accessScope: string;
  lastName: string;
}

const dashboardFieldPaths = [
  "dashboard.preload",
  "dashboard.autoRefresh",
  "dashboard.autoRefreshIntervals",
  "dashboard.timeRange",
  "dashboard.cursorSync",
  "panels.legend.showLegend",
  "panels.legend.placement",
  "panels.legend.displayMode",
  "panels.tooltip.mode",
  "panels.tooltip.sort",
  "panels.tooltip.hideZeros",
  "panels.field.decimals",
] as const;

const resetPaths = new Set<string>(dashboardFieldPaths);

export const dashboardPreferencesDefinition: ResourceDefinition = {
  group,
  version: "v2beta1",
  resource,
  kind,
  maxNameLength: maximumNameLength,
  namePattern: /^(?:namespace|folder-[A-Za-z0-9:_\-.]+|user-[A-Za-z0-9:_\-.]+)$/,
  validateSpec: validateDashboardPreferencesSpec,
  prepareSpec: normalizeDashboardPreferencesSpec,
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function invalid(field: string, message = `${field} does not match the DashboardPreferences schema`): never {
  throw new ResourceStoreError(422, "Invalid", message, { field });
}

function badRequest(field: string, message: string): never {
  throw new ResourceStoreError(400, "BadRequest", message, { field });
}

function pickKnownFields(value: unknown, fields: readonly string[]): unknown {
  const source = asRecord(value);
  if (!source) {
    return value;
  }
  const result: Record<string, unknown> = {};
  for (const field of fields) {
    if (Object.hasOwn(source, field) && source[field] !== null) {
      result[field] = source[field];
    }
  }
  return result;
}

function normalizeDashboardPreferencesSpec(spec: Record<string, unknown>): Record<string, unknown> {
  const normalized: Record<string, unknown> = {};
  if (spec.dashboard !== undefined && spec.dashboard !== null) {
    const dashboard = pickKnownFields(spec.dashboard, [
      "preload", "autoRefresh", "autoRefreshIntervals", "timeRange", "cursorSync",
    ]);
    if (asRecord(dashboard)) {
      const fields = dashboard as Record<string, unknown>;
      if (fields.timeRange !== undefined && fields.timeRange !== null) {
        fields.timeRange = pickKnownFields(fields.timeRange, ["from", "to"]);
      }
    }
    normalized.dashboard = dashboard;
  }
  if (spec.panels !== undefined && spec.panels !== null) {
    const panels = pickKnownFields(spec.panels, ["legend", "tooltip", "field"]);
    if (asRecord(panels)) {
      const fields = panels as Record<string, unknown>;
      if (fields.legend !== undefined && fields.legend !== null) {
        fields.legend = pickKnownFields(fields.legend, ["showLegend", "placement", "displayMode"]);
      }
      if (fields.tooltip !== undefined && fields.tooltip !== null) {
        fields.tooltip = pickKnownFields(fields.tooltip, ["mode", "sort", "hideZeros"]);
      }
      if (fields.field !== undefined && fields.field !== null) {
        fields.field = pickKnownFields(fields.field, ["decimals"]);
      }
    }
    normalized.panels = panels;
  }
  if (spec.reset !== undefined && spec.reset !== null) {
    normalized.reset = spec.reset;
  }
  return normalized;
}

function validRefreshDuration(value: string): boolean {
  if (value === "" || value === "auto") {
    return true;
  }
  if (value === "0") {
    return true;
  }
  const standardDuration = /^[+\-]?(?:\d+(?:\.\d*)?|\.\d+)(?:ns|us|µs|μs|ms|s|m|h)(?:(?:\d+(?:\.\d*)?|\.\d+)(?:ns|us|µs|μs|ms|s|m|h))*$/u;
  const calendarDuration = /^\d+[dwMy]$/u;
  return standardDuration.test(value) || calendarDuration.test(value);
}

function refreshDurationNanoseconds(value: string): bigint | undefined {
  if (!validRefreshDuration(value) || value === "" || value === "auto") {
    return undefined;
  }
  if (value === "0") {
    return 0n;
  }

  const sign = value.startsWith("-") ? -1n : 1n;
  const unsigned = value.replace(/^[+-]/u, "");
  const calendarUnit = /^(\d+)([dwMy])$/u.exec(unsigned);
  if (calendarUnit) {
    const amount = BigInt(calendarUnit[1]!);
    const maximumInteger = (1n << 63n) - 1n;
    if (amount > maximumInteger) {
      return undefined;
    }
    const day = 86_400_000_000_000n;
    const year = 31_557_600_000_000_000n;
    const scale = {
      d: day,
      w: 7n * day,
      M: year / 12n,
      y: year,
    }[calendarUnit[2]! as "d" | "w" | "M" | "y"];
    return BigInt.asIntN(64, amount * scale);
  }

  const scales: Record<string, bigint> = {
    ns: 1n,
    us: 1_000n,
    "µs": 1_000n,
    "μs": 1_000n,
    ms: 1_000_000n,
    s: 1_000_000_000n,
    m: 60_000_000_000n,
    h: 3_600_000_000_000n,
  };
  let total = 0n;
  const component = /(\d+(?:\.\d*)?|\.\d+)(ns|us|µs|μs|ms|s|m|h)/gu;
  for (const match of unsigned.matchAll(component)) {
    const scale = scales[match[2]!];
    if (scale === undefined) {
      return undefined;
    }
    const numeric = match[1]!;
    const decimalPoint = numeric.indexOf(".");
    const whole = decimalPoint < 0 ? numeric : numeric.slice(0, decimalPoint);
    const fraction = decimalPoint < 0 ? "" : numeric.slice(decimalPoint + 1);
    const wholeNanoseconds = BigInt(whole || "0") * scale;
    const fractionNanoseconds = fraction
      ? BigInt(fraction) * scale / (10n ** BigInt(fraction.length))
      : 0n;
    total += wholeNanoseconds + fractionNanoseconds;
  }
  const duration = sign * total;
  const maximum = (1n << 63n) - 1n;
  const minimum = -(1n << 63n);
  return duration >= minimum && duration <= maximum ? duration : undefined;
}

interface MinimumRefreshInterval {
  nanoseconds?: bigint;
  invalidValue?: string;
}

function parseMinimumRefreshInterval(value: string): MinimumRefreshInterval {
  const normalized = value.trim();
  if (normalized === "") {
    return {};
  }
  const nanoseconds = refreshDurationNanoseconds(normalized);
  if (nanoseconds === undefined) {
    return { invalidValue: normalized };
  }
  return { nanoseconds };
}

async function minimumRefreshIntervalNanoseconds(
  namespace: string,
  fallback: string,
  provider?: DashboardMinimumRefreshIntervalProvider,
): Promise<MinimumRefreshInterval> {
  if (provider) {
    try {
      const configured = (await provider.getMinimumRefreshInterval(namespace))?.trim();
      if (configured) {
        const parsed = parseMinimumRefreshInterval(configured);
        if (parsed.nanoseconds !== undefined) {
          return parsed;
        }
      }
    } catch {
      // Grafana falls back to its instance setting when the settings service is unavailable.
    }
  }
  return parseMinimumRefreshInterval(fallback);
}

function durationBelowMinimum(value: string, minimumNanoseconds: bigint | undefined): boolean {
  if (minimumNanoseconds === undefined) {
    return false;
  }
  const duration = refreshDurationNanoseconds(value);
  return duration !== undefined && duration < minimumNanoseconds;
}

async function validateRefreshMinimum(
  candidate: Record<string, unknown>,
  existing: ApiResource | undefined,
  namespace: string,
  fallbackMinimum: string,
  provider?: DashboardMinimumRefreshIntervalProvider,
): Promise<void> {
  const candidateSpec = asRecord(candidate.spec);
  const candidateDashboard = asRecord(candidateSpec?.dashboard);
  if (!candidateDashboard) {
    return;
  }

  const existingSpec = asRecord(existing?.spec);
  const existingDashboard = asRecord(existingSpec?.dashboard);
  const changedDurations: Array<{ field: string; value: string }> = [];
  const currentRefresh = candidateDashboard.autoRefresh;
  if (typeof currentRefresh === "string" &&
      currentRefresh !== existingDashboard?.autoRefresh &&
      currentRefresh !== "" && currentRefresh !== "auto" &&
      refreshDurationNanoseconds(currentRefresh) !== undefined) {
    changedDurations.push({ field: "spec.dashboard.autoRefresh", value: currentRefresh });
  }

  const candidateIntervals = candidateDashboard.autoRefreshIntervals;
  if (Array.isArray(candidateIntervals)) {
    const existingIntervals = Array.isArray(existingDashboard?.autoRefreshIntervals)
      ? new Set(existingDashboard.autoRefreshIntervals)
      : new Set<unknown>();
    for (const [index, interval] of candidateIntervals.entries()) {
      if (typeof interval === "string" && !existingIntervals.has(interval) &&
          interval !== "auto" && refreshDurationNanoseconds(interval) !== undefined) {
        changedDurations.push({ field: `spec.dashboard.autoRefreshIntervals[${index}]`, value: interval });
      }
    }
  }

  if (changedDurations.length === 0) {
    return;
  }

  const minimum = await minimumRefreshIntervalNanoseconds(namespace, fallbackMinimum, provider);
  for (const duration of changedDurations) {
    if (minimum.invalidValue !== undefined) {
      throw new ResourceStoreError(422, "Invalid", "parsing min refresh interval " + JSON.stringify(minimum.invalidValue) + " failed", {
        field: duration.field,
      });
    }
    if (durationBelowMinimum(duration.value, minimum.nanoseconds)) {
      throw new ResourceStoreError(422, "Invalid", "Dashboard refresh interval is too low", {
        field: duration.field,
      });
    }
  }
}

function getPath(value: unknown, path: string): { found: boolean; value?: unknown } {
  let current: unknown = value;
  for (const segment of path.split(".")) {
    const record = asRecord(current);
    if (!record || !Object.hasOwn(record, segment)) {
      return { found: false };
    }
    current = record[segment];
  }
  return { found: true, value: current };
}

function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const segments = path.split(".");
  let current = target;
  for (const segment of segments.slice(0, -1)) {
    const child = asRecord(current[segment]) ?? {};
    current[segment] = child;
    current = child;
  }
  current[segments.at(-1)!] = value;
}

function validateDashboardPreferencesSpec(input: Record<string, unknown>): void {
  const spec = normalizeDashboardPreferencesSpec(input);
  const dashboard = spec.dashboard;
  if (dashboard !== undefined) {
    const defaults = asRecord(dashboard);
    if (!defaults) {
      invalid("spec.dashboard", "spec.dashboard must be an object");
    }
    if (defaults.preload !== undefined && typeof defaults.preload !== "boolean") {
      invalid("spec.dashboard.preload", "spec.dashboard.preload must be a boolean");
    }
    if (defaults.autoRefresh !== undefined) {
      if (typeof defaults.autoRefresh !== "string" || defaults.autoRefresh.length > 32) {
        invalid("spec.dashboard.autoRefresh", "spec.dashboard.autoRefresh must be a string of at most 32 characters");
      }
      if (!validRefreshDuration(defaults.autoRefresh) ||
          (defaults.autoRefresh !== "" && defaults.autoRefresh !== "auto" &&
            refreshDurationNanoseconds(defaults.autoRefresh) === undefined)) {
        invalid("spec.dashboard.autoRefresh", "spec.dashboard.autoRefresh must be a valid refresh duration, auto, or an empty string");
      }
    }
    if (defaults.autoRefreshIntervals !== undefined) {
      if (!Array.isArray(defaults.autoRefreshIntervals) || defaults.autoRefreshIntervals.length < 1 ||
          defaults.autoRefreshIntervals.length > 30) {
        invalid("spec.dashboard.autoRefreshIntervals", "spec.dashboard.autoRefreshIntervals must contain between 1 and 30 intervals");
      }
      for (const [index, interval] of defaults.autoRefreshIntervals.entries()) {
        if (typeof interval !== "string" || interval.length < 1 || interval.length > 32) {
          invalid(`spec.dashboard.autoRefreshIntervals[${index}]`, "Refresh intervals must be strings of 1 to 32 characters");
        }
        if (interval === "auto" || !validRefreshDuration(interval) ||
            refreshDurationNanoseconds(interval) === undefined) {
          invalid(`spec.dashboard.autoRefreshIntervals[${index}]`, "Refresh intervals must be valid durations");
        }
      }
    }
    if (defaults.timeRange !== undefined) {
      const timeRange = asRecord(defaults.timeRange);
      if (!timeRange || ["from", "to"].some((field) => typeof timeRange[field] !== "string" ||
          (timeRange[field] as string).length < 1 || (timeRange[field] as string).length > 64)) {
        invalid("spec.dashboard.timeRange", "spec.dashboard.timeRange requires from and to strings of 1 to 64 characters");
      }
    }
    if (defaults.cursorSync !== undefined && !["Off", "Crosshair", "Tooltip"].includes(defaults.cursorSync as string)) {
      invalid("spec.dashboard.cursorSync", "spec.dashboard.cursorSync must be Off, Crosshair, or Tooltip");
    }
  }

  if (spec.panels !== undefined) {
    if (!asRecord(spec.panels)) {
      invalid("spec.panels", "spec.panels must be an object");
    }
    invalid("spec.panels", "Panel preferences are not enabled for new dashboards yet");
  }

  if (spec.reset !== undefined) {
    if (!Array.isArray(spec.reset) || spec.reset.length > 64) {
      invalid("spec.reset", "spec.reset must be an array of at most 64 reset paths");
    }
    const seen = new Set<string>();
    for (const [index, path] of spec.reset.entries()) {
      if (typeof path !== "string" || !resetPaths.has(path)) {
        invalid(`spec.reset[${index}]`, "The reset path is not supported");
      }
      if (path.startsWith("panels.")) {
        invalid(`spec.reset[${index}]`, "Panel preferences are not enabled for new dashboards yet");
      }
      if (seen.has(path)) {
        invalid(`spec.reset[${index}]`, "A reset path can appear only once");
      }
      seen.add(path);
      if (getPath(spec, path).found) {
        invalid(`spec.reset[${index}]`, `spec.${path} is also set, so it cannot be reset in the same tier`);
      }
    }
  }
}

function scopeOf(name: string): DashboardPreferencesScope | null {
  if (name.length > maximumNameLength) {
    return null;
  }
  if (name === "namespace") {
    return { tier: "org", name };
  }
  if (name.startsWith("folder-")) {
    const folderUID = name.slice("folder-".length);
    if (!folderUID || folderUID === rootFolderUID || folderUID === sharedWithMeFolderUID ||
        !/^[A-Za-z0-9:_\-.]+$/.test(folderUID)) {
      return null;
    }
    return { tier: "folder", name, folderUID };
  }
  if (name.startsWith("user-")) {
    const userUID = name.slice("user-".length);
    if (!/^[A-Za-z0-9:_\-.]+$/.test(userUID)) {
      return null;
    }
    return { tier: "user", name, userUID };
  }
  return null;
}

function namespaceOrganizationId(namespace: string): number | null {
  if (namespace === "default") {
    return 1;
  }
  const match = /^org-([1-9][0-9]*)$/.exec(namespace);
  if (!match) {
    return null;
  }
  const organizationId = Number(match[1]);
  return Number.isSafeInteger(organizationId) ? organizationId : null;
}

function unauthorized(reply: FastifyReply, basicAuthEnabled: boolean) {
  if (basicAuthEnabled) {
    reply.header("WWW-Authenticate", 'Basic realm="Grafana"');
  }
  return reply.code(401).send({
    kind: "Status",
    apiVersion: "v1",
    metadata: {},
    status: "Failure",
    reason: "Unauthorized",
    code: 401,
    message: "Authentication is required",
  });
}

function forbidden(reply: FastifyReply, message = "The authenticated user does not have access to this preference") {
  return reply.code(403).send({
    kind: "Status",
    apiVersion: "v1",
    metadata: {},
    status: "Failure",
    reason: "Forbidden",
    code: 403,
    message,
  });
}

function notFound(reply: FastifyReply, message: string) {
  return reply.code(404).send({
    kind: "Status",
    apiVersion: "v1",
    metadata: {},
    status: "Failure",
    reason: "NotFound",
    code: 404,
    message,
  });
}

function sendError(reply: FastifyReply, error: unknown) {
  if (error instanceof ResourceStoreError) {
    return reply.code(error.statusCode).send({
      kind: "Status",
      apiVersion: "v1",
      metadata: {},
      status: "Failure",
      reason: error.reason,
      code: error.statusCode,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    });
  }
  throw error;
}

async function authorizeNamespace(
  request: FastifyRequest<{ Params: DashboardPreferencesParams }>,
  reply: FastifyReply,
  authentication: AuthenticationService,
  users: UserStore,
  teams: TeamStore | undefined,
  config: GrafanaConfig,
): Promise<DashboardPreferencesRequestContext | null> {
  const identity = await authentication.authenticate(
    request.headers.authorization,
    request.cookies?.[config.auth.loginCookieName],
  );
  if (!identity) {
    unauthorized(reply, config.auth.basicAuthEnabled);
    return null;
  }
  const organizationId = namespaceOrganizationId(request.params.namespace ?? "");
  if (!organizationId || !users.hasOrganization(organizationId)) {
    notFound(reply, `Organization namespace ${request.params.namespace} was not found`);
    return null;
  }
  if (identity.user.organizationId !== organizationId ||
      (identity.method === "service-account" && identity.user.organizationRole === "None")) {
    forbidden(reply);
    return null;
  }
  const userTeamIds = identity.method === "service-account"
    ? new Set<number>()
    : new Set(teams?.listTeamsForUser(organizationId, identity.user.id).map((team) => team.id) ?? []);
  return {
    identity,
    namespace: request.params.namespace,
    organizationId,
    userTeamIds,
  };
}

function folderPermissionLevel(
  store: ResourceStore,
  teams: TeamStore | undefined,
  context: DashboardPreferencesRequestContext,
  folderUID: string,
): number {
  return effectiveResourcePermission(
    store,
    teams,
    context.identity,
    folderDefinition,
    folderDefinition,
    context.namespace,
    folderUID,
    context.userTeamIds,
  );
}

function canReadScope(
  store: ResourceStore,
  teams: TeamStore | undefined,
  context: DashboardPreferencesRequestContext,
  scope: DashboardPreferencesScope,
): boolean {
  if (scope.tier === "org") {
    return true;
  }
  if (scope.tier === "user") {
    return context.identity.method !== "service-account" && context.identity.user.uid === scope.userUID;
  }
  return Boolean(
    store.get(folderDefinition, context.namespace, scope.folderUID!) &&
    permissionAllows(folderPermissionLevel(store, teams, context, scope.folderUID!), "read"),
  );
}

function canWriteScope(
  store: ResourceStore,
  teams: TeamStore | undefined,
  context: DashboardPreferencesRequestContext,
  scope: DashboardPreferencesScope,
): boolean {
  if (scope.tier === "org") {
    return context.identity.user.serverAdmin || context.identity.user.organizationRole === "Admin";
  }
  if (scope.tier === "user") {
    return context.identity.method !== "service-account" && context.identity.user.uid === scope.userUID;
  }
  return Boolean(
    store.get(folderDefinition, context.namespace, scope.folderUID!) &&
    permissionAllows(folderPermissionLevel(store, teams, context, scope.folderUID!), "admin"),
  );
}

function normalizeResourceBody(
  body: Record<string, unknown>,
  name: string,
  definition: ResourceDefinition,
): Record<string, unknown> {
  const metadataValue = body.metadata;
  const metadata = metadataValue === undefined ? {} : asRecord(metadataValue);
  if (!metadata) {
    throw new ResourceStoreError(400, "Invalid", "metadata must be an object", { field: "metadata" });
  }
  if (metadata.name !== undefined && metadata.name !== name) {
    throw new ResourceStoreError(400, "Invalid", "metadata.name must match the resource name in the URL", {
      field: "metadata.name",
    });
  }
  const annotations = metadata.annotations === undefined ? {} : asRecord(metadata.annotations);
  if (!annotations) {
    throw new ResourceStoreError(400, "Invalid", "metadata.annotations must be an object", {
      field: "metadata.annotations",
    });
  }
  if (typeof annotations[folderAnnotation] === "string" && annotations[folderAnnotation]) {
    badRequest("metadata.annotations.grafana.app/folder", "DashboardPreferences uses its name to identify the folder tier");
  }
  for (const key of ["grafana.app/managedBy", "grafana.app/managerId", "grafana.app/repo"]) {
    if (Object.hasOwn(annotations, key)) {
      badRequest(`metadata.annotations.${key}`, "DashboardPreferences cannot be managed by a repository");
    }
  }
  const labels = metadata.labels === undefined ? {} : asRecord(metadata.labels);
  if (!labels) {
    throw new ResourceStoreError(400, "Invalid", "metadata.labels must be an object", { field: "metadata.labels" });
  }
  const scope = scopeOf(name);
  if (!scope) {
    throw new ResourceStoreError(422, "Invalid", "metadata.name must be namespace, folder-{folderUID}, or user-{userUID}", {
      field: "metadata.name",
    });
  }
  const output = { ...body };
  output.apiVersion = `${definition.group}/${definition.version}`;
  output.kind = definition.kind;
  output.metadata = {
    ...metadata,
    name,
    labels: { ...labels, [tierLabel]: scope.tier },
    annotations,
  };
  return output;
}

function requireResourceEnvelope(body: Record<string, unknown>, definition: ResourceDefinition): void {
  const expectedVersion = `${definition.group}/${definition.version}`;
  if (body.apiVersion !== expectedVersion || body.kind !== definition.kind) {
    throw new ResourceStoreError(400, "Invalid", `apiVersion and kind must identify ${definition.kind}`, {
      apiVersion: expectedVersion,
      kind: definition.kind,
    });
  }
}

function parseLimit(value: string | undefined): number | undefined {
  if (value === undefined || value === "") {
    return undefined;
  }
  if (!/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new ResourceStoreError(400, "BadRequest", "limit must be a non-negative integer", { limit: value });
  }
  const limit = Number(value);
  if (!Number.isSafeInteger(limit)) {
    throw new ResourceStoreError(400, "BadRequest", "limit exceeds the supported range", { limit: value });
  }
  return limit;
}

function queryString(value: unknown, field: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new ResourceStoreError(400, "BadRequest", `${field} must be a single string value`, { field });
  }
  return value;
}

function parseBoolean(value: string): boolean | null {
  if (["1", "t", "T", "TRUE", "true", "True"].includes(value)) {
    return true;
  }
  if (["0", "f", "F", "FALSE", "false", "False"].includes(value)) {
    return false;
  }
  return null;
}

function selectedName(fieldSelector: string | undefined): string | undefined {
  if (!fieldSelector) {
    return undefined;
  }
  const match = /^metadata\.name(?:=|==)([A-Za-z0-9:_\-.]+)$/.exec(fieldSelector);
  if (!match) {
    throw new ResourceStoreError(400, "BadRequest", "Only a single metadata.name=<name> field selector is supported for DashboardPreferences");
  }
  return match[1]!;
}

function preferenceOrder(name: string): string {
  if (name === "namespace") {
    return "0";
  }
  if (name.startsWith("user-")) {
    return `1${name}`;
  }
  return `2${name}`;
}

function encodeContinue(payload: DashboardPreferencesContinuePayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeContinue(
  value: string,
  context: DashboardPreferencesRequestContext,
  resourceVersion: string,
  accessScope: string,
): string {
  try {
    const token = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Record<string, unknown>;
    if (token.namespace !== context.namespace || token.accessScope !== accessScope || typeof token.lastName !== "string") {
      throw new Error("invalid scope");
    }
    if (token.resourceVersion !== resourceVersion) {
      throw new ResourceStoreError(410, "Expired", "The DashboardPreferences list changed while it was being paginated. Restart the list request.");
    }
    if (!scopeOf(token.lastName)) {
      throw new Error("invalid name");
    }
    return token.lastName;
  } catch (error) {
    if (error instanceof ResourceStoreError) {
      throw error;
    }
    throw new ResourceStoreError(400, "BadRequest", "The DashboardPreferences continue token is invalid");
  }
}

function visiblePreferenceNames(
  store: ResourceStore,
  teams: TeamStore | undefined,
  context: DashboardPreferencesRequestContext,
): Set<string> {
  const names = new Set<string>(["namespace"]);
  if (context.identity.method !== "service-account") {
    names.add(`user-${context.identity.user.uid}`);
  }
  for (const folder of store.list(folderDefinition, context.namespace).items) {
    const folderUID = folder.metadata.name;
    const name = `folder-${folderUID}`;
    const scope = scopeOf(name);
    if (scope && canReadScope(store, teams, context, scope)) {
      names.add(name);
    }
  }
  return names;
}

function parseScopeForRoute(name: string): DashboardPreferencesScope | null {
  return scopeOf(name);
}

function ensureFolderTierExists(store: ResourceStore, namespace: string, scope: DashboardPreferencesScope): void {
  if (scope.tier === "folder" && !store.get(folderDefinition, namespace, scope.folderUID!)) {
    throw new ResourceStoreError(404, "NotFound", `Folder ${scope.folderUID} was not found`, {
      name: scope.folderUID,
    });
  }
}

function mergedDashboardPreferences(
  store: ResourceStore,
  teams: TeamStore | undefined,
  context: DashboardPreferencesRequestContext,
  folderUID: string,
  includeUser: boolean,
): Record<string, unknown> {
  const folderUIDs: string[] = [];
  if (folderUID && folderUID !== rootFolderUID) {
    if (folderUID === "." || folderUID === ".." || !scopeOf(`folder-${folderUID}`)) {
      throw new ResourceStoreError(400, "BadRequest", `Folder ${folderUID} cannot hold dashboards`, { folder: folderUID });
    }
    const folder = store.get(folderDefinition, context.namespace, folderUID);
    if (!folder) {
      throw new ResourceStoreError(404, "NotFound", `Folder ${folderUID} was not found`, { name: folderUID });
    }
    const targetScope = scopeOf(`folder-${folderUID}`)!;
    if (!canReadScope(store, teams, context, targetScope)) {
      throw new ResourceStoreError(403, "Forbidden", "Folder access denied", { name: folderUID });
    }
    let current: ApiResource | null = folder;
    const visited = new Set<string>();
    while (current && current.metadata.name !== rootFolderUID && !visited.has(current.metadata.name)) {
      visited.add(current.metadata.name);
      folderUIDs.push(current.metadata.name);
      const parentUID: string | undefined = current.metadata.annotations[folderAnnotation];
      current = parentUID ? store.get(folderDefinition, context.namespace, parentUID) : null;
    }
  }

  const names: string[] = [];
  if (includeUser && context.identity.method !== "service-account") {
    names.push(`user-${context.identity.user.uid}`);
  }
  names.push(...folderUIDs.map((uid) => `folder-${uid}`), "namespace");

  const tiers = names.flatMap((name) => {
    const scope = scopeOf(name);
    const item = store.get(dashboardPreferencesDefinition, context.namespace, name);
    if (!scope || !item) {
      return [];
    }
    const sourceNameVisible = scope.tier !== "folder" || canReadScope(store, teams, context, scope);
    return [{ scope, item, sourceNameVisible }];
  });
  const spec: Record<string, unknown> = {};
  const sources: Record<string, Record<string, unknown>> = {};
  for (const path of dashboardFieldPaths) {
    for (const { scope, item, sourceNameVisible } of tiers) {
      const reset = Array.isArray(item.spec.reset) && item.spec.reset.includes(path);
      const field = getPath(item.spec, path);
      if (!reset && !field.found) {
        continue;
      }
      if (!reset) {
        setPath(spec, path, field.value);
      }
      sources[path] = {
        tier: scope.tier,
        ...(sourceNameVisible ? { name: item.metadata.name } : {}),
        ...(reset ? { reset: true } : {}),
      };
      break;
    }
  }

  return {
    apiVersion: `${group}/v2beta1`,
    kind: "DashboardPreferencesMerged",
    spec,
    sources,
  };
}

export function registerDashboardPreferencesRoutes(
  app: FastifyInstance,
  store: ResourceStore,
  authentication: AuthenticationService,
  users: UserStore,
  config: GrafanaConfig,
  teams?: TeamStore,
  minimumRefreshIntervalProvider?: DashboardMinimumRefreshIntervalProvider,
): void {
  const root = `/apis/${group}/v2beta1`;
  const collection = `${root}/namespaces/:namespace/${resource}`;
  const named = `${collection}/:name`;

  app.get<{ Params: DashboardPreferencesParams; Querystring: DashboardPreferencesQuery }>(collection, async (request, reply) => {
    const context = await authorizeNamespace(request, reply, authentication, users, teams, config);
    if (!context) {
      return reply;
    }
    try {
      const labelSelector = queryString(request.query.labelSelector, "labelSelector");
      const fieldSelector = queryString(request.query.fieldSelector, "fieldSelector");
      const continueToken = queryString(request.query.continue, "continue");
      const limitValue = queryString(request.query.limit, "limit");
      if (labelSelector) {
        throw new ResourceStoreError(400, "BadRequest", "labelSelector is not supported for DashboardPreferences");
      }
      const fieldName = selectedName(fieldSelector);
      const requestedLimit = parseLimit(limitValue);
      const limit = requestedLimit === undefined || requestedLimit === 0 || requestedLimit > 500
        ? 500
        : requestedLimit;
      if (fieldName && continueToken) {
        throw new ResourceStoreError(400, "BadRequest", "continue cannot be used with a metadata.name fieldSelector");
      }
      const visibleNames = visiblePreferenceNames(store, teams, context);
      const page = store.list(dashboardPreferencesDefinition, context.namespace, {
        accessFilter: (item) => visibleNames.has(item.metadata.name),
      });
      const orderedItems = page.items
        .filter((item) => !fieldName || item.metadata.name === fieldName)
        .sort((left, right) => preferenceOrder(left.metadata.name).localeCompare(preferenceOrder(right.metadata.name)));
      const accessScope = `${context.organizationId}:${context.identity.method}:${context.identity.user.id}`;
      const lastName = continueToken
        ? decodeContinue(continueToken, context, page.resourceVersion, accessScope)
        : undefined;
      const remaining = lastName
        ? orderedItems.filter((item) => preferenceOrder(item.metadata.name) > preferenceOrder(lastName))
        : orderedItems;
      const items = remaining.slice(0, limit);
      const nextName = items.length > 0 && remaining.length > items.length ? items.at(-1)!.metadata.name : undefined;
      return reply.send({
        kind: `${kind}List`,
        apiVersion: `${group}/v2beta1`,
        metadata: {
          resourceVersion: page.resourceVersion,
          ...(nextName ? {
            continue: encodeContinue({
              namespace: context.namespace,
              resourceVersion: page.resourceVersion,
              accessScope,
              lastName: nextName,
            }),
          } : {}),
        },
        items,
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post<{ Params: DashboardPreferencesParams; Body: Record<string, unknown> }>(collection, async (request, reply) => {
    const context = await authorizeNamespace(request, reply, authentication, users, teams, config);
    if (!context) {
      return reply;
    }
    try {
      const body = asRecord(request.body);
      if (!body) {
        throw new ResourceStoreError(400, "Invalid", "The request body must be an object");
      }
      requireResourceEnvelope(body, dashboardPreferencesDefinition);
      const metadata = body.metadata === undefined ? {} : asRecord(body.metadata);
      if (!metadata) {
        throw new ResourceStoreError(400, "Invalid", "metadata must be an object", { field: "metadata" });
      }
      const name = typeof metadata.name === "string" && metadata.name ? metadata.name : "namespace";
      const scope = parseScopeForRoute(name);
      if (!scope) {
        throw new ResourceStoreError(422, "Invalid", "metadata.name must be namespace, folder-{folderUID}, or user-{userUID}", {
          field: "metadata.name",
        });
      }
      if (!canWriteScope(store, teams, context, scope)) {
        return forbidden(reply);
      }
      ensureFolderTierExists(store, context.namespace, scope);
      const candidate = normalizeResourceBody(body, name, dashboardPreferencesDefinition);
      await validateRefreshMinimum(
        candidate,
        undefined,
        context.namespace,
        config.dashboards?.minRefreshInterval ?? defaultMinimumRefreshInterval,
        minimumRefreshIntervalProvider,
      );
      const created = store.create(dashboardPreferencesDefinition, context.namespace, candidate);
      return reply.code(201).send(created);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get<{ Params: DashboardPreferencesParams }>(named, async (request, reply) => {
    const context = await authorizeNamespace(request, reply, authentication, users, teams, config);
    if (!context) {
      return reply;
    }
    const name = request.params.name ?? "";
    const scope = parseScopeForRoute(name);
    if (!scope || !canReadScope(store, teams, context, scope)) {
      return forbidden(reply);
    }
    const item = store.get(dashboardPreferencesDefinition, context.namespace, name);
    if (!item) {
      return notFound(reply, `${kind} ${name} was not found`);
    }
    return reply.send(item);
  });

  app.put<{ Params: DashboardPreferencesParams; Body: Record<string, unknown> }>(named, async (request, reply) => {
    const context = await authorizeNamespace(request, reply, authentication, users, teams, config);
    if (!context) {
      return reply;
    }
    const name = request.params.name ?? "";
    const scope = parseScopeForRoute(name);
    if (!scope || !canWriteScope(store, teams, context, scope)) {
      return forbidden(reply);
    }
    try {
      ensureFolderTierExists(store, context.namespace, scope);
      const body = asRecord(request.body);
      if (!body) {
        throw new ResourceStoreError(400, "Invalid", "The request body must be an object");
      }
      requireResourceEnvelope(body, dashboardPreferencesDefinition);
      const candidate = normalizeResourceBody(body, name, dashboardPreferencesDefinition);
      await validateRefreshMinimum(
        candidate,
        store.get(dashboardPreferencesDefinition, context.namespace, name) ?? undefined,
        context.namespace,
        config.dashboards?.minRefreshInterval ?? defaultMinimumRefreshInterval,
        minimumRefreshIntervalProvider,
      );
      const result = store.replace(dashboardPreferencesDefinition, context.namespace, name, candidate);
      return reply.code(result.created ? 201 : 200).send(result.resource);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.patch<{ Params: DashboardPreferencesParams; Body: Record<string, unknown> }>(named, async (request, reply) => {
    const context = await authorizeNamespace(request, reply, authentication, users, teams, config);
    if (!context) {
      return reply;
    }
    const name = request.params.name ?? "";
    const scope = parseScopeForRoute(name);
    if (!scope || !canWriteScope(store, teams, context, scope)) {
      return forbidden(reply);
    }
    try {
      ensureFolderTierExists(store, context.namespace, scope);
      const patch = asRecord(request.body);
      if (!patch) {
        throw new ResourceStoreError(400, "Invalid", "The request body must be an object");
      }
      const existing = store.get(dashboardPreferencesDefinition, context.namespace, name);
      const base = existing
        ? existing as unknown as Record<string, unknown>
        : {
          apiVersion: `${group}/v2beta1`,
          kind,
          metadata: { name, labels: { [tierLabel]: scope.tier }, annotations: {} },
          spec: {},
        };
      const candidate = mergePatch(base, patch);
      const metadata = asRecord(candidate.metadata) ?? {};
      if (metadata.name === undefined) {
        metadata.name = name;
      }
      if (existing && metadata.resourceVersion === undefined) {
        metadata.resourceVersion = existing.metadata.resourceVersion;
      }
      candidate.apiVersion ??= `${group}/v2beta1`;
      candidate.kind ??= kind;
      candidate.metadata = metadata;
      requireResourceEnvelope(candidate, dashboardPreferencesDefinition);
      const normalized = normalizeResourceBody(candidate, name, dashboardPreferencesDefinition);
      await validateRefreshMinimum(
        normalized,
        existing ?? undefined,
        context.namespace,
        config.dashboards?.minRefreshInterval ?? defaultMinimumRefreshInterval,
        minimumRefreshIntervalProvider,
      );
      const result = store.replace(dashboardPreferencesDefinition, context.namespace, name, normalized);
      return reply.code(result.created ? 201 : 200).send(result.resource);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.delete<{ Params: DashboardPreferencesParams }>(named, async (request, reply) => {
    const context = await authorizeNamespace(request, reply, authentication, users, teams, config);
    if (!context) {
      return reply;
    }
    const name = request.params.name ?? "";
    const scope = parseScopeForRoute(name);
    if (!scope || !canWriteScope(store, teams, context, scope)) {
      return forbidden(reply);
    }
    try {
      const deleted = store.delete(dashboardPreferencesDefinition, context.namespace, name);
      return reply.send({
        kind: "Status",
        apiVersion: "v1",
        metadata: {},
        status: "Success",
        details: { name: deleted.metadata.name, group, kind },
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get<{ Params: DashboardPreferencesParams; Querystring: MergedPreferencesQuery }>(`${collection}/merged`, async (request, reply) => {
    const context = await authorizeNamespace(request, reply, authentication, users, teams, config);
    if (!context) {
      return reply;
    }
    try {
      const rawFolder = queryString(request.query.folder, "folder") ?? "";
      const rawIncludeUser = queryString(request.query.includeUser, "includeUser");
      const includeUser = rawIncludeUser === undefined || rawIncludeUser === ""
        ? true
        : parseBoolean(rawIncludeUser);
      if (includeUser === null) {
        throw new ResourceStoreError(400, "BadRequest", "includeUser must be true or false");
      }
      return reply.send(mergedDashboardPreferences(
        store,
        teams,
        context,
        rawFolder,
        includeUser,
      ));
    } catch (error) {
      return sendError(reply, error);
    }
  });
}
