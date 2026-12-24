import { createHash } from "node:crypto";

import type { AuthenticatedIdentity } from "../identity/authentication.js";
import { ResourceStoreError, type ApiResource, type ResourceDefinition, type ResourceStore } from "./resource-store.js";

interface SearchPredicate {
  matches(resource: ApiResource): boolean;
  text: boolean;
}

interface SearchSort {
  field: string;
  direction: 1 | -1;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function invalidQuery(message: string, field?: string): never {
  throw new ResourceStoreError(422, "Invalid", message, field ? { field } : undefined);
}

function badRequest(message: string, field?: string): never {
  throw new ResourceStoreError(400, "BadRequest", message, field ? { field } : undefined);
}

function nested(value: unknown, path: string): unknown {
  let current = value;
  for (const segment of path.split(".")) {
    const object = asRecord(current);
    if (!object || !Object.hasOwn(object, segment)) {
      return undefined;
    }
    current = object[segment];
  }
  return current;
}

function searchValue(definition: ResourceDefinition, resource: ApiResource, field: string): unknown {
  const mappedPath = definition.searchableFields?.[field];
  if (mappedPath) {
    return nested(resource, mappedPath);
  }
  const canonical = field.startsWith("spec.") ? field.slice("spec.".length) : field;
  if (canonical === "name" || canonical === "metadata.name") {
    return resource.metadata.name;
  }
  if (canonical === "folderUID" || canonical === "grafana.app/folder") {
    return resource.metadata.labels["grafana.app/folder"];
  }
  if (canonical === "title") {
    return nested(resource.spec, "title");
  }
  if (canonical === "paused") {
    return nested(resource.spec, "paused");
  }
  if (definition.resource === "alertrules") {
    const supported: Record<string, string> = {
      "panelRef.dashboardUID": "panelRef.dashboardUID",
      "panelRef.panelID": "panelRef.panelID",
      "notificationSettings.type": "notificationSettings.type",
      "notificationSettings.receiver": "notificationSettings.receiver",
      "notificationSettings.routingTree": "notificationSettings.routingTree",
      labels: "labels",
    };
    if (canonical === "state" || canonical === "health") {
      return nested(resource, `status.${canonical}`);
    }
    return supported[canonical] ? nested(resource.spec, supported[canonical]) : undefined;
  }
  if (definition.resource === "recordingrules") {
    if (canonical === "metric" || canonical === "targetDatasourceUID" || canonical === "labels") {
      return nested(resource.spec, canonical);
    }
    if (canonical === "health") {
      return nested(resource, "status.health");
    }
    return undefined;
  }
  if (definition.resource === "rulesequences") {
    if (canonical === "trigger.interval") {
      return nested(resource.spec, canonical);
    }
    if (canonical === "recordingRules" || canonical === "alertRules") {
      const references = resource.spec[canonical];
      return Array.isArray(references)
        ? references.map((reference) => asRecord(reference)?.name).filter((name): name is string => typeof name === "string")
        : undefined;
    }
  }
  if (definition.resource === "configs") {
    if (canonical === "externalRulerSync.datasourceUid" || canonical === "externalRulerSync.pollInterval") {
      return nested(resource.spec, canonical);
    }
  }
  return undefined;
}

function labelSearchValues(resource: ApiResource): string[] {
  const labels = asRecord(resource.spec.labels);
  if (!labels) {
    return [];
  }
  return Object.entries(labels)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string")
    .map(([key, value]) => `${key}=${value}`);
}

function supportedFields(definition: ResourceDefinition): string[] {
  if (definition.searchableFields) {
    return ["name", "folderUID", ...Object.keys(definition.searchableFields)];
  }
  if (definition.resource === "alertrules") {
    return ["name", "title", "paused", "panelRef.dashboardUID", "panelRef.panelID", "notificationSettings.type", "notificationSettings.receiver", "notificationSettings.routingTree", "labels", "state", "health", "folderUID"];
  }
  if (definition.resource === "recordingrules") {
    return ["name", "title", "paused", "metric", "targetDatasourceUID", "labels", "health", "folderUID"];
  }
  if (definition.resource === "configs") {
    return ["name", "externalRulerSync.datasourceUid", "externalRulerSync.pollInterval"];
  }
  return ["name", "trigger.interval", "recordingRules", "alertRules", "folderUID"];
}

interface RegexAlternativeCost {
  unbounded: number;
  choices: number;
}

const maximumRegexUnboundedQuantifiers = 4;
const maximumRegexChoices = 256;
const maximumRegexStepsPerValue = 200_000_000;
const maximumRegexMilliseconds = 1_000;

/** Returns null for a repeated group that can match the same text in several ways. */
function regexAlternativeCosts(pattern: string): RegexAlternativeCost[] | null {
  const groups: Array<{ start: number; alternatives: number }> = [];
  let current: RegexAlternativeCost = { unbounded: 0, choices: 1 };
  const costs = [current];
  let characterClass = false;
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index]!;
    if (character === "\\") {
      index += 1;
    } else if (character === "[" || character === "]") {
      characterClass = character === "[";
    } else if (characterClass) {
      continue;
    } else if (character === "(") {
      groups.push({ start: index, alternatives: 1 });
      if (pattern[index + 1] === "?") {
        index += 1;
      }
    } else if (character === "|") {
      const group = groups.at(-1);
      if (group) {
        group.alternatives += 1;
      } else {
        current = { unbounded: 0, choices: 1 };
        costs.push(current);
      }
    } else if (character === ")") {
      const group = groups.pop();
      if (!group) {
        continue;
      }
      current.choices *= group.alternatives;
      const contents = pattern.slice(group.start + 1, index).replace(/^\?:/, "");
      if (/^[*+{]/.test(pattern.slice(index + 1)) && /[|+*{?]/.test(contents)) {
        return null;
      }
    } else if (character === "*" || character === "+") {
      current.unbounded += 1;
      if (pattern[index + 1] === "?") {
        index += 1;
      }
    } else if (character === "?") {
      current.choices *= 2;
    } else if (character === "{") {
      const range = /^\{(\d+)(,?)(\d*)\}\??/.exec(pattern.slice(index));
      if (range) {
        if (range[2] && !range[3]) {
          current.unbounded += 1;
        } else if (range[2]) {
          current.choices *= Math.max(1, Number(range[3]) - Number(range[1]) + 1);
        }
        index += range[0].length - 1;
      }
    }
  }
  return costs;
}

/**
 * Compiles a pattern that must match the whole value. RegExp backtracks, so a pattern that could
 * take polynomial or exponential time on a stored value is refused instead of blocking the server.
 */
function searchRegexMatcher(pattern: string, flags = ""): (value: string) => boolean {
  const field = "where.regex.pattern";
  const costs = regexAlternativeCosts(pattern);
  if (!costs || /(?:\(\?[=!<]|\\[1-9]|\\k<)/.test(pattern)) {
    invalidQuery("where.regex.pattern uses unsupported regular-expression syntax", field);
  }
  if (costs.some(({ unbounded, choices }) => unbounded > maximumRegexUnboundedQuantifiers || choices > maximumRegexChoices)) {
    invalidQuery("where.regex.pattern has too many quantifiers or alternatives", field);
  }
  let expression: RegExp;
  try {
    expression = new RegExp(`^(?:${pattern})$`, flags);
  } catch {
    invalidQuery("where.regex.pattern is invalid", field);
  }
  let elapsed = 0;
  return (value) => {
    const steps = costs.reduce((total, { unbounded, choices }) => {
      let ways = choices;
      for (let quantifier = 1; quantifier <= unbounded; quantifier += 1) {
        ways *= (value.length + 1) / quantifier;
      }
      return total + ways;
    }, 0);
    if (steps > maximumRegexStepsPerValue || elapsed > maximumRegexMilliseconds) {
      invalidQuery("where.regex.pattern is too expensive for the stored values", field);
    }
    const started = performance.now();
    const matched = expression.test(value);
    elapsed += performance.now() - started;
    return matched;
  };
}

function scalarString(value: unknown): string | undefined {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return undefined;
}

function predicate(value: unknown, definition: ResourceDefinition, depth = 0): SearchPredicate {
  const node = asRecord(value);
  if (!node || depth > 1) {
    invalidQuery("where must be a leaf predicate or one and of leaf predicates", "where");
  }
  const keys = Object.keys(node).filter((key) => node[key] !== undefined);
  if (keys.length !== 1) {
    invalidQuery("where must specify exactly one predicate", "where");
  }
  const kind = keys[0]!;
  const leaf = asRecord(node[kind]);
  if (kind === "and") {
    if (!Array.isArray(node.and) || node.and.length === 0 || depth !== 0) {
      invalidQuery("where.and must contain one or more leaf predicates", "where.and");
    }
    const children = node.and.map((child) => predicate(child, definition, 1));
    return { matches: (resource) => children.every((child) => child.matches(resource)), text: children.some((child) => child.text) };
  }
  if (!leaf) {
    invalidQuery(`where.${kind} must be an object`, `where.${kind}`);
  }
  if (kind === "text") {
    if (typeof leaf.value !== "string") {
      invalidQuery("where.text.value must be a string", "where.text.value");
    }
    const defaultField = definition.defaultSearchField ??
      (definition.resource === "rulesequences" || definition.resource === "configs" ? "name" : "title");
    const fields = leaf.fields === undefined ? [defaultField] : leaf.fields;
    if (!Array.isArray(fields) || fields.some((field) => typeof field !== "string")) {
      invalidQuery("where.text.fields must be an array of strings", "where.text.fields");
    }
    if (leaf.boost !== undefined) {
      invalidQuery("where.text.boost is not supported", "where.text.boost");
    }
    const normalized = leaf.value.toLocaleLowerCase();
    const textFields = fields as string[];
    for (const field of textFields) {
      if (!supportedFields(definition).includes(field)) {
        invalidQuery(`Text search field ${field} is not supported`, "where.text.fields");
      }
    }
    return {
      text: true,
      matches: (resource) => textFields.some((field) => {
        const value = searchValue(definition, resource, field);
        if (field === "labels" && (definition.resource === "alertrules" || definition.resource === "recordingrules")) {
          return labelSearchValues(resource).some((entry) => entry.toLocaleLowerCase().includes(normalized));
        }
        return typeof value === "string" && value.toLocaleLowerCase().includes(normalized);
      }),
    };
  }
  if (kind === "filter") {
    if (typeof leaf.field !== "string" || !supportedFields(definition).includes(leaf.field) ||
        !Array.isArray(leaf.values) || leaf.values.some((item) => typeof item !== "string") ||
        !["In", "NotIn", "All"].includes(String(leaf.operator))) {
      invalidQuery("where.filter must use a supported field, string values, and In, NotIn, or All", "where.filter");
    }
    const values = leaf.values as string[];
    const operator = leaf.operator;
    if (operator === "All" && values.length === 0) {
      invalidQuery("where.filter with All requires values", "where.filter.values");
    }
    return {
      text: false,
      matches: (resource) => {
        const value = searchValue(definition, resource, leaf.field as string);
        const valuesToMatch = leaf.field === "labels" &&
            (definition.resource === "alertrules" || definition.resource === "recordingrules")
          ? labelSearchValues(resource)
          : value;
        if (Array.isArray(valuesToMatch)) {
          return operator === "All"
            ? values.every((item) => valuesToMatch.some((entry) => scalarString(entry) === item))
            : operator === "In"
              ? valuesToMatch.some((entry) => values.includes(scalarString(entry) ?? ""))
              : !valuesToMatch.some((entry) => values.includes(scalarString(entry) ?? ""));
        }
        const scalar = scalarString(value);
        return operator === "All" ? false : operator === "In" ? scalar !== undefined && values.includes(scalar) : scalar === undefined || !values.includes(scalar);
      },
    };
  }
  if (kind === "range") {
    const field = leaf.field;
    if (typeof field !== "string" || !supportedFields(definition).includes(field) ||
        (leaf.gt !== undefined && typeof leaf.gt !== "number") ||
        (leaf.gte !== undefined && typeof leaf.gte !== "number") ||
        (leaf.lt !== undefined && typeof leaf.lt !== "number") ||
        (leaf.lte !== undefined && typeof leaf.lte !== "number") ||
        (leaf.gt !== undefined && leaf.gte !== undefined) ||
        (leaf.lt !== undefined && leaf.lte !== undefined) ||
        (leaf.gt === undefined && leaf.gte === undefined && leaf.lt === undefined && leaf.lte === undefined)) {
      invalidQuery("where.range requires a supported numeric field and valid bounds", "where.range");
    }
    if (field !== "panelRef.panelID") {
      invalidQuery(`Range search field ${field} is not numeric`, "where.range.field");
    }
    const gt = typeof leaf.gt === "number" ? leaf.gt : undefined;
    const gte = typeof leaf.gte === "number" ? leaf.gte : undefined;
    const lt = typeof leaf.lt === "number" ? leaf.lt : undefined;
    const lte = typeof leaf.lte === "number" ? leaf.lte : undefined;
    return {
      text: false,
      matches: (resource) => {
        const value = searchValue(definition, resource, field);
        return typeof value === "number" &&
          (gt === undefined || value > gt) &&
          (gte === undefined || value >= gte) &&
          (lt === undefined || value < lt) &&
          (lte === undefined || value <= lte);
      },
    };
  }
  if (kind === "regex") {
    if (typeof leaf.field !== "string" || !supportedFields(definition).includes(leaf.field) || typeof leaf.pattern !== "string" ||
        leaf.pattern.length > 256 || (leaf.negate !== undefined && typeof leaf.negate !== "boolean")) {
      invalidQuery("where.regex requires a supported field and pattern", "where.regex");
    }
    let labelName: string | undefined;
    let labelPattern = leaf.pattern;
    const isAlertingRule = definition.resource === "alertrules" || definition.resource === "recordingrules";
    if (isAlertingRule && leaf.field === "labels") {
      const separator = leaf.pattern.indexOf("=");
      if (separator < 1) {
        invalidQuery("where.regex.pattern for labels must use key=value syntax", "where.regex.pattern");
      }
      labelName = leaf.pattern.slice(0, separator);
      labelPattern = leaf.pattern.slice(separator + 1);
      if (labelPattern.startsWith("(?i)")) {
        labelPattern = labelPattern.slice(4);
      }
    }
    const matchesPattern = searchRegexMatcher(
      labelPattern,
      isAlertingRule && leaf.field === "labels" && leaf.pattern.startsWith("(?i)") ? "i" : "",
    );
    return {
      text: false,
      matches: (resource) => {
        if (labelName !== undefined) {
          const labels = asRecord(searchValue(definition, resource, "labels"));
          const value = typeof labels?.[labelName] === "string" ? labels[labelName] as string : "";
          const matched = matchesPattern(value);
          return leaf.negate === true ? !matched : matched;
        }
        const value = searchValue(definition, resource, leaf.field as string);
        const matched = typeof value === "string" && matchesPattern(value);
        return leaf.negate === true ? !matched : matched;
      },
    };
  }
  invalidQuery(`where.${kind} is not supported`, "where");
}

function labelMatches(resource: ApiResource, selector: unknown): boolean {
  if (selector === undefined) {
    return true;
  }
  const selected = asRecord(selector);
  if (!selected) {
    if (selector === null) {
      return false;
    }
    invalidQuery("labelSelector must be an object", "labelSelector");
  }
  const matchLabels = selected.matchLabels === undefined ? {} : asRecord(selected.matchLabels);
  if (!matchLabels || Object.values(matchLabels).some((value) => typeof value !== "string")) {
    invalidQuery("labelSelector.matchLabels must contain string values", "labelSelector.matchLabels");
  }
  for (const [key, value] of Object.entries(matchLabels)) {
    if (resource.metadata.labels[key] !== value) {
      return false;
    }
  }
  const expressions = selected.matchExpressions;
  if (expressions !== undefined && !Array.isArray(expressions)) {
    invalidQuery("labelSelector.matchExpressions must be an array", "labelSelector.matchExpressions");
  }
  for (const item of (expressions ?? []) as unknown[]) {
    const requirement = asRecord(item);
    if (!requirement || typeof requirement.key !== "string" || typeof requirement.operator !== "string") {
      invalidQuery("label selector requirements need a key and operator", "labelSelector.matchExpressions");
    }
    const values = requirement.values === undefined ? [] : requirement.values;
    if (!Array.isArray(values) || values.some((value) => typeof value !== "string")) {
      invalidQuery("label selector requirement values must be strings", "labelSelector.matchExpressions");
    }
    const present = Object.hasOwn(resource.metadata.labels, requirement.key);
    const value = resource.metadata.labels[requirement.key];
    if (requirement.operator === "In" && values.length > 0) {
      if (!present || !values.includes(value)) {
        return false;
      }
    } else if (requirement.operator === "NotIn" && values.length > 0) {
      if (present && values.includes(value)) {
        return false;
      }
    } else if (requirement.operator === "Exists" && values.length === 0) {
      if (!present) {
        return false;
      }
    } else if (requirement.operator === "DoesNotExist" && values.length === 0) {
      if (present) {
        return false;
      }
    } else {
      invalidQuery("label selector operator or values are invalid", "labelSelector.matchExpressions");
    }
  }
  return true;
}

function parseSort(value: unknown, definition: ResourceDefinition): SearchSort[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    badRequest("sort must be an array", "sort");
  }
  return value.map((item) => {
    const sort = asRecord(item);
    if (!sort || typeof sort.field !== "string" || !supportedFields(definition).includes(sort.field) ||
        (sort.direction !== undefined && sort.direction !== "asc" && sort.direction !== "desc")) {
      badRequest("sort contains an unsupported field or direction", "sort");
    }
    return { field: sort.field, direction: sort.direction === "desc" ? -1 : 1 };
  });
}

function selectedFields(value: unknown, definition: ResourceDefinition): string[] {
  const defaults = [definition.defaultSearchField ??
    (definition.resource === "rulesequences" || definition.resource === "configs" ? "name" : "title")];
  if (value === undefined) {
    return defaults;
  }
  if (!Array.isArray(value) || value.some((field) => typeof field !== "string")) {
    badRequest("fields must be an array of strings", "fields");
  }
  const fields = value as string[];
  for (const field of fields) {
    if (!supportedFields(definition).includes(field)) {
      badRequest(`Search field ${field} is not supported`, "fields");
    }
  }
  return fields;
}

function fingerprint(query: Record<string, unknown>): string {
  const source = { ...query };
  delete source.continue;
  return createHash("sha256").update(JSON.stringify(source)).digest("hex");
}

function decodeContinue(value: unknown, expectedFingerprint: string, version: string): number {
  if (typeof value !== "string") {
    badRequest("continue must be a string", "continue");
  }
  try {
    const token = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Record<string, unknown>;
    if (token.fingerprint !== expectedFingerprint || typeof token.offset !== "number" ||
        !Number.isSafeInteger(token.offset) || token.offset < 0) {
      badRequest("The search continue token is invalid", "continue");
    }
    if (token.version !== version) {
      throw new ResourceStoreError(410, "Expired", "The resource search changed while it was being paginated. Restart the search.");
    }
    return token.offset;
  } catch (error) {
    if (error instanceof ResourceStoreError) {
      throw error;
    }
    badRequest("The search continue token is invalid", "continue");
  }
}

function encodeContinue(fingerprintValue: string, offset: number, version: string): string {
  return Buffer.from(JSON.stringify({ fingerprint: fingerprintValue, offset, version }), "utf8").toString("base64url");
}

function compareValues(left: unknown, right: unknown): number {
  if (typeof left === "number" && typeof right === "number") {
    return left - right;
  }
  return String(left ?? "").localeCompare(String(right ?? ""), undefined, { sensitivity: "base" });
}

function resourceFields(resource: ApiResource, fields: string[], definition: ResourceDefinition): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const field of fields) {
    const value = searchValue(definition, resource, field);
    if (value !== undefined) {
      result[field] = value;
    }
  }
  return result;
}

