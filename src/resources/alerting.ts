import type { ApiResource, ResourceDefinition, ResourceStore } from "./resource-store.js";
import { ResourceStoreError } from "./resource-store.js";

const folderDefinition: ResourceDefinition = {
  group: "folder.grafana.app",
  version: "v1",
  resource: "folders",
  kind: "Folder",
};

const alertingGroup = "rules.alerting.grafana.app";
const alertingVersion = "v1beta1";
const folderLabel = "grafana.app/folder";

export const alertRuleDefinition: ResourceDefinition = {
  group: alertingGroup,
  version: alertingVersion,
  resource: "alertrules",
  kind: "AlertRule",
  maxNameLength: 40,
  namePattern: /^[a-zA-Z0-9_-]+$/,
  includeStatus: true,
  statusSubresource: true,
  folderScoped: true,
  selectableFields: [
    "spec.title",
    "spec.paused",
    "spec.panelRef.dashboardUID",
    "spec.panelRef.panelID",
    "spec.notificationSettings.type",
    "spec.notificationSettings.receiver",
    "spec.notificationSettings.routingTree",
  ],
};

export const recordingRuleDefinition: ResourceDefinition = {
  group: alertingGroup,
  version: alertingVersion,
  resource: "recordingrules",
  kind: "RecordingRule",
  maxNameLength: 40,
  namePattern: /^[a-zA-Z0-9_-]+$/,
  includeStatus: true,
  statusSubresource: true,
  folderScoped: true,
  selectableFields: ["spec.title", "spec.paused", "spec.metric", "spec.targetDatasourceUID"],
};

export const ruleSequenceDefinition: ResourceDefinition = {
  group: alertingGroup,
  version: alertingVersion,
  resource: "rulesequences",
  kind: "RuleSequence",
  includeStatus: true,
  statusSubresource: true,
  folderScoped: true,
};

export const configDefinition: ResourceDefinition = {
  group: alertingGroup,
  version: "v0alpha1",
  resource: "configs",
  kind: "Config",
  includeStatus: true,
  statusSubresource: true,
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function invalid(field: string, message = `${field} does not match the alerting resource schema`): never {
  throw new ResourceStoreError(422, "Invalid", message, { field });
}

function rejected(message: string, details?: Record<string, unknown>): never {
  throw new ResourceStoreError(400, "BadRequest", message, details);
}

function objectField(value: unknown, field: string): Record<string, unknown> {
  const object = asRecord(value);
  if (!object) {
    invalid(field, `${field} must be an object`);
  }
  return object;
}

function stringMap(value: unknown, field: string): void {
  const map = objectField(value, field);
  for (const [key, entry] of Object.entries(map)) {
    if (typeof entry !== "string") {
      invalid(`${field}.${key}`, `${field}.${key} must be a string`);
    }
  }
}

function rejectUnknownFields(value: Record<string, unknown>, allowed: readonly string[], field: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      invalid(`${field}.${key}`, `${field}.${key} is not supported`);
    }
  }
}

function matchesDuration(value: unknown, milliseconds = false): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const units = milliseconds
    ? /^(?:0|(?=\d)(?:\d+y)?(?:\d+w)?(?:\d+d)?(?:\d+h)?(?:\d+m)?(?:\d+s)?(?:\d+ms)?)$/
    : /^(?:0|(?=\d)(?:\d+y)?(?:\d+w)?(?:\d+d)?(?:\d+h)?(?:\d+m)?(?:\d+s)?)$/;
  return units.test(value);
}

function validateTrigger(value: unknown, field = "spec.trigger"): void {
  const trigger = objectField(value, field);
  rejectUnknownFields(trigger, ["interval"], field);
  if (!matchesDuration(trigger.interval)) {
    invalid(`${field}.interval`, `${field}.interval must be a Prometheus duration`);
  }
  const interval = prometheusDurationMilliseconds(trigger.interval);
  if (interval <= 0) {
    rejected("trigger interval must be greater than 0", { field: `${field}.interval` });
  }
  if (interval % 10_000 !== 0) {
    rejected("trigger interval must be a multiple of the 10s base evaluation interval", { field: `${field}.interval` });
  }
}

