import type { AuthenticatedIdentity } from "../identity/authentication.js";
import { ResourceStoreError, type ApiResource, type ResourceDefinition, type ResourceStore } from "./resource-store.js";

const group = "advisor.grafana.app";
const version = "v0alpha1";

export const advisorCheckDefinition: ResourceDefinition = {
  group,
  version,
  resource: "checks",
  kind: "Check",
  collectionDelete: true,
  includeStatus: true,
  statusSubresource: true,
};

export const advisorCheckTypeDefinition: ResourceDefinition = {
  group,
  version,
  resource: "checktypes",
  kind: "CheckType",
  collectionDelete: true,
  includeStatus: true,
  statusSubresource: true,
};

export const advisorCheckTypeLabel = "advisor.grafana.app/type";
export const advisorCheckTypeNameAnnotation = "advisor.grafana.app/checktype-name";
export const advisorCheckStatusAnnotation = "advisor.grafana.app/status";
export const advisorCheckRetryAnnotation = "advisor.grafana.app/retry";

export interface AdvisorCheckTypeStep {
  title: string;
  description: string;
  stepID: string;
  resolution: string;
}

export interface AdvisorCheckTypeInput {
  id: string;
  name: string;
  steps: AdvisorCheckTypeStep[];
}

export interface AdvisorCheckErrorLink {
  url: string;
  message: string;
  messageKey?: string;
}

export interface AdvisorCheckFailure {
  severity: "high" | "low";
  stepID: string;
  item: string;
  itemID: string;
  links: AdvisorCheckErrorLink[];
  moreInfo?: string;
}

export interface AdvisorCheckReport {
  count: number;
  failures: AdvisorCheckFailure[];
}

export interface AdvisorCheckProvider {
  getCheckTypes(context: { namespace: string; identity: AuthenticatedIdentity }):
    | readonly AdvisorCheckTypeInput[]
    | Promise<readonly AdvisorCheckTypeInput[]>;
  runCheck(context: {
    namespace: string;
    identity: AuthenticatedIdentity;
    check: ApiResource;
    checkType: ApiResource;
    retryItemID?: string;
  }): AdvisorCheckReport | Promise<AdvisorCheckReport>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function invalid(field: string, message = `${field} does not match the Advisor resource schema`): never {
  throw new ResourceStoreError(422, "Invalid", message, { field });
}

function rejectUnknownFields(value: Record<string, unknown>, allowed: readonly string[], field: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      invalid(`${field}.${key}`, `${field}.${key} is not supported`);
    }
  }
}

function validateCheckTypeSpec(specValue: unknown): void {
  const spec = asRecord(specValue);
  if (!spec) {
    invalid("spec", "spec must be an object");
  }
  rejectUnknownFields(spec, ["name", "steps"], "spec");
  if (typeof spec.name !== "string") {
    invalid("spec.name", "spec.name must be a string");
  }
  if (!Array.isArray(spec.steps)) {
    invalid("spec.steps", "spec.steps must be an array");
  }
  for (const [index, rawStep] of spec.steps.entries()) {
    const field = `spec.steps[${index}]`;
    const step = asRecord(rawStep);
    if (!step) {
      invalid(field, `${field} must be an object`);
    }
    rejectUnknownFields(step, ["title", "description", "stepID", "resolution"], field);
    for (const key of ["title", "description", "stepID", "resolution"] as const) {
      if (typeof step[key] !== "string") {
        invalid(`${field}.${key}`, `${field}.${key} must be a string`);
      }
    }
  }
}

export function validateAdvisorResourceBody(
  store: ResourceStore,
  namespace: string,
  body: Record<string, unknown>,
  definition: ResourceDefinition,
): void {
  if (body.apiVersion !== `${definition.group}/${definition.version}` || body.kind !== definition.kind) {
    throw new ResourceStoreError(400, "Invalid", `apiVersion and kind must identify ${definition.kind}`, {
      apiVersion: `${definition.group}/${definition.version}`,
      kind: definition.kind,
    });
  }

  if (definition === advisorCheckTypeDefinition) {
    validateCheckTypeSpec(body.spec);
    return;
  }

  if (definition !== advisorCheckDefinition) {
    invalid("kind", "unsupported Advisor resource kind");
  }
  const spec = asRecord(body.spec);
  const metadata = asRecord(body.metadata);
  const labels = asRecord(metadata?.labels);
  if (!spec) {
    invalid("spec", "spec must be an object");
  }
  rejectUnknownFields(spec, ["data"], "spec");
  if (spec.data !== undefined) {
    const data = asRecord(spec.data);
    if (!data || Object.values(data).some((value) => typeof value !== "string")) {
      invalid("spec.data", "spec.data must be an object of string values");
    }
  }
  const checkType = labels?.[advisorCheckTypeLabel];
  if (typeof checkType !== "string" || checkType.length === 0) {
    invalid(`metadata.labels.${advisorCheckTypeLabel}`, `metadata.labels.${advisorCheckTypeLabel} is required`);
  }
  if (!store.get(advisorCheckTypeDefinition, namespace, checkType)) {
    throw new ResourceStoreError(422, "Invalid", `check type ${checkType} is not registered`, { checkType });
  }
}