function calculateFacets(
  value: unknown,
  resources: ApiResource[],
  definition: ResourceDefinition,
  facetLimit: number,
): Record<string, Array<{ value: string; count: number }>> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.some((field) => typeof field !== "string" || !supportedFields(definition).includes(field))) {
    badRequest("facets must contain supported search field names", "facets");
  }
  const facets: Record<string, Array<{ value: string; count: number }>> = {};
  for (const field of value as string[]) {
    const counts = new Map<string, number>();
    for (const resource of resources) {
      const raw = searchValue(definition, resource, field);
      const values = field === "labels" &&
          (definition.resource === "alertrules" || definition.resource === "recordingrules")
        ? labelSearchValues(resource)
        : Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
      for (const item of values) {
        const scalar = scalarString(item);
        if (scalar !== undefined) {
          counts.set(scalar, (counts.get(scalar) ?? 0) + 1);
        }
      }
    }
    facets[field] = [...counts].map(([facetValue, count]) => ({ value: facetValue, count }))
      .sort((left, right) => right.count - left.count || left.value.localeCompare(right.value))
      .slice(0, facetLimit);
  }
  return facets;
}

export function searchResources(
  store: ResourceStore,
  definition: ResourceDefinition,
  namespace: string,
  query: Record<string, unknown>,
  resourceFilter?: (resource: ApiResource) => boolean,
): Record<string, unknown> {
  const where = query.where === undefined ? undefined : predicate(query.where, definition);
  const fields = selectedFields(query.fields, definition);
  const sorts = parseSort(query.sort, definition);
  let facetLimit = 10;
  if (query.facetLimit !== undefined) {
    if (typeof query.facetLimit !== "number" || !Number.isSafeInteger(query.facetLimit) || query.facetLimit < 0) {
      badRequest("facetLimit must be a non-negative integer", "facetLimit");
    }
    facetLimit = query.facetLimit === 0 ? 10 : Math.min(query.facetLimit, 100);
  }
  let limit = 30;
  if (query.limit !== undefined) {
    if (typeof query.limit !== "number" || !Number.isSafeInteger(query.limit) || query.limit < 0) {
      badRequest("limit must be a non-negative integer", "limit");
    }
    limit = query.limit === 0 ? 30 : Math.min(query.limit, 1_000);
  }
  const page = store.list(definition, namespace);
  let resources = page.items.filter((resource) =>
    (!resourceFilter || resourceFilter(resource)) &&
    labelMatches(resource, query.labelSelector) &&
    (!where || where.matches(resource)),
  );
  resources.sort((left, right) => {
    for (const sort of sorts) {
      const comparison = compareValues(searchValue(definition, left, sort.field), searchValue(definition, right, sort.field));
      if (comparison !== 0) {
        return comparison * sort.direction;
      }
    }
    return left.metadata.name.localeCompare(right.metadata.name);
  });
  const totalHits = resources.length;
  const fingerprintValue = fingerprint(query);
  const offset = query.continue === undefined ? 0 : decodeContinue(query.continue, fingerprintValue, page.resourceVersion);
  const items = resources.slice(offset, offset + limit);
  const nextOffset = offset + items.length;
  const continuation = nextOffset < totalHits ? encodeContinue(fingerprintValue, nextOffset, page.resourceVersion) : undefined;
  const facets = calculateFacets(query.facets, resources, definition, facetLimit);
  return {
    apiVersion: "search.grafana.app/v0alpha1",
    kind: "SearchResults",
    metadata: {
      totalHits,
      totalHitsRelation: "eq",
      ...(continuation ? { continue: continuation } : {}),
    },
    items: items.map((resource) => ({
      resource: {
        group: definition.group,
        resource: definition.resource,
        kind: definition.kind,
        name: resource.metadata.name,
      },
      fields: resourceFields(resource, fields, definition),
      ...(where?.text ? { score: 1 } : {}),
    })),
    ...(facets ? { facets } : {}),
  };
}

