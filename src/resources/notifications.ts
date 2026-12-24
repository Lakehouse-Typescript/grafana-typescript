import type { ResourceDefinition, ResourceStore } from "./resource-store.js";
import { ResourceStoreError } from "./resource-store.js";

const notificationGroup = "notifications.alerting.grafana.app";
const notificationVersion = "v1beta1";
export const notificationAlphaVersion = "v0alpha1";

export const notificationConfigDefinition: ResourceDefinition = {
  group: notificationGroup,
  version: notificationVersion,
  resource: "configs",
  kind: "Config",
  includeStatus: true,
  statusSubresource: true,
  selectableFields: ["spec.externalAlertmanagerSync.datasourceUid"],
  searchableFields: { datasourceUid: "spec.externalAlertmanagerSync.datasourceUid" },
  defaultSearchField: "name",
};

export const inhibitionRuleDefinition: ResourceDefinition = {
  group: notificationGroup,
  version: notificationVersion,
  resource: "inhibitionrules",
  kind: "InhibitionRule",
  searchableFields: { equal: "spec.equal" },
  defaultSearchField: "name",
};

export const routingTreeDefinition: ResourceDefinition = {
  group: notificationGroup,
  version: notificationVersion,
  resource: "routingtrees",
  kind: "RoutingTree",
  selectableFields: ["spec.defaults.receiver"],
  searchableFields: { receiver: "spec.defaults.receiver" },
  defaultSearchField: "receiver",
};

export const templateGroupDefinition: ResourceDefinition = {
  group: notificationGroup,
  version: notificationVersion,
  resource: "templategroups",
  kind: "TemplateGroup",
  selectableFields: ["spec.title", "spec.kind"],
  searchableFields: { title: "spec.title", content: "spec.content", templateKind: "spec.kind" },
  defaultSearchField: "title",
};

export const timeIntervalDefinition: ResourceDefinition = {
  group: notificationGroup,
  version: notificationVersion,
  resource: "timeintervals",
  kind: "TimeInterval",
  selectableFields: ["spec.name"],
  searchableFields: { intervalName: "spec.name" },
  defaultSearchField: "intervalName",
};

export const notificationResourceDefinitions = [
  notificationConfigDefinition,
  inhibitionRuleDefinition,
  routingTreeDefinition,
  templateGroupDefinition,
  timeIntervalDefinition,
] as const;

export const notificationAlphaResourceDefinitions = notificationResourceDefinitions.map((definition) => ({
  ...definition,
  version: notificationAlphaVersion,
}));

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function invalid(field: string, message = `${field} does not match the notification resource schema`): never {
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
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    invalid(field, `${field} must be an array of strings`);
  }
}

function optionalStringFields(value: Record<string, unknown>, fields: readonly string[], prefix: string): void {
  for (const field of fields) {
    if (value[field] !== undefined && typeof value[field] !== "string") {
      invalid(`${prefix}.${field}`, `${prefix}.${field} must be a string`);
    }
  }
}

function isPrometheusDuration(value: string): boolean {
  return /^(?:0|(?=\d)(?:\d+y)?(?:\d+w)?(?:\d+d)?(?:\d+h)?(?:\d+m)?(?:\d+s)?(?:\d+ms)?)$/.test(value);
}

function optionalDurationFields(value: Record<string, unknown>, fields: readonly string[], prefix: string): void {
  for (const field of fields) {
    const duration = value[field];
    if (duration === undefined) {
      continue;
    }
    if (typeof duration !== "string" || (duration !== "" && !isPrometheusDuration(duration))) {
      invalid(`${prefix}.${field}`, `${prefix}.${field} must be a Prometheus duration`);
    }
  }
}

function validateConfigSpec(spec: Record<string, unknown>): void {
  rejectUnknownFields(spec, ["externalAlertmanagerSync"], "spec");
  if (spec.externalAlertmanagerSync === undefined) {
    return;
  }
  const sync = objectField(spec.externalAlertmanagerSync, "spec.externalAlertmanagerSync");
  rejectUnknownFields(sync, ["datasourceUid"], "spec.externalAlertmanagerSync");
  optionalStringFields(sync, ["datasourceUid"], "spec.externalAlertmanagerSync");
}

interface Matcher {
  value: unknown;
  field: string;
}

function validateMatcherQueue(initial: Matcher[]): void {
  const pending = [...initial];
  while (pending.length > 0) {
    const item = pending.pop()!;
    const matcher = objectField(item.value, item.field);
    rejectUnknownFields(matcher, ["type", "label", "value"], item.field);
    if (!(["=", "!=", "=~", "!~"].includes(String(matcher.type)) &&
        typeof matcher.label === "string" && typeof matcher.value === "string")) {
      invalid(item.field, `${item.field} must contain a valid matcher type, label, and value`);
    }
  }
}