function validateRelativeTimeRange(value: unknown, field: string): void {
  const range = objectField(value, field);
  rejectUnknownFields(range, ["from", "to"], field);
  if (!matchesDuration(range.from, true) || !matchesDuration(range.to, true)) {
    invalid(field, `${field}.from and ${field}.to must be Prometheus durations`);
  }
}

function validateExpressions(value: unknown, field: string): void {
  const expressions = objectField(value, field);
  const entries = Object.entries(expressions);
  if (entries.length === 0) {
    invalid(field, `${field} must contain at least one expression`);
  }
  let sourceCount = 0;
  for (const [refId, rawExpression] of entries) {
    const expression = objectField(rawExpression, `${field}.${refId}`);
    rejectUnknownFields(expression, ["datasourceUID", "model", "queryType", "relativeTimeRange", "source"], `${field}.${refId}`);
    if (!asRecord(expression.model)) {
      invalid(`${field}.${refId}.model`, `${field}.${refId}.model must be an object`);
    }
    if (expression.datasourceUID !== undefined &&
        (typeof expression.datasourceUID !== "string" || !/^[a-zA-Z0-9_-]+$/.test(expression.datasourceUID))) {
      invalid(`${field}.${refId}.datasourceUID`, `${field}.${refId}.datasourceUID is invalid`);
    }
    if (expression.queryType !== undefined && typeof expression.queryType !== "string") {
      invalid(`${field}.${refId}.queryType`);
    }
    if (expression.relativeTimeRange !== undefined) {
      validateRelativeTimeRange(expression.relativeTimeRange, `${field}.${refId}.relativeTimeRange`);
    }
    if (expression.datasourceUID !== undefined && expression.datasourceUID !== "__expr__") {
      const range = asRecord(expression.relativeTimeRange);
      if (!range) {
        rejected("query expressions must have a relative time range", { field: `${field}.${refId}.relativeTimeRange` });
      }
      if (prometheusDurationMilliseconds(range.from as string) <= prometheusDurationMilliseconds(range.to as string)) {
        rejected("query expression relative time range from must be greater than to", {
          field: `${field}.${refId}.relativeTimeRange`,
        });
      }
    }
    if (expression.source !== undefined && typeof expression.source !== "boolean") {
      invalid(`${field}.${refId}.source`);
    }
    if (expression.source === true) {
      sourceCount += 1;
    }
  }
  if (sourceCount !== 1) {
    invalid(field, `${field} must mark exactly one expression as the source`);
  }
}

function validateNotificationSettings(value: unknown): void {
  const settings = objectField(value, "spec.notificationSettings");
  if (settings.type === "SimplifiedRouting") {
    rejectUnknownFields(settings, ["type", "receiver", "groupBy", "groupWait", "groupInterval", "repeatInterval", "muteTimeIntervals", "activeTimeIntervals"], "spec.notificationSettings");
    if (typeof settings.receiver !== "string") {
      invalid("spec.notificationSettings.receiver");
    }
    if (settings.groupBy !== undefined &&
        (!Array.isArray(settings.groupBy) || settings.groupBy.some((item) => typeof item !== "string"))) {
      invalid("spec.notificationSettings.groupBy");
    }
    for (const field of ["groupWait", "groupInterval", "repeatInterval"]) {
      if (settings[field] !== undefined && !matchesDuration(settings[field])) {
        invalid(`spec.notificationSettings.${field}`);
      }
    }
    for (const field of ["muteTimeIntervals", "activeTimeIntervals"]) {
      if (settings[field] !== undefined &&
          (!Array.isArray(settings[field]) || settings[field].some((item) => typeof item !== "string"))) {
        invalid(`spec.notificationSettings.${field}`);
      }
    }
    return;
  }
  if (settings.type === "NamedRoutingTree") {
    rejectUnknownFields(settings, ["type", "routingTree"], "spec.notificationSettings");
    if (typeof settings.routingTree !== "string") {
      invalid("spec.notificationSettings.routingTree");
    }
    return;
  }
  invalid("spec.notificationSettings.type", "spec.notificationSettings.type must be SimplifiedRouting or NamedRoutingTree");
}