interface GlobalSearchEntry {
  definition: ResourceDefinition;
  resource: ApiResource;
  folderTree: string[];
  createdTimestamp?: number;
  updatedTimestamp?: number;
}

interface GlobalSearchSort {
  field: string;
  direction: 1 | -1;
}

interface GlobalSearchFieldCapabilities {
  filter?: boolean;
  regex?: boolean;
  text?: boolean;
  sort?: boolean;
  facet?: boolean;
  retrieve?: boolean;
  array?: boolean;
  number?: boolean;
  integer?: boolean;
}

const globalSearchApiVersion = "search.grafana.app/v0alpha1";
const globalSearchKind = "SearchQuery";

export interface GlobalHybridSearchResource {
  group: string;
  resource: string;
}

export interface GlobalHybridSearchFilter {
  field: string;
  values: string[];
}

export interface GlobalHybridSearchQuery {
  apiVersion: typeof globalSearchApiVersion;
  kind: "HybridSearchQuery";
  query: string;
  limit: number;
  resources?: GlobalHybridSearchResource[];
  filters?: GlobalHybridSearchFilter[];
  semanticQuery?: string;
  minRelevance?: "lowest" | "low" | "medium" | "high" | "highest";
  skipRerank?: boolean;
}

export interface GlobalHybridSearchResultItem {
  resource: {
    group: string;
    resource: string;
    kind: string;
    name: string;
  };
  score: number;
  title: string;
  folder: string;
  chunks: Array<{ subresource: string; content: string }>;
  folderTitle?: string;
  managedBy?: { kind: string; id: string };
  tags?: string[];
}