function validateInhibitionRuleSpec(spec: Record<string, unknown>): void {
  rejectUnknownFields(spec, ["equal", "source_matchers", "target_matchers"], "spec");
  if (spec.equal !== undefined) {
    stringArray(spec.equal, "spec.equal");
  }
  for (const field of ["source_matchers", "target_matchers"] as const) {
    const value = spec[field];
    if (!Array.isArray(value) || value.length === 0) {
      invalid(`spec.${field}`, `spec.${field} must contain at least one matcher`);
    }
    validateMatcherQueue(value.map((matcher, index) => ({ value: matcher, field: `spec.${field}[${index}]` })));
  }
}

function validateRoutingTreeRoute(value: unknown, field: string): void {
  const pending: Matcher[] = [{ value, field }];
  while (pending.length > 0) {
    const item = pending.pop()!;
    const route = objectField(item.value, item.field);
    rejectUnknownFields(route, [
      "active_time_intervals", "continue", "group_by", "group_interval", "group_wait", "matchers",
      "mute_time_intervals", "receiver", "repeat_interval", "routes",
    ], item.field);
    if (typeof route.continue !== "boolean") {
      invalid(`${item.field}.continue`, `${item.field}.continue must be a boolean`);
    }
    optionalStringFields(route, ["receiver"], item.field);
    optionalDurationFields(route, ["group_interval", "group_wait", "repeat_interval"], item.field);
    for (const field of ["active_time_intervals", "group_by", "mute_time_intervals"] as const) {
      if (route[field] !== undefined) {
        stringArray(route[field], `${item.field}.${field}`);
      }
    }
    if (route.matchers !== undefined) {
      if (!Array.isArray(route.matchers)) {
        invalid(`${item.field}.matchers`, `${item.field}.matchers must be an array`);
      }
      validateMatcherQueue(route.matchers.map((matcher, index) => ({
        value: matcher,
        field: `${item.field}.matchers[${index}]`,
      })));
    }
    if (route.routes !== undefined) {
      if (!Array.isArray(route.routes)) {
        invalid(`${item.field}.routes`, `${item.field}.routes must be an array`);
      }
      for (const [index, child] of route.routes.entries()) {
        pending.push({ value: child, field: `${item.field}.routes[${index}]` });
      }
    }
  }
}

function validateRoutingTreeSpec(spec: Record<string, unknown>): void {
  rejectUnknownFields(spec, ["defaults", "routes"], "spec");
  const defaults = objectField(spec.defaults, "spec.defaults");
  rejectUnknownFields(defaults, ["group_by", "group_interval", "group_wait", "receiver", "repeat_interval"], "spec.defaults");
  if (typeof defaults.receiver !== "string") {
    invalid("spec.defaults.receiver", "spec.defaults.receiver is required");
  }
  optionalDurationFields(defaults, ["group_interval", "group_wait", "repeat_interval"], "spec.defaults");
  if (defaults.group_by !== undefined) {
    stringArray(defaults.group_by, "spec.defaults.group_by");
  }
  if (!Array.isArray(spec.routes)) {
    invalid("spec.routes", "spec.routes must be an array");
  }
  for (const [index, route] of spec.routes.entries()) {
    validateRoutingTreeRoute(route, `spec.routes[${index}]`);
  }
}

function validateTemplateGroupSpec(spec: Record<string, unknown>): void {
  rejectUnknownFields(spec, ["title", "content", "kind"], "spec");
  if (typeof spec.title !== "string") {
    invalid("spec.title", "spec.title is required and must be a string");
  }
  if (typeof spec.content !== "string") {
    invalid("spec.content", "spec.content is required and must be a string");
  }
  if (spec.kind !== "grafana" && spec.kind !== "mimir") {
    invalid("spec.kind", "spec.kind must be grafana or mimir");
  }
}