function validateAlertRule(body: Record<string, unknown>): void {
  const spec = objectField(body.spec, "spec");
  rejectUnknownFields(spec, [
    "title", "trigger", "expressions", "noDataState", "execErrState", "for", "keepFiringFor",
    "missingSeriesEvalsToResolve", "paused", "labels", "annotations", "panelRef", "notificationSettings",
  ], "spec");
  if (typeof spec.title !== "string" || spec.title.length === 0 || spec.title.length > 190) {
    rejected("alert rule title must contain 1 to 190 characters", { field: "spec.title" });
  }
  validateTrigger(spec.trigger);
  validateExpressions(spec.expressions, "spec.expressions");
  if (!["NoData", "Ok", "Alerting", "KeepLast"].includes(String(spec.noDataState))) {
    invalid("spec.noDataState");
  }
  if (!["Error", "Ok", "Alerting", "KeepLast"].includes(String(spec.execErrState))) {
    invalid("spec.execErrState");
  }
  for (const field of ["for", "keepFiringFor"]) {
    if (spec[field] !== undefined && (typeof spec[field] !== "string" || !matchesDuration(spec[field]))) {
      invalid(`spec.${field}`);
    }
  }
  if (spec.missingSeriesEvalsToResolve !== undefined &&
      (!Number.isSafeInteger(spec.missingSeriesEvalsToResolve) || (spec.missingSeriesEvalsToResolve as number) < 0)) {
    invalid("spec.missingSeriesEvalsToResolve");
  }
  if (spec.paused !== undefined && typeof spec.paused !== "boolean") {
    invalid("spec.paused");
  }
  if (spec.labels !== undefined) {
    const labels = objectField(spec.labels, "spec.labels");
    stringMap(labels, "spec.labels");
    for (const key of Object.keys(labels)) {
      if (["__grafana_autogenerated__", "__grafana_receiver__", "__grafana_route_settings_hash__"].includes(key)) {
        rejected(`label key ${key} is reserved and cannot be specified`, { field: `spec.labels.${key}` });
      }
    }
  }
  if (spec.annotations !== undefined) {
    stringMap(spec.annotations, "spec.annotations");
  }
  if (spec.panelRef !== undefined) {
    const panel = objectField(spec.panelRef, "spec.panelRef");
    rejectUnknownFields(panel, ["dashboardUID", "panelID"], "spec.panelRef");
    if (typeof panel.dashboardUID !== "string" || !/^[a-zA-Z0-9_-]+$/.test(panel.dashboardUID) ||
        !Number.isSafeInteger(panel.panelID) || (panel.panelID as number) <= 0) {
      invalid("spec.panelRef");
    }
  }
  if (spec.notificationSettings !== undefined) {
    validateNotificationSettings(spec.notificationSettings);
  }
}

function validateRecordingRule(body: Record<string, unknown>): void {
  const spec = objectField(body.spec, "spec");
  rejectUnknownFields(spec, ["title", "metric", "targetDatasourceUID", "trigger", "expressions", "paused", "labels"], "spec");
  if (typeof spec.title !== "string" || spec.title.length === 0 || spec.title.length > 190) {
    rejected("recording rule title must contain 1 to 190 characters", { field: "spec.title" });
  }
  if (typeof spec.metric !== "string" || !/^[a-zA-Z_:][a-zA-Z0-9_:]*$/.test(spec.metric)) {
    invalid("spec.metric", "spec.metric must be a valid Prometheus metric name");
  }
  if (typeof spec.targetDatasourceUID !== "string" || !/^[a-zA-Z0-9_-]+$/.test(spec.targetDatasourceUID)) {
    invalid("spec.targetDatasourceUID");
  }
  validateTrigger(spec.trigger);
  validateExpressions(spec.expressions, "spec.expressions");
  if (spec.paused !== undefined && typeof spec.paused !== "boolean") {
    invalid("spec.paused");
  }
  if (spec.labels !== undefined) {
    const labels = objectField(spec.labels, "spec.labels");
    stringMap(labels, "spec.labels");
    for (const key of Object.keys(labels)) {
      if (["__grafana_autogenerated__", "__grafana_receiver__", "__grafana_route_settings_hash__"].includes(key)) {
        rejected(`label key ${key} is reserved and cannot be specified`, { field: `spec.labels.${key}` });
      }
    }
  }
}