export interface GlobalHybridSearchContext {
  namespace: string;
  identity: AuthenticatedIdentity;
}

export interface GlobalHybridSearchProvider {
  defaultResources?: readonly GlobalHybridSearchResource[];
  /** Return ranked results after applying the caller's read permissions. */
  search(
    context: GlobalHybridSearchContext,
    query: GlobalHybridSearchQuery,
  ): Promise<GlobalHybridSearchResultItem[]> | GlobalHybridSearchResultItem[];
}

export function parseGlobalHybridSearchQuery(value: unknown): GlobalHybridSearchQuery {
  const query = asRecord(value);
  if (!query) {
    globalSearchBadRequest("The global hybrid-search request body must be an object");
  }
  const allowedProperties = new Set([
    "apiVersion", "filters", "kind", "limit", "minRelevance", "query", "resources", "semanticQuery", "skipRerank",
  ]);
  const unknownProperty = Object.keys(query).find((property) => !allowedProperties.has(property));
  if (unknownProperty) {
    globalSearchBadRequest(`Unknown global hybrid-search request field ${unknownProperty}`, unknownProperty);
  }
  if (query.apiVersion !== globalSearchApiVersion || query.kind !== "HybridSearchQuery") {
    globalSearchInvalid("apiVersion and kind must identify search.grafana.app/v0alpha1 HybridSearchQuery");
  }
  if (typeof query.query !== "string" || !query.query.trim() || Buffer.byteLength(query.query, "utf8") > 1_000) {
    globalSearchInvalid("query must be non-empty and at most 1000 UTF-8 bytes", "query");
  }

  let limit = 50;
  if (query.limit !== undefined) {
    if (typeof query.limit !== "number" || !Number.isSafeInteger(query.limit) || query.limit < 0) {
      globalSearchInvalid("limit must be a non-negative integer", "limit");
    }
    limit = query.limit === 0 ? 50 : Math.min(query.limit, 200);
  }

  let resources: GlobalHybridSearchResource[] | undefined;
  if (query.resources !== undefined) {
    if (!Array.isArray(query.resources)) {
      globalSearchInvalid("resources must be an array", "resources");
    }
    const seen = new Set<string>();
    resources = query.resources.map((value) => {
      const item = asRecord(value);
      if (!item || Object.keys(item).some((key) => key !== "group" && key !== "resource") ||
          typeof item.group !== "string" || !item.group.trim() || item.group !== item.group.trim().toLowerCase() ||
          typeof item.resource !== "string" || !item.resource.trim() || item.resource !== item.resource.trim().toLowerCase()) {
        globalSearchInvalid("resources must contain lowercase group and resource names without surrounding whitespace", "resources");
      }
      const key = `${item.group}/${item.resource}`;
      if (seen.has(key)) {
        globalSearchInvalid("resources must contain unique group/resource pairs", "resources");
      }
      seen.add(key);
      return { group: item.group, resource: item.resource };
    });
  }

  let filters: GlobalHybridSearchFilter[] | undefined;
  if (query.filters !== undefined) {
    if (!Array.isArray(query.filters)) {
      globalSearchInvalid("filters must be an array", "filters");
    }
    let valueCount = 0;
    const seen = new Set<string>();
    filters = query.filters.map((value) => {
      const item = asRecord(value);
      if (!item || Object.keys(item).some((key) => key !== "field" && key !== "values") ||
          typeof item.field !== "string" || !item.field || !Array.isArray(item.values) || item.values.length === 0 ||
          item.values.some((entry) => typeof entry !== "string" || entry.includes("*"))) {
        globalSearchInvalid("filters must contain a field and non-empty values without wildcards", "filters");
      }
      if (seen.has(item.field)) {
        globalSearchInvalid("each filter field may appear once", "filters");
      }
      seen.add(item.field);
      valueCount += item.values.length;
      if (valueCount > 1_000) {
        globalSearchInvalid("filters may contain at most 1000 values", "filters");
      }
      return { field: item.field, values: item.values as string[] };
    });
    if (resources?.length) {
      const dashboards = resources.some((resource) =>
        resource.group === "dashboard.grafana.app" && resource.resource === "dashboards");
      const allowedFields = new Set(["uid", "folder"]);
      if (dashboards) allowedFields.add("lifecycle");
      if (resources.length === 1 && dashboards) {
        allowedFields.add("datasource_uid");
        allowedFields.add("language");
      }
      for (const filter of filters) {
        if (!allowedFields.has(filter.field)) {
          globalSearchInvalid(`filters field ${filter.field} is not supported for the requested resources`, "filters");
        }
        if (filter.field === "language" && filter.values.some((language) =>
          !["promql", "logql", "traceql", "sql"].includes(language))) {
          globalSearchInvalid("language filters must use promql, logql, traceql, or sql", "filters");
        }
        if (filter.field === "lifecycle" && (filter.values.length > 1 || filter.values.some((value) =>
          value !== "draft" && value !== "all"))) {
          globalSearchInvalid("lifecycle filters must contain one value, draft or all", "filters");
        }
      }
    }
  }

  let semanticQuery: string | undefined;
  if (query.semanticQuery !== undefined) {
    if (typeof query.semanticQuery !== "string" || Buffer.byteLength(query.semanticQuery, "utf8") > 1_000 ||
        (query.semanticQuery.length > 0 && !query.semanticQuery.trim())) {
      globalSearchInvalid("semanticQuery must be at most 1000 UTF-8 bytes and contain text when set", "semanticQuery");
    }
    if (query.semanticQuery.length > 0) {
      semanticQuery = query.semanticQuery;
    }
  }

  let minRelevance: GlobalHybridSearchQuery["minRelevance"];
  if (query.minRelevance !== undefined && query.minRelevance !== "") {
    if (!(["lowest", "low", "medium", "high", "highest"] as const).includes(query.minRelevance as never)) {
      globalSearchInvalid("minRelevance must be lowest, low, medium, high, or highest", "minRelevance");
    }
    minRelevance = query.minRelevance as NonNullable<GlobalHybridSearchQuery["minRelevance"]>;
  }
  if (query.skipRerank !== undefined && typeof query.skipRerank !== "boolean") {
    globalSearchInvalid("skipRerank must be a boolean", "skipRerank");
  }
  if (query.skipRerank === true && minRelevance !== undefined) {
    globalSearchInvalid("minRelevance cannot be combined with skipRerank", "minRelevance");
  }

  return {
    apiVersion: globalSearchApiVersion,
    kind: "HybridSearchQuery",
    query: query.query,
    limit,
    ...(resources !== undefined ? { resources } : {}),
    ...(filters !== undefined ? { filters } : {}),
    ...(semanticQuery !== undefined ? { semanticQuery } : {}),
    ...(minRelevance !== undefined ? { minRelevance } : {}),
    ...(query.skipRerank !== undefined ? { skipRerank: query.skipRerank as boolean } : {}),
  };
}