function validateOperatorStates(value: unknown, field: string): void {
  const states = asRecord(value);
  if (!states) {
    invalid(field, `${field} must be an object`);
  }
  for (const [id, rawState] of Object.entries(states)) {
    const itemField = `${field}.${id}`;
    const state = asRecord(rawState);
    if (!state) {
      invalid(itemField, `${itemField} must be an object`);
    }
    rejectUnknownFields(state, ["lastEvaluation", "state", "descriptiveState", "details"], itemField);
    if (typeof state.lastEvaluation !== "string" ||
        !["success", "in_progress", "failed"].includes(String(state.state)) ||
        (state.descriptiveState !== undefined && typeof state.descriptiveState !== "string") ||
        (state.details !== undefined && !asRecord(state.details))) {
      invalid(itemField);
    }
  }
}

function validateReport(value: unknown): void {
  const report = asRecord(value);
  if (!report) {
    invalid("status.report", "status.report must be an object");
  }
  rejectUnknownFields(report, ["count", "failures"], "status.report");
  if (!Number.isSafeInteger(report.count) || !Array.isArray(report.failures)) {
    invalid("status.report", "status.report requires an integer count and a failures array");
  }
  for (const [index, rawFailure] of report.failures.entries()) {
    const field = `status.report.failures[${index}]`;
    const failure = asRecord(rawFailure);
    if (!failure) {
      invalid(field, `${field} must be an object`);
    }
    rejectUnknownFields(failure, ["severity", "stepID", "item", "itemID", "links", "moreInfo"], field);
    if (!["high", "low"].includes(String(failure.severity)) ||
        typeof failure.stepID !== "string" || typeof failure.item !== "string" ||
        typeof failure.itemID !== "string" || !Array.isArray(failure.links) ||
        (failure.moreInfo !== undefined && typeof failure.moreInfo !== "string")) {
      invalid(field);
    }
    for (const [linkIndex, rawLink] of failure.links.entries()) {
      const linkField = `${field}.links[${linkIndex}]`;
      const link = asRecord(rawLink);
      if (!link) {
        invalid(linkField, `${linkField} must be an object`);
      }
      rejectUnknownFields(link, ["url", "message", "messageKey"], linkField);
      if (typeof link.url !== "string" || typeof link.message !== "string" ||
          (link.messageKey !== undefined && typeof link.messageKey !== "string")) {
        invalid(linkField);
      }
    }
  }
}

export function validateAdvisorStatus(definition: ResourceDefinition, status: Record<string, unknown>): void {
  const allowed = definition === advisorCheckDefinition
    ? ["additionalFields", "operatorStates", "report"]
    : ["additionalFields", "operatorStates"];
  rejectUnknownFields(status, allowed, "status");
  if (status.additionalFields !== undefined && !asRecord(status.additionalFields)) {
    invalid("status.additionalFields", "status.additionalFields must be an object");
  }
  if (status.operatorStates !== undefined) {
    validateOperatorStates(status.operatorStates, "status.operatorStates");
  }
  if (definition === advisorCheckDefinition && status.report !== undefined) {
    validateReport(status.report);
  }
}

export function advisorCheckTypeBody(namespace: string, type: AdvisorCheckTypeInput): Record<string, unknown> {
  return {
    apiVersion: `${group}/${version}`,
    kind: advisorCheckTypeDefinition.kind,
    metadata: {
      name: type.id,
      namespace,
      annotations: {
        [advisorCheckTypeNameAnnotation]: type.name,
        "advisor.grafana.app/retry": "1",
        "advisor.grafana.app/ignore-steps": "1",
      },
    },
    spec: { name: type.id, steps: type.steps },
  };
}

export async function processAdvisorCheck(
  store: ResourceStore,
  namespace: string,
  identity: AuthenticatedIdentity,
  check: ApiResource,
  provider: AdvisorCheckProvider,
): Promise<ApiResource> {
  const typeName = check.metadata.labels[advisorCheckTypeLabel];
  const checkType = typeName ? store.get(advisorCheckTypeDefinition, namespace, typeName) : null;
  if (!checkType) {
    return setAdvisorCheckStatusAnnotation(store, namespace, check, "error");
  }
  try {
    const retryItemID = check.metadata.annotations[advisorCheckRetryAnnotation];
    const report = await provider.runCheck({
      namespace,
      identity,
      check,
      checkType,
      ...(retryItemID ? { retryItemID } : {}),
    });
    validateAdvisorStatus(advisorCheckDefinition, { report });
    const latest = store.get(advisorCheckDefinition, namespace, check.metadata.name);
    if (!latest) {
      return check;
    }
    const updated = store.updateStatus(
      advisorCheckDefinition,
      namespace,
      check.metadata.name,
      { report },
      latest.metadata.resourceVersion,
    );
    return setAdvisorCheckStatusAnnotation(store, namespace, updated, "processed");
  } catch {
    const latest = store.get(advisorCheckDefinition, namespace, check.metadata.name);
    return latest ? setAdvisorCheckStatusAnnotation(store, namespace, latest, "error") : check;
  }
}

function setAdvisorCheckStatusAnnotation(
  store: ResourceStore,
  namespace: string,
  check: ApiResource,
  value: "error" | "processed",
): ApiResource {
  const latest = store.get(advisorCheckDefinition, namespace, check.metadata.name);
  if (!latest) {
    return check;
  }
  const metadata = {
    name: latest.metadata.name,
    namespace,
    resourceVersion: latest.metadata.resourceVersion,
    labels: latest.metadata.labels,
    annotations: { ...latest.metadata.annotations, [advisorCheckStatusAnnotation]: value },
  };
  return store.replace(advisorCheckDefinition, namespace, latest.metadata.name, {
    apiVersion: latest.apiVersion,
    kind: latest.kind,
    metadata,
    spec: latest.spec,
    status: latest.status,
  }).resource;
}