function validateRuleMetadata(
  store: ResourceStore,
  namespace: string,
  body: Record<string, unknown>,
  definition: ResourceDefinition,
  currentName?: string,
): void {
  const metadata = objectField(body.metadata, "metadata");
  const labels = metadata.labels === undefined ? {} : objectField(metadata.labels, "metadata.labels");
  const annotations = metadata.annotations === undefined ? {} : objectField(metadata.annotations, "metadata.annotations");
  const groupLabel = "grafana.com/group";
  const groupIndexLabel = "grafana.com/group-index";
  const group = labels[groupLabel];
  const groupIndex = labels[groupIndexLabel];
  const groupIsPresent = group !== undefined;
  const groupIndexIsPresent = groupIndex !== undefined;
  const groupWritesAllowed = annotations["alerting.grafana.app/allow-group-writes"] === "true";
  if (groupIsPresent || groupIndexIsPresent) {
    if (!currentName && !groupWritesAllowed) {
      rejected("cannot set group when creating a new rule");
    }
    if (groupIsPresent !== groupIndexIsPresent) {
      rejected(`${groupLabel} and ${groupIndexLabel} must be set together`);
    }
    if (typeof group !== "string" || group.length === 0 || group.length > 190) {
      rejected(`${groupLabel} must contain 1 to 190 characters`);
    }
    if (typeof groupIndex !== "string" || groupIndex.length === 0 || !/^[+-]?\d+$/.test(groupIndex) || !Number.isSafeInteger(Number(groupIndex))) {
      rejected(`${groupIndexLabel} must be an integer`);
    }
    if (currentName && !groupWritesAllowed) {
      const oldLabels = store.get(definition, namespace, currentName)?.metadata.labels ?? {};
      if (groupIsPresent && !Object.hasOwn(oldLabels, groupLabel)) {
        rejected("cannot set group when updating an ungrouped rule");
      }
      if (groupIndexIsPresent && !Object.hasOwn(oldLabels, groupIndexLabel)) {
        rejected("cannot set group-index when updating an ungrouped rule");
      }
    }
  }
  const provenance = annotations["grafana.com/provenance"];
  if (provenance !== undefined && !["", "api", "file", "converted_prometheus"].includes(String(provenance))) {
    rejected(`invalid provenance status: ${String(provenance)}`, { field: "metadata.annotations.grafana.com/provenance" });
  }
}

function resourceFolder(resource: ApiResource): string | undefined {
  return resource.metadata.annotations[folderLabel];
}

function validateSequenceReferences(
  store: ResourceStore,
  namespace: string,
  body: Record<string, unknown>,
  currentName?: string,
): void {
  const metadata = objectField(body.metadata, "metadata");
  const annotations = objectField(metadata.annotations, "metadata.annotations");
  const folder = annotations[folderLabel];
  const spec = objectField(body.spec, "spec");
  rejectUnknownFields(spec, ["trigger", "recordingRules", "alertRules"], "spec");
  validateTrigger(spec.trigger);
  if (!Array.isArray(spec.recordingRules) || spec.recordingRules.length === 0) {
    invalid("spec.recordingRules", "spec.recordingRules must contain at least one recording rule");
  }
  const alertRules = spec.alertRules === undefined ? [] : spec.alertRules;
  if (!Array.isArray(alertRules)) {
    invalid("spec.alertRules");
  }

  const references = [
    ...spec.recordingRules.map((entry) => ({ entry, definition: recordingRuleDefinition, field: "spec.recordingRules" })),
    ...alertRules.map((entry) => ({ entry, definition: alertRuleDefinition, field: "spec.alertRules" })),
  ];
  const seen = new Set<string>();
  for (const { entry, definition, field } of references) {
    const reference = objectField(entry, field);
    rejectUnknownFields(reference, ["name"], field);
    if (typeof reference.name !== "string" || !/^[a-zA-Z0-9_-]+$/.test(reference.name)) {
      invalid(`${field}.name`);
    }
    const key = `${definition.resource}/${reference.name}`;
    if (seen.has(key)) {
      invalid(field, `Rule sequence contains duplicate reference ${reference.name}`);
    }
    seen.add(key);
    const rule = store.get(definition, namespace, reference.name);
    if (!rule || resourceFolder(rule) !== folder) {
      throw new ResourceStoreError(403, "Forbidden", `Rule ${reference.name} must exist in the same folder as the sequence`, {
        name: reference.name,
      });
    }
  }

  const otherSequences = store.list(ruleSequenceDefinition, namespace).items;
  for (const sequence of otherSequences) {
    if (sequence.metadata.name === currentName) {
      continue;
    }
    const sequenceSpec = sequence.spec;
  for (const { entry, definition } of references) {
      const name = asRecord(entry)?.name;
      const field = definition === alertRuleDefinition ? "alertRules" : "recordingRules";
      const members = sequenceSpec[field];
      const alreadyMember = Array.isArray(members) && members.some((member) => asRecord(member)?.name === name);
      if (typeof name === "string" && alreadyMember) {
        throw new ResourceStoreError(403, "Forbidden", `Rule ${name} already belongs to a rule sequence`, { name });
      }
    }
  }
}