const globalSearchFields: Record<string, GlobalSearchFieldCapabilities> = {
  name: { filter: true, regex: true, sort: true },
  title: { filter: true, regex: true, text: true, sort: true, retrieve: true },
  description: { text: true, retrieve: true },
  tags: { filter: true, regex: true, facet: true, retrieve: true, array: true },
  folder: { filter: true, regex: true, sort: true, retrieve: true },
  createdBy: { filter: true, regex: true, facet: true, retrieve: true },
  ownerReferences: { filter: true, regex: true, retrieve: true, array: true },
  updatedBy: { filter: true, regex: true, retrieve: true },
  created: { filter: true, sort: true, retrieve: true, number: true, integer: true },
  updated: { filter: true, sort: true, retrieve: true, number: true, integer: true },
  "manager.kind": { filter: true, regex: true, retrieve: true },
  "manager.id": { filter: true, regex: true, retrieve: true },
  managedBy: { facet: true },
  "manager.allowEdits": { retrieve: true },
  groupResource: { filter: true, regex: true, facet: true },
  folderTree: { filter: true, array: true },
};

function globalSearchInvalid(message: string, field?: string): never {
  throw new ResourceStoreError(422, "Invalid", message, field ? { field } : undefined);
}

function globalSearchBadRequest(message: string, field?: string): never {
  throw new ResourceStoreError(400, "BadRequest", message, field ? { field } : undefined);
}

function int64SearchFilterValue(value: string): bigint | undefined {
  const match = /^([+-]?)(\d+)$/.exec(value);
  if (!match) {
    return undefined;
  }
  const digits = match[2]!.replace(/^0+(?=\d)/, "");
  if (digits.length > 19) {
    return undefined;
  }
  const magnitude = BigInt(digits);
  const limit = match[1] === "-" ? 1n << 63n : (1n << 63n) - 1n;
  if (magnitude > limit) {
    return undefined;
  }
  return match[1] === "-" ? -magnitude : magnitude;
}

function int64SearchRangeBound(value: number): boolean {
  return Number.isInteger(value) && value >= -(2 ** 63) && value < 2 ** 63;
}

function globalSearchFilterScalar(field: string, value: unknown): string | undefined {
  if (globalSearchFields[field]?.integer) {
    return typeof value === "number" && Number.isSafeInteger(value) ? BigInt(value).toString() : undefined;
  }
  return scalarString(value);
}

function stringAnnotation(resource: ApiResource, name: string): string | undefined {
  const value = resource.metadata.annotations[name];
  return typeof value === "string" ? value : undefined;
}

interface GlobalSearchManagerProperties {
  kind: string;
  id: string;
  allowsEdits: boolean;
}

const classicManagerKinds = new Set([
  "classic-file-provisioning",
  "classic-api-provisioning",
  "classic-converted-prometheus",
]);