function validateTimeIntervalSpec(spec: Record<string, unknown>): void {
  rejectUnknownFields(spec, ["name", "time_intervals"], "spec");
  if (typeof spec.name !== "string" || !spec.name.trim()) {
    invalid("spec.name", "spec.name is required and must be a non-empty string");
  }
  if (!Array.isArray(spec.time_intervals)) {
    invalid("spec.time_intervals", "spec.time_intervals is required and must be an array");
  }
  for (const [index, rawInterval] of spec.time_intervals.entries()) {
    const field = `spec.time_intervals[${index}]`;
    const interval = objectField(rawInterval, field);
    rejectUnknownFields(interval, ["days_of_month", "location", "months", "times", "weekdays", "years"], field);
    optionalStringFields(interval, ["location"], field);
    for (const arrayField of ["days_of_month", "months", "weekdays", "years"] as const) {
      if (interval[arrayField] !== undefined) {
        stringArray(interval[arrayField], `${field}.${arrayField}`);
      }
    }
    if (interval.times !== undefined) {
      if (!Array.isArray(interval.times)) {
        invalid(`${field}.times`, `${field}.times must be an array`);
      }
      for (const [timeIndex, rawTime] of interval.times.entries()) {
        const timeField = `${field}.times[${timeIndex}]`;
        const time = objectField(rawTime, timeField);
        rejectUnknownFields(time, ["start_time", "end_time"], timeField);
        optionalStringFields(time, ["start_time", "end_time"], timeField);
        if (typeof time.start_time !== "string" || typeof time.end_time !== "string") {
          invalid(timeField, `${timeField}.start_time and ${timeField}.end_time are required`);
        }
      }
    }
  }
}

export function validateNotificationResourceBody(
  _store: ResourceStore,
  _namespace: string,
  body: Record<string, unknown>,
  definition: ResourceDefinition,
  _currentName?: string,
): void {
  if (body.apiVersion !== `${definition.group}/${definition.version}` || body.kind !== definition.kind) {
    throw new ResourceStoreError(400, "Invalid", `apiVersion and kind must identify ${definition.kind}`, {
      apiVersion: `${definition.group}/${definition.version}`,
      kind: definition.kind,
    });
  }
  objectField(body.metadata, "metadata");
  const spec = objectField(body.spec, "spec");
  // Alpha definitions are copies of these, so compare the resource name and not the object.
  if (definition.resource === notificationConfigDefinition.resource) {
    validateConfigSpec(spec);
  } else if (definition.resource === inhibitionRuleDefinition.resource) {
    validateInhibitionRuleSpec(spec);
  } else if (definition.resource === routingTreeDefinition.resource) {
    validateRoutingTreeSpec(spec);
  } else if (definition.resource === templateGroupDefinition.resource) {
    validateTemplateGroupSpec(spec);
  } else if (definition.resource === timeIntervalDefinition.resource) {
    validateTimeIntervalSpec(spec);
  }
}

function validateConfigStatus(status: Record<string, unknown>): void {
  rejectUnknownFields(status, ["conditions", "externalAlertmanagerSync", "observedGeneration"], "status");
  if (status.observedGeneration !== undefined &&
      (!Number.isSafeInteger(status.observedGeneration) || (status.observedGeneration as number) < 0)) {
    invalid("status.observedGeneration");
  }
  if (status.conditions !== undefined) {
    if (!Array.isArray(status.conditions)) {
      invalid("status.conditions");
    }
    for (const [index, rawCondition] of status.conditions.entries()) {
      const field = `status.conditions[${index}]`;
      const condition = objectField(rawCondition, field);
      rejectUnknownFields(condition, ["lastTransitionTime", "message", "observedGeneration", "reason", "status", "type"], field);
      if (typeof condition.type !== "string" || typeof condition.reason !== "string" ||
          typeof condition.lastTransitionTime !== "string" || !isRfc3339(condition.lastTransitionTime) ||
          !["True", "False", "Unknown"].includes(String(condition.status)) ||
          (condition.message !== undefined && typeof condition.message !== "string") ||
          (condition.observedGeneration !== undefined &&
            (!Number.isSafeInteger(condition.observedGeneration) || (condition.observedGeneration as number) < 0))) {
        invalid(field);
      }
    }
  }
  if (status.externalAlertmanagerSync !== undefined) {
    const sync = objectField(status.externalAlertmanagerSync, "status.externalAlertmanagerSync");
    rejectUnknownFields(sync, ["datasourceUid", "identifier", "origin"], "status.externalAlertmanagerSync");
    optionalStringFields(sync, ["datasourceUid", "identifier"], "status.externalAlertmanagerSync");
    if (sync.origin !== undefined && sync.origin !== "api" && sync.origin !== "ini") {
      invalid("status.externalAlertmanagerSync.origin");
    }
  }
}

function isRfc3339(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:0\d|1[0-3]):[0-5]\d|[+-]14:00)$/.exec(value);
  if (!match || !Number.isFinite(Date.parse(value))) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12) {
    return false;
  }
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
  return day >= 1 && day <= daysInMonth;
}

export function validateNotificationStatus(definition: ResourceDefinition, status: Record<string, unknown>): void {
  if (definition.resource !== notificationConfigDefinition.resource) {
    invalid("status", `${definition.kind} does not expose a status subresource`);
  }
  validateConfigStatus(status);
}