export function validateAlertingStatus(definition: ResourceDefinition, status: Record<string, unknown>): void {
  const commonFields = ["additionalFields", "operatorStates"];
  const evaluationFields = ["evaluationDuration", "health", "lastError", "lastEvaluationTime"];
  const allowedFields = definition === ruleSequenceDefinition
    ? commonFields
    : [...commonFields, ...evaluationFields, ...(definition === alertRuleDefinition ? ["state", "stateReason", "totals"] : [])];
  rejectUnknownFields(status, allowedFields, "status");
  if (status.additionalFields !== undefined && !asRecord(status.additionalFields)) {
    invalid("status.additionalFields");
  }
  if (status.operatorStates !== undefined && !asRecord(status.operatorStates)) {
    invalid("status.operatorStates");
  }
  if (status.evaluationDuration !== undefined &&
      (typeof status.evaluationDuration !== "number" || !Number.isFinite(status.evaluationDuration) || status.evaluationDuration < 0)) {
    invalid("status.evaluationDuration");
  }
  if (status.lastError !== undefined && typeof status.lastError !== "string") {
    invalid("status.lastError");
  }
  if (status.lastEvaluationTime !== undefined &&
      (typeof status.lastEvaluationTime !== "string" ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(status.lastEvaluationTime) ||
        !Number.isFinite(Date.parse(status.lastEvaluationTime)))) {
    invalid("status.lastEvaluationTime");
  }
  if (status.health !== undefined) {
    const health = definition === recordingRuleDefinition
      ? ["Unknown", "Recording", "Paused", "Error", "NoData"]
      : ["Unknown", "OK", "Paused", "Error", "NoData"];
    if (!health.includes(String(status.health))) {
      invalid("status.health");
    }
  }
  if (status.state !== undefined && !["Inactive", "Healthy", "Firing", "Pending", "Recovering"].includes(String(status.state))) {
    invalid("status.state");
  }
  if (status.stateReason !== undefined && !["Evaluated", "KeepLast"].includes(String(status.stateReason))) {
    invalid("status.stateReason");
  }
  if (status.totals !== undefined) {
    const totals = objectField(status.totals, "status.totals");
    rejectUnknownFields(totals, ["error", "firing", "healthy", "nodata", "pending", "recovering"], "status.totals");
    for (const [field, value] of Object.entries(totals)) {
      if (!Number.isSafeInteger(value) || (value as number) < 0) {
        invalid(`status.totals.${field}`);
      }
    }
  }
  if (status.operatorStates) {
    for (const [operatorId, value] of Object.entries(status.operatorStates)) {
      const operatorState = objectField(value, `status.operatorStates.${operatorId}`);
      rejectUnknownFields(operatorState, ["lastEvaluation", "state", "descriptiveState", "details"], `status.operatorStates.${operatorId}`);
      if (typeof operatorState.lastEvaluation !== "string" ||
          !["success", "in_progress", "failed"].includes(String(operatorState.state)) ||
          (operatorState.descriptiveState !== undefined && typeof operatorState.descriptiveState !== "string") ||
          (operatorState.details !== undefined && !asRecord(operatorState.details))) {
        invalid(`status.operatorStates.${operatorId}`);
      }
    }
  }
}