function globalSearchManagerProperties(resource: ApiResource): GlobalSearchManagerProperties | undefined {
  const identity = stringAnnotation(resource, "grafana.app/managerId");
  const kind = stringAnnotation(resource, "grafana.app/managedBy") ?? "";
  const allowsEdits = stringAnnotation(resource, "grafana.app/managerAllowsEdits") === "true";
  if (identity) {
    return { kind, id: identity, allowsEdits };
  }

  const legacyRepositoryName = stringAnnotation(resource, "grafana.app/repoName");
  if (legacyRepositoryName) {
    return { kind: "repo", id: legacyRepositoryName, allowsEdits: false };
  }
  if (classicManagerKinds.has(kind)) {
    return { kind, id: "", allowsEdits };
  }
  return undefined;
}

function resourceFolderName(resource: ApiResource): string | undefined {
  return stringAnnotation(resource, "grafana.app/folder") ?? resource.metadata.labels["grafana.app/folder"];
}

function timestampValue(value: string | undefined): number | undefined {
  if (!value) {
    return undefined;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function globalSearchFieldValue(entry: GlobalSearchEntry, field: string): unknown {
  const { definition, resource } = entry;
  switch (field) {
    case "name":
      return resource.metadata.name;
    case "title":
      if (typeof resource.spec.title === "string") {
        return resource.spec.title;
      }
      if (definition.group === "dashboard.grafana.app" && definition.resource === "variables") {
        return scalarString(nested(resource.spec, "spec.name"));
      }
      return undefined;
    case "description":
      return typeof resource.spec.description === "string" ? resource.spec.description : undefined;
    case "tags":
      return Array.isArray(resource.spec.tags) ? resource.spec.tags : undefined;
    case "folder":
      return resourceFolderName(resource);
    case "createdBy":
      return stringAnnotation(resource, "grafana.app/createdBy");
    case "updatedBy":
      return stringAnnotation(resource, "grafana.app/updatedBy");
    case "created":
      return entry.createdTimestamp;
    case "updated":
      return entry.updatedTimestamp;
    case "manager.kind": {
      const manager = globalSearchManagerProperties(resource);
      return manager?.kind || undefined;
    }
    case "manager.id": {
      const manager = globalSearchManagerProperties(resource);
      return manager?.id || undefined;
    }
    case "managedBy": {
      const manager = globalSearchManagerProperties(resource);
      return manager ? `${manager.kind}:${manager.id}` : undefined;
    }
    case "manager.allowEdits": {
      return globalSearchManagerProperties(resource)?.allowsEdits;
    }
    case "groupResource":
      return `${definition.group}/${definition.resource}`;
    case "folderTree":
      return entry.folderTree;
    case "ownerReferences": {
      const ownerReferences = resource.metadata.ownerReferences;
      return Array.isArray(ownerReferences)
        ? ownerReferences.map((reference) => {
          const owner = asRecord(reference);
          if (!owner || typeof owner.kind !== "string" || typeof owner.name !== "string") {
            return undefined;
          }
          if (typeof owner.group === "string") {
            return `${owner.group}/${owner.kind}/${owner.name}`;
          }
          if (typeof owner.apiVersion !== "string" || !owner.apiVersion) {
            return undefined;
          }
          const separator = owner.apiVersion.indexOf("/");
          if (separator === 0 || separator === owner.apiVersion.length - 1 ||
              (separator >= 0 && owner.apiVersion.indexOf("/", separator + 1) >= 0)) {
            return undefined;
          }
          const group = separator < 0 ? "" : owner.apiVersion.slice(0, separator);
          return `${group}/${owner.kind}/${owner.name}`;
        }).filter((value): value is string => value !== undefined)
        : undefined;
    }
    default:
      return undefined;
  }
}

function globalSearchEntries(
  store: ResourceStore,
  definitions: readonly ResourceDefinition[],
  namespace: string,
): { entries: GlobalSearchEntry[]; resourceVersion: string } {
  let pages: ReturnType<ResourceStore["list"]>[] = [];
  for (let attempt = 0; attempt < 4; attempt += 1) {
    pages = definitions.map((definition) => store.list(definition, namespace));
    const versions = new Set(pages.map((page) => page.resourceVersion));
    if (versions.size <= 1) {
      break;
    }
    if (attempt === 3) {
      throw new ResourceStoreError(503, "ServiceUnavailable", "The resource index changed while search data was being read. Retry the search.");
    }
  }
  const resourceVersion = pages[0]?.resourceVersion ?? "0";
  const folderIndex = definitions.findIndex((definition) => definition.group === "folder.grafana.app" && definition.resource === "folders");
  const folders = new Map(pages[folderIndex]?.items.map((folder) => [folder.metadata.name, folder]));
  const folderTreeFor = (definition: ResourceDefinition, resource: ApiResource): string[] => {
    const names = new Set<string>();
    let folderName = resourceFolderName(resource) || "general";
    if (folderName === "general") {
      names.add("general");
      return [...names];
    }
    const visited = new Set<string>();
    while (folderName && folderName !== "general" && !visited.has(folderName)) {
      names.add(folderName);
      visited.add(folderName);
      const folder = folders.get(folderName);
      folderName = folder ? stringAnnotation(folder, "grafana.app/folder") ?? "general" : "general";
    }
    names.add("general");
    return [...names];
  };
  const records = definitions.flatMap((definition, index) => (pages[index]?.items ?? []).map((resource) => ({ definition, resource })));
  const revisions = store.getRevisionTimestamps(records.map(({ resource }) => resource.metadata.resourceVersion));
  const entries = records.map(({ definition, resource }) => {
    const createdTimestamp = timestampValue(resource.metadata.creationTimestamp);
    const updatedTimestamp = timestampValue(revisions.get(resource.metadata.resourceVersion) ??
      stringAnnotation(resource, "grafana.app/updatedTimestamp")) ?? createdTimestamp;
    return {
      definition,
      resource,
      folderTree: folderTreeFor(definition, resource),
      ...(createdTimestamp !== undefined ? { createdTimestamp } : {}),
      ...(updatedTimestamp !== undefined ? { updatedTimestamp } : {}),
    };
  });
  return { entries, resourceVersion };
}

function globalSearchPredicate(value: unknown, depth = 0): { matches: (entry: GlobalSearchEntry) => boolean; text: boolean } | undefined {
  if (value === undefined) {
    return undefined;
  }
  const node = asRecord(value);
  if (!node) {
    globalSearchInvalid("where must be an object", "where");
  }
  const keys = Object.keys(node);
  if (keys.length !== 1) {
    globalSearchInvalid("where must specify exactly one predicate", "where");
  }
  const kind = keys[0]!;
  const leaf = asRecord(node[kind]);
  if (kind === "and") {
    if (depth !== 0 || !Array.isArray(node.and) || node.and.length === 0) {
      globalSearchInvalid("where.and must contain one or more leaf predicates", "where.and");
    }
    const children = node.and.map((child) => globalSearchPredicate(child, 1));
    if (children.some((child) => !child)) {
      globalSearchInvalid("where.and must contain leaf predicates", "where.and");
    }
    if (children.filter((child) => child?.text).length > 1) {
      globalSearchInvalid("where.and may contain at most one text predicate", "where.and");
    }
    return {
      matches: (entry) => children.every((child) => child!.matches(entry)),
      text: children.some((child) => child?.text),
    };
  }
  if (!leaf) {
    globalSearchInvalid(`where.${kind} must be an object`, `where.${kind}`);
  }
  if (kind === "text") {
    if (typeof leaf.value !== "string") {
      globalSearchInvalid("where.text.value must be a string", "where.text.value");
    }
    if (leaf.value.trim().length === 0) {
      globalSearchInvalid("where.text.value must not be empty", "where.text.value");
    }
    if (leaf.boost !== undefined) {
      globalSearchInvalid("where.text.boost is not supported", "where.text.boost");
    }
    const fields = leaf.fields === undefined ? ["title"] : leaf.fields;
    if (!Array.isArray(fields) || fields.some((field) => typeof field !== "string" || !globalSearchFields[field]?.text)) {
      globalSearchInvalid("where.text.fields must contain text-searchable fields", "where.text.fields");
    }
    if (new Set(fields as string[]).size !== (fields as string[]).length) {
      globalSearchInvalid("where.text.fields must not contain duplicate fields", "where.text.fields");
    }
    const term = leaf.value.toLocaleLowerCase();
    return {
      matches: (entry) => (fields as string[]).some((field) => {
        const fieldValue = globalSearchFieldValue(entry, field);
        return typeof fieldValue === "string" && fieldValue.toLocaleLowerCase().includes(term);
      }),
      text: true,
    };
  }
  if (kind === "filter") {
    const field = leaf.field;
    const values = leaf.values;
    const operator = leaf.operator;
    if (typeof field !== "string" || !globalSearchFields[field]?.filter || !Array.isArray(values) ||
        values.some((item) => typeof item !== "string") || !["In", "NotIn", "All"].includes(String(operator))) {
      globalSearchInvalid("where.filter must use a supported field, string values, and In, NotIn, or All", "where.filter");
    }
    if (values.length === 0) {
      globalSearchInvalid("where.filter requires at least one value", "where.filter.values");
    }
    const filterValues = values as string[];
    if (filterValues.some((value) => value.includes("*"))) {
      globalSearchInvalid("where.filter.values must not contain wildcard values", "where.filter.values");
    }
    if (globalSearchFields[field]?.integer && filterValues.some((value) => int64SearchFilterValue(value) === undefined)) {
      globalSearchInvalid("where.filter.values must be valid signed 64-bit integers for this field", "where.filter.values");
    }
    if (field === "folderTree" && (operator !== "In" || (values as string[]).length === 0 || (values as string[]).some((item) => !item))) {
      globalSearchInvalid("folderTree filters require non-empty values and the In operator", "where.filter");
    }
    if (operator === "All" && values.length > 1 && !globalSearchFields[field]?.array) {
      globalSearchInvalid("where.filter with multiple All values requires a list field", "where.filter.operator");
    }
    const normalizedValues = globalSearchFields[field]?.integer
      ? filterValues.map((value) => int64SearchFilterValue(value)!.toString())
      : filterValues;
    return {
      matches: (entry) => {
        const raw = globalSearchFieldValue(entry, field);
        const valuesInField = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
        const hasAny = valuesInField.some((item) => normalizedValues.includes(globalSearchFilterScalar(field, item) ?? ""));
        if (operator === "All") {
          return normalizedValues.every((item) => valuesInField.some((entryValue) => globalSearchFilterScalar(field, entryValue) === item));
        }
        return operator === "In" ? hasAny : !hasAny;
      },
      text: false,
    };
  }
  if (kind === "range") {
    const field = leaf.field;
    const bounds = ["gt", "gte", "lt", "lte"] as const;
    if (typeof field !== "string" || !globalSearchFields[field]?.number ||
        bounds.some((bound) => leaf[bound] !== undefined && (typeof leaf[bound] !== "number" || !Number.isFinite(leaf[bound]))) ||
        (leaf.gt !== undefined && leaf.gte !== undefined) || (leaf.lt !== undefined && leaf.lte !== undefined) ||
        bounds.every((bound) => leaf[bound] === undefined)) {
      globalSearchInvalid("where.range requires a supported numeric field and valid bounds", "where.range");
    }
    if (globalSearchFields[field]?.integer && bounds.some((bound) =>
      leaf[bound] !== undefined && !int64SearchRangeBound(leaf[bound] as number))) {
      globalSearchInvalid("where.range bounds must be signed 64-bit integers for this field", "where.range");
    }
    return {
      matches: (entry) => {
        const fieldValue = globalSearchFieldValue(entry, field);
        return typeof fieldValue === "number" &&
          (leaf.gt === undefined || fieldValue > (leaf.gt as number)) &&
          (leaf.gte === undefined || fieldValue >= (leaf.gte as number)) &&
          (leaf.lt === undefined || fieldValue < (leaf.lt as number)) &&
          (leaf.lte === undefined || fieldValue <= (leaf.lte as number));
      },
      text: false,
    };
  }
  if (kind === "regex") {
    const field = leaf.field;
    if (typeof field !== "string" || !globalSearchFields[field]?.filter || !globalSearchFields[field]?.regex ||
        globalSearchFields[field]?.number || typeof leaf.pattern !== "string" || !leaf.pattern || leaf.pattern.length > 256 ||
        (leaf.negate !== undefined && typeof leaf.negate !== "boolean")) {
      globalSearchInvalid("where.regex requires a supported string field and non-empty pattern", "where.regex");
    }
    if (field === "title") {
      globalSearchBadRequest("Regular-expression search is not supported for the case-losing title field", "where.regex.field");
    }
    const matchesPattern = searchRegexMatcher(leaf.pattern);
    return {
      matches: (entry) => {
        const fieldValue = globalSearchFieldValue(entry, field);
        const values = Array.isArray(fieldValue) ? fieldValue : [fieldValue];
        const matched = values.some((value) => typeof value === "string" && matchesPattern(value));
        return leaf.negate === true ? !matched : matched;
      },
      text: false,
    };
  }
  globalSearchInvalid(`where.${kind} is not supported`, "where");
}

function globalSearchSelectedFields(value: unknown): string[] {
  if (value === undefined || (Array.isArray(value) && value.length === 0)) {
    return ["title", "folder"];
  }
  if (!Array.isArray(value) || value.some((field) => typeof field !== "string" || !globalSearchFields[field]?.retrieve)) {
    globalSearchInvalid("fields must contain retrievable global-search field names", "fields");
  }
  return value as string[];
}

function globalSearchSorts(value: unknown): GlobalSearchSort[] {
  if (value === undefined) {
    return [{ field: "name", direction: 1 }];
  }
  if (!Array.isArray(value)) {
    globalSearchInvalid("sort must be an array", "sort");
  }
  const sorts = value.map((item) => {
    const sort = asRecord(item);
    if (!sort || typeof sort.field !== "string" || !globalSearchFields[sort.field]?.sort ||
        (sort.direction !== undefined && sort.direction !== "asc" && sort.direction !== "desc")) {
      globalSearchInvalid("sort contains an unsupported field or direction", "sort");
    }
    return { field: sort.field, direction: sort.direction === "desc" ? -1 as const : 1 as const };
  });
  return sorts.length > 0 ? sorts : [{ field: "name", direction: 1 }];
}

function globalSearchFacets(
  value: unknown,
  entries: GlobalSearchEntry[],
  definitions: readonly ResourceDefinition[],
  facetLimit: number,
): Record<string, Array<{ value: string; count: number }>> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.some((field) => typeof field !== "string" || !globalSearchFields[field]?.facet)) {
    globalSearchInvalid("facets must contain supported facet field names", "facets");
  }
  const facets: Record<string, Array<{ value: string; count: number }>> = {};
  for (const field of value as string[]) {
    const counts = new Map<string, number>();
    for (const entry of entries) {
      const raw = globalSearchFieldValue(entry, field);
      const values = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
      for (const item of values) {
        const text = scalarString(item);
        if (text !== undefined) {
          counts.set(text, (counts.get(text) ?? 0) + 1);
        }
      }
    }
    const terms = [...counts].map(([facetValue, count]) => ({ value: facetValue, count }))
      .sort((left, right) => right.count - left.count || left.value.localeCompare(right.value))
      .slice(0, facetLimit);
    if (field === "groupResource") {
      const existing = new Set(terms.map((term) => term.value));
      const resourceTypes = [...new Set(definitions.map((definition) => `${definition.group}/${definition.resource}`))].sort();
      for (const resourceType of resourceTypes) {
        if (!existing.has(resourceType)) {
          terms.push({ value: resourceType, count: 0 });
        }
      }
    }
    facets[field] = terms;
  }
  return facets;
}