function validateRuleSequence(body: Record<string, unknown>, store: ResourceStore, namespace: string, currentName?: string): void {
  validateSequenceReferences(store, namespace, body, currentName);
}

export function validateAlertingResourceBody(
  store: ResourceStore,
  namespace: string,
  body: Record<string, unknown>,
  definition: ResourceDefinition,
  currentName?: string,
): void {
  if (body.apiVersion !== `${definition.group}/${definition.version}` || body.kind !== definition.kind) {
    throw new ResourceStoreError(400, "Invalid", `apiVersion and kind must identify ${definition.kind}`, {
      apiVersion: definition.group + "/" + definition.version,
      kind: definition.kind,
    });
  }
  const metadata = objectField(body.metadata, "metadata");
  const annotations = objectField(metadata.annotations, "metadata.annotations");
  const folder = annotations[folderLabel];
  if (typeof folder !== "string" || !folder) {
    invalid(`metadata.annotations.${folderLabel}`, `metadata.annotations.${folderLabel} is required`);
  }
  if (!store.get(folderDefinition, namespace, folder)) {
    throw new ResourceStoreError(404, "NotFound", `Folder ${folder} was not found`, { name: folder });
  }
  if (definition === alertRuleDefinition || definition === recordingRuleDefinition) {
    validateRuleMetadata(store, namespace, body, definition, currentName);
  }
  if (definition === alertRuleDefinition) {
    validateAlertRule(body);
  } else if (definition === recordingRuleDefinition) {
    validateRecordingRule(body);
  } else if (definition === ruleSequenceDefinition) {
    validateRuleSequence(body, store, namespace, currentName);
  }

  if (currentName && definition !== ruleSequenceDefinition) {
    const existing = store.get(definition, namespace, currentName);
    if (existing && resourceFolder(existing) !== folder && sequenceMembership(store, namespace, definition, currentName)) {
      throw new ResourceStoreError(403, "Forbidden", `Rule ${currentName} must be removed from its sequence before moving folders`, {
        name: currentName,
      });
    }
  }
}

function prometheusDurationMilliseconds(value: string): number {
  const units: Record<string, number> = {
    ms: 1,
    y: 365 * 24 * 60 * 60 * 1_000,
    w: 7 * 24 * 60 * 60 * 1_000,
    d: 24 * 60 * 60 * 1_000,
    h: 60 * 60 * 1_000,
    m: 60 * 1_000,
    s: 1_000,
  };
  let total = 0;
  for (const match of value.matchAll(/(\d+)(ms|y|w|d|h|m|s)/g)) {
    total += Number(match[1]) * (units[match[2]!] ?? 0);
  }
  return total;
}

export function validateAlertingConfigResourceBody(body: Record<string, unknown>): void {
  if (body.apiVersion !== `${configDefinition.group}/${configDefinition.version}` || body.kind !== configDefinition.kind) {
    throw new ResourceStoreError(400, "Invalid", "apiVersion and kind must identify Config", {
      apiVersion: `${configDefinition.group}/${configDefinition.version}`,
      kind: configDefinition.kind,
    });
  }
  const metadata = objectField(body.metadata, "metadata");
  if (metadata.name !== "default") {
    invalid("metadata.name", 'Config is a singleton and metadata.name must be "default"');
  }
  const spec = objectField(body.spec, "spec");
  rejectUnknownFields(spec, ["externalRulerSync"], "spec");
  if (spec.externalRulerSync === undefined) {
    return;
  }
  const externalRulerSync = objectField(spec.externalRulerSync, "spec.externalRulerSync");
  rejectUnknownFields(externalRulerSync, ["datasourceUid", "pollInterval"], "spec.externalRulerSync");
  if (externalRulerSync.datasourceUid !== undefined &&
      (typeof externalRulerSync.datasourceUid !== "string" ||
        (externalRulerSync.datasourceUid !== "" && !/^[a-zA-Z0-9_-]+$/.test(externalRulerSync.datasourceUid)))) {
    invalid("spec.externalRulerSync.datasourceUid");
  }
  if (externalRulerSync.pollInterval !== undefined) {
    if (typeof externalRulerSync.pollInterval !== "string" ||
        (externalRulerSync.pollInterval !== "" && !matchesDuration(externalRulerSync.pollInterval))) {
      invalid("spec.externalRulerSync.pollInterval", "spec.externalRulerSync.pollInterval must be a Prometheus duration");
    }
    if (externalRulerSync.pollInterval !== "") {
      const interval = prometheusDurationMilliseconds(externalRulerSync.pollInterval);
      if (interval < 60_000 || interval > 24 * 60 * 60 * 1_000) {
        invalid("spec.externalRulerSync.pollInterval", "spec.externalRulerSync.pollInterval must be between 1m and 24h");
      }
    }
  }
}

export function validateAlertingConfigStatus(status: Record<string, unknown>): void {
  rejectUnknownFields(status, ["additionalFields", "conditions", "externalRulerSync", "observedGeneration", "operatorStates"], "status");
  if (status.additionalFields !== undefined && !asRecord(status.additionalFields)) {
    invalid("status.additionalFields");
  }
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
      rejectUnknownFields(condition, ["type", "status", "lastTransitionTime", "reason", "message", "observedGeneration"], field);
      if (typeof condition.type !== "string" || !condition.type ||
          !["True", "False", "Unknown"].includes(String(condition.status)) ||
          typeof condition.reason !== "string" || !condition.reason ||
          typeof condition.lastTransitionTime !== "string" ||
          !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(condition.lastTransitionTime) ||
          !Number.isFinite(Date.parse(condition.lastTransitionTime)) ||
          (condition.message !== undefined && typeof condition.message !== "string") ||
          (condition.observedGeneration !== undefined &&
            (!Number.isSafeInteger(condition.observedGeneration) || (condition.observedGeneration as number) < 0))) {
        invalid(field);
      }
    }
  }
  if (status.externalRulerSync !== undefined) {
    const externalRulerSync = objectField(status.externalRulerSync, "status.externalRulerSync");
    rejectUnknownFields(externalRulerSync, ["datasourceUid", "lastAppliedHash", "origin", "rootFolderUid"], "status.externalRulerSync");
    for (const field of ["datasourceUid", "lastAppliedHash", "rootFolderUid"]) {
      if (externalRulerSync[field] !== undefined && typeof externalRulerSync[field] !== "string") {
        invalid(`status.externalRulerSync.${field}`);
      }
    }
    if (externalRulerSync.origin !== undefined && !["api", "ini"].includes(String(externalRulerSync.origin))) {
      invalid("status.externalRulerSync.origin");
    }
  }
  if (status.operatorStates !== undefined) {
    const operatorStates = objectField(status.operatorStates, "status.operatorStates");
    for (const [operatorId, rawOperatorState] of Object.entries(operatorStates)) {
      const field = `status.operatorStates.${operatorId}`;
      const operatorState = objectField(rawOperatorState, field);
      rejectUnknownFields(operatorState, ["lastEvaluation", "state", "descriptiveState", "details"], field);
      if (typeof operatorState.lastEvaluation !== "string" ||
          !["success", "in_progress", "failed"].includes(String(operatorState.state)) ||
          (operatorState.descriptiveState !== undefined && typeof operatorState.descriptiveState !== "string") ||
          (operatorState.details !== undefined && !asRecord(operatorState.details))) {
        invalid(field);
      }
    }
  }
}

function sequenceMembership(
  store: ResourceStore,
  namespace: string,
  definition: ResourceDefinition,
  name: string,
): ApiResource | undefined {
  const memberField = definition === alertRuleDefinition ? "alertRules" : "recordingRules";
  return store.list(ruleSequenceDefinition, namespace).items.find((sequence) => {
    const members = sequence.spec[memberField];
    return Array.isArray(members) && members.some((entry) => asRecord(entry)?.name === name);
  });
}

export function ensureAlertingRuleCanBeDeleted(
  store: ResourceStore,
  namespace: string,
  definition: ResourceDefinition,
  name: string,
): void {
  if (definition === alertRuleDefinition || definition === recordingRuleDefinition) {
    if (sequenceMembership(store, namespace, definition, name)) {
      throw new ResourceStoreError(403, "Forbidden", `Rule ${name} must be removed from its sequence before deletion`, { name });
    }
  }
}