export interface GlobalSearchOptions {
  canRead?: (definition: ResourceDefinition, resource: ApiResource) => boolean;
  accessFor?: (definition: ResourceDefinition, resource: ApiResource, verbs: readonly string[]) => Record<string, boolean> | undefined;
}

export function globalSearchResources(
  store: ResourceStore,
  definitions: readonly ResourceDefinition[],
  namespace: string,
  queryValue: unknown,
  options: GlobalSearchOptions = {},
): Record<string, unknown> {
  const query = asRecord(queryValue);
  if (!query) {
    globalSearchBadRequest("The global search request body must be an object");
  }
  const allowedProperties = new Set(["access", "apiVersion", "continue", "facetLimit", "facets", "fields", "kind", "labelSelector", "limit", "sort", "where"]);
  const unknownProperty = Object.keys(query).find((property) => !allowedProperties.has(property));
  if (unknownProperty) {
    globalSearchBadRequest(`Unknown global search request field ${unknownProperty}`, unknownProperty);
  }
  if (query.apiVersion !== globalSearchApiVersion || query.kind !== globalSearchKind) {
    globalSearchInvalid("apiVersion and kind must identify search.grafana.app/v0alpha1 SearchQuery");
  }
  const requestedAccess = query.access === undefined ? [] : query.access;
  const supportedAccess = new Set(["update", "delete", "set_permissions"]);
  if (!Array.isArray(requestedAccess) || requestedAccess.some((verb) => typeof verb !== "string" || !supportedAccess.has(verb))) {
    globalSearchInvalid("access contains an unsupported verb", "access");
  }
  let limit = 100;
  if (query.limit !== undefined) {
    if (typeof query.limit !== "number" || !Number.isSafeInteger(query.limit) || query.limit < 0) {
      globalSearchInvalid("limit must be a non-negative integer", "limit");
    }
    limit = query.limit === 0 ? 100 : Math.min(query.limit, 500);
  }
  let facetLimit = 50;
  if (query.facetLimit !== undefined) {
    if (typeof query.facetLimit !== "number" || !Number.isSafeInteger(query.facetLimit) || query.facetLimit < 0) {
      globalSearchInvalid("facetLimit must be a non-negative integer", "facetLimit");
    }
    facetLimit = query.facetLimit === 0 ? 50 : Math.min(query.facetLimit, 1_000);
  }
  const fields = globalSearchSelectedFields(query.fields);
  const sorts = globalSearchSorts(query.sort);
  const where = globalSearchPredicate(query.where);
  const { entries: snapshot, resourceVersion } = globalSearchEntries(store, definitions, namespace);
  const entries = snapshot.filter((entry) =>
    (!options.canRead || options.canRead(entry.definition, entry.resource)) &&
    labelMatches(entry.resource, query.labelSelector) &&
    (!where || where.matches(entry)),
  );
  entries.sort((left, right) => {
    for (const sort of sorts) {
      const comparison = compareValues(globalSearchFieldValue(left, sort.field), globalSearchFieldValue(right, sort.field));
      if (comparison !== 0) {
        return comparison * sort.direction;
      }
    }
    const leftKey = `${left.definition.group}/${left.definition.resource}/${left.resource.metadata.name}`;
    const rightKey = `${right.definition.group}/${right.definition.resource}/${right.resource.metadata.name}`;
    return leftKey.localeCompare(rightKey);
  });
  const fingerprintValue = fingerprint(query);
  let offset = 0;
  if (query.continue !== undefined) {
    try {
      offset = decodeContinue(query.continue, fingerprintValue, resourceVersion);
    } catch (error) {
      if (error instanceof ResourceStoreError && error.statusCode === 400) {
        throw new ResourceStoreError(422, "Invalid", error.message, error.details);
      }
      throw error;
    }
  }
  if (offset > entries.length) {
    globalSearchInvalid("The global search continue token is invalid", "continue");
  }
  const page = entries.slice(offset, offset + limit);
  const nextOffset = offset + page.length;
  const continuation = nextOffset < entries.length ? encodeContinue(fingerprintValue, nextOffset, resourceVersion) : undefined;
  const facets = globalSearchFacets(query.facets, entries, definitions, facetLimit);
  const items = page.map((entry) => {
    const resultFields: Record<string, unknown> = {};
    for (const field of fields) {
      const value = globalSearchFieldValue(entry, field);
      if (value !== undefined) {
        resultFields[field] = value;
      }
    }
    const access = requestedAccess.length > 0
      ? options.accessFor?.(entry.definition, entry.resource, [...new Set(requestedAccess as string[])])
      : undefined;
    return {
      resource: {
        group: entry.definition.group,
        resource: entry.definition.resource,
        kind: entry.definition.kind,
        name: entry.resource.metadata.name,
      },
      ...(Object.keys(resultFields).length > 0 ? { fields: resultFields } : {}),
      ...(where?.text ? { score: 1 } : {}),
      ...(access && Object.keys(access).length > 0 ? { access } : {}),
    };
  });
  return {
    apiVersion: globalSearchApiVersion,
    kind: "GlobalSearchResults",
    metadata: {
      totalHits: entries.length,
      totalHitsRelation: "eq",
      ...(continuation ? { continue: continuation } : {}),
    },
    items,
    ...(facets ? { facets } : {}),
  };
}
