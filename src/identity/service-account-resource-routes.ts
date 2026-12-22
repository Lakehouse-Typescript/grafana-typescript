import { createHash, randomBytes } from "node:crypto";

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import type { GrafanaConfig } from "../config.js";
import { mergePatch } from "../resources/resource-store.js";
import { AuthenticationService, type AuthenticatedIdentity } from "./authentication.js";
import {
  ServiceAccountStore,
  ServiceAccountStoreError,
  type ServiceAccountRecord,
  type ServiceAccountRole,
  type ServiceAccountToken,
} from "./service-account-store.js";
import type { UserStore } from "./user-store.js";

const apiVersion = "iam.grafana.app/v0alpha1";

interface ServiceAccountParams {
  namespace?: string;
  name?: string;
  tokenName?: string;
}

interface ServiceAccountQuery {
  limit?: string;
  continue?: string;
  labelSelector?: string;
  fieldSelector?: string;
}

interface ServiceAccountSpecInput {
  title: string;
  disabled: boolean;
  plugin: string;
  role: ServiceAccountRole;
}

interface ServiceAccountResourceInput {
  metadata: Record<string, unknown>;
  spec: ServiceAccountSpecInput;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function sessionToken(request: FastifyRequest, config: GrafanaConfig): string | undefined {
  return request.cookies?.[config.auth.loginCookieName] || undefined;
}

function organizationIdFromNamespace(namespace: string): number | null {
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

function status(reply: FastifyReply, code: number, reason: string, message: string, details?: Record<string, unknown>) {
  return reply.code(code).send({
    kind: "Status",
    apiVersion: "v1",
    metadata: {},
    status: "Failure",
    reason,
    code,
    message,
    ...(details ? { details } : {}),
  });
}

function unauthorized(reply: FastifyReply, basicAuthEnabled: boolean) {
  if (basicAuthEnabled) {
    reply.header("WWW-Authenticate", 'Basic realm="Grafana"');
  }
  return status(reply, 401, "Unauthorized", "Authentication is required");
}

function forbidden(reply: FastifyReply) {
  return status(reply, 403, "Forbidden", "The authenticated identity cannot manage service accounts in this namespace");
}

function accountError(reply: FastifyReply, error: unknown) {
  if (error instanceof ServiceAccountStoreError) {
    return status(reply, error.statusCode, error.reason, error.message, error.details);
  }
  if (error instanceof TypeError) {
    return status(reply, 400, "Invalid", error.message);
  }
  throw error;
}

function requestBody(value: unknown): Record<string, unknown> {
  const body = asRecord(value);
  if (!body) {
    throw new TypeError("The request body must be an object");
  }
  return body;
}

function validRole(value: unknown): value is ServiceAccountRole {
  return value === "Admin" || value === "Editor" || value === "Viewer" || value === "None";
}

function requireResourceBody(value: unknown): ServiceAccountResourceInput {
  const body = requestBody(value);
  const metadata = asRecord(body.metadata);
  const spec = asRecord(body.spec);
  if (!metadata || !spec) {
    throw new TypeError("metadata and spec are required");
  }
  if (typeof spec.title !== "string" || typeof spec.disabled !== "boolean" ||
      typeof spec.plugin !== "string" || !validRole(spec.role)) {
    throw new TypeError("spec.title, spec.disabled, spec.plugin, and a valid spec.role are required");
  }
  return { metadata, spec: spec as unknown as ServiceAccountSpecInput };
}

function serviceAccountResource(account: ServiceAccountRecord, namespace: string) {
  return {
    apiVersion,
    kind: "ServiceAccount",
    metadata: {
      name: account.uid,
      uid: account.uid,
      namespace,
      resourceVersion: account.resourceVersion,
      generation: account.generation,
      creationTimestamp: account.createdAt,
      labels: account.labels,
      annotations: account.annotations,
    },
    spec: {
      title: account.name,
      disabled: account.disabled,
      plugin: "",
      role: account.organizationRole,
    },
  };
}

function metadataStringMap(metadata: Record<string, unknown>, field: string): Record<string, string> {
  const value = metadata[field];
  if (value === undefined) {
    return {};
  }
  const map = asRecord(value);
  if (!map || Object.entries(map).some(([, entry]) => typeof entry !== "string")) {
    throw new TypeError(`${field} must be an object with string values`);
  }
  return map as Record<string, string>;
}

function canManage(identity: AuthenticatedIdentity, organizationId: number): boolean {
  return identity.user.serverAdmin || (
    identity.user.organizationId === organizationId && identity.user.organizationRole === "Admin"
  );
}

async function namespaceContext(
  request: FastifyRequest<{ Params: ServiceAccountParams }>,
  reply: FastifyReply,
  authentication: AuthenticationService,
  users: UserStore,
  config: GrafanaConfig,
): Promise<{ identity: AuthenticatedIdentity; organizationId: number } | null> {
  const identity = await authentication.authenticate(request.headers.authorization, sessionToken(request, config));
  if (!identity) {
    unauthorized(reply, config.auth.basicAuthEnabled);
    return null;
  }
  const namespace = request.params.namespace ?? "";
  const organizationId = organizationIdFromNamespace(namespace);
  if (organizationId === null || !users.hasOrganization(organizationId)) {
    status(reply, 404, "NotFound", `Organization namespace ${namespace} was not found`);
    return null;
  }
  if (organizationId !== identity.user.organizationId && !identity.user.serverAdmin) {
    forbidden(reply);
    return null;
  }
  if (!canManage(identity, organizationId)) {
    forbidden(reply);
    return null;
  }
  return { identity, organizationId };
}

function parseInteger(value: string | undefined, fallback: number, field: string, min = 0): number {
  if (value === undefined) {
    return fallback;
  }
  if (!/^\d+$/.test(value)) {
    throw new TypeError(`${field} must be a non-negative integer`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min) {
    throw new TypeError(`${field} must be a safe integer`);
  }
  return parsed;
}

function selectorExpressions(selector: string, label: string): string[] {
  const result: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < selector.length; index += 1) {
    const character = selector[index];
    if (character === "(") {
      depth += 1;
    } else if (character === ")") {
      depth -= 1;
      if (depth < 0) {
        throw new TypeError(`${label} selector expression is invalid`);
      }
    } else if (character === "," && depth === 0) {
      result.push(selector.slice(start, index).trim());
      start = index + 1;
    }
  }
  if (depth !== 0) {
    throw new TypeError(`${label} selector expression is invalid`);
  }
  result.push(selector.slice(start).trim());
  if (result.some((expression) => !expression)) {
    throw new TypeError(`${label} selector expression is invalid`);
  }
  return result;
}

function filterByLabelSelector(labels: Record<string, string>, selector: string | undefined): boolean {
  if (!selector?.trim()) {
    return true;
  }
  return selectorExpressions(selector, "label").every((expression) => {
    const setMatch = /^([^\s!=]+)\s+(in|notin)\s*\(([^()]*)\)$/i.exec(expression);
    if (setMatch) {
      const values = setMatch[3]!.split(",").map((value) => value.trim());
      if (values.some((value) => !value)) {
        throw new TypeError("labelSelector expression is invalid");
      }
      const included = Object.hasOwn(labels, setMatch[1]!) && values.includes(labels[setMatch[1]!]!);
      return setMatch[2]!.toLowerCase() === "in" ? included : !included;
    }
    const absent = /^!([^\s!=()]+)$/.exec(expression);
    if (absent) {
      return !Object.hasOwn(labels, absent[1]!);
    }
    const pair = /^([^\s!=()]+)\s*(==|!=|=)\s*([^()]*)$/.exec(expression);
    if (pair) {
      const hasLabel = Object.hasOwn(labels, pair[1]!);
      const matches = hasLabel && labels[pair[1]!] === pair[3]!.trim();
      return pair[2] === "!=" ? !matches : matches;
    }
    if (!/^[^\s!=()]+$/.test(expression)) {
      throw new TypeError("labelSelector expression is invalid");
    }
    return Object.hasOwn(labels, expression);
  });
}

function validateLabelSelector(selector: string | undefined): void {
  if (!selector?.trim()) {
    return;
  }
  for (const expression of selectorExpressions(selector, "label")) {
    const setMatch = /^([^\s!=]+)\s+(in|notin)\s*\(([^()]*)\)$/i.exec(expression);
    if (setMatch) {
      if (setMatch[3]!.split(",").some((value) => !value.trim())) {
        throw new TypeError("labelSelector expression is invalid");
      }
      continue;
    }
    if (/^![^\s!=()]+$/.test(expression) || /^[^\s!=()]+$/.test(expression) ||
        /^[^\s!=()]+\s*(==|!=|=)\s*[^()]*$/.test(expression)) {
      continue;
    }
    throw new TypeError("labelSelector expression is invalid");
  }
}

function filterByFieldSelector(account: ServiceAccountRecord, namespace: string, selector: string | undefined): boolean {
  if (!selector?.trim()) {
    return true;
  }
  return selectorExpressions(selector, "field").every((expression) => {
    const match = /^([^\s!=]+)\s*(==|!=|=)\s*(.*)$/.exec(expression);
    if (!match) {
      throw new TypeError("fieldSelector expression is invalid");
    }
    const field = match[1]!;
    const operator = match[2]!;
    const expected = match[3]!;
    const actual: Record<string, string> = {
      "metadata.name": account.uid,
      "metadata.namespace": namespace,
      "spec.title": account.name,
      "spec.role": account.organizationRole,
      "spec.disabled": String(account.disabled),
      "spec.plugin": "",
    };
    if (!Object.hasOwn(actual, field)) {
      throw new TypeError(`fieldSelector field ${field} is not supported`);
    }
    return operator === "!=" ? actual[field] !== expected : actual[field] === expected;
  });
}

function validateFieldSelector(selector: string | undefined): void {
  if (!selector?.trim()) {
    return;
  }
  const supported = new Set(["metadata.name", "metadata.namespace", "spec.title", "spec.role", "spec.disabled", "spec.plugin"]);
  for (const expression of selectorExpressions(selector, "field")) {
    const match = /^([^\s!=]+)\s*(==|!=|=)\s*(.*)$/.exec(expression);
    if (!match) {
      throw new TypeError("fieldSelector expression is invalid");
    }
    if (!supported.has(match[1]!)) {
      throw new TypeError(`fieldSelector field ${match[1]} is not supported`);
    }
  }
}

function matchesSearchLabelSelector(labels: Record<string, string>, value: unknown): boolean {
  if (value === undefined) {
    return true;
  }
  const selector = asRecord(value);
  if (!selector) {
    throw new ServiceAccountStoreError(400, "BadRequest", "labelSelector must be an object");
  }
  if (selector.matchLabels !== undefined) {
    const matchLabels = asRecord(selector.matchLabels);
    if (!matchLabels || Object.values(matchLabels).some((entry) => typeof entry !== "string")) {
      throw new ServiceAccountStoreError(400, "BadRequest", "labelSelector.matchLabels must be a string map");
    }
    if (!Object.entries(matchLabels).every(([key, expected]) => labels[key] === expected)) {
      return false;
    }
  }
  if (selector.matchExpressions !== undefined) {
    if (!Array.isArray(selector.matchExpressions)) {
      throw new ServiceAccountStoreError(400, "BadRequest", "labelSelector.matchExpressions must be an array");
    }
    for (const rawExpression of selector.matchExpressions) {
      const expression = asRecord(rawExpression);
      if (!expression || typeof expression.key !== "string" || typeof expression.operator !== "string") {
        throw new ServiceAccountStoreError(400, "BadRequest", "labelSelector.matchExpressions entries require a key and operator");
      }
      const values = expression.values === undefined ? [] : expression.values;
      if (!Array.isArray(values) || values.some((entry) => typeof entry !== "string")) {
        throw new ServiceAccountStoreError(400, "BadRequest", "labelSelector.matchExpressions.values must be a string array");
      }
      const present = Object.hasOwn(labels, expression.key);
      const current = labels[expression.key];
      let matches: boolean;
      if ((expression.operator === "In" || expression.operator === "NotIn") && values.length > 0) {
        const included = present && (values as string[]).includes(current!);
        matches = expression.operator === "In" ? included : !included;
      } else if ((expression.operator === "Exists" || expression.operator === "DoesNotExist") && values.length === 0) {
        matches = expression.operator === "Exists" ? present : !present;
      } else {
        throw new ServiceAccountStoreError(400, "BadRequest", "labelSelector.matchExpressions uses an unsupported operator or values");
      }
      if (!matches) {
        return false;
      }
    }
  }
  return true;
}

interface ContinueToken {
  namespace: string;
  version: string;
  name: string;
  labelSelector: string;
  fieldSelector: string;
  limit: number;
}

function encodeContinue(token: ContinueToken): string {
  return Buffer.from(JSON.stringify(token), "utf8").toString("base64url");
}

function decodeContinue(
  value: string | undefined,
  expected: Omit<ContinueToken, "name" | "version">,
  version: string,
): string | undefined {
  if (!value) {
    return undefined;
  }
  try {
    const token = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as ContinueToken;
    if (token.namespace !== expected.namespace || token.labelSelector !== expected.labelSelector ||
        token.fieldSelector !== expected.fieldSelector || token.limit !== expected.limit || typeof token.name !== "string") {
      throw new Error("continue scope changed");
    }
    if (token.version !== version) {
      throw new ServiceAccountStoreError(410, "Expired", "The service-account list changed while it was being paginated. Restart the list request.");
    }
    return token.name;
  } catch (error) {
    if (error instanceof ServiceAccountStoreError) {
      throw error;
    }
    throw new ServiceAccountStoreError(400, "BadRequest", "The continue token is invalid or expired");
  }
}

function serviceAccountName(metadata: Record<string, unknown>): string {
  if (typeof metadata.name === "string" && metadata.name.trim()) {
    const name = metadata.name.trim();
    if (/^\d+$/.test(name)) {
      throw new TypeError("metadata.name must not be numeric");
    }
    return name;
  }
  if (typeof metadata.generateName === "string" && metadata.generateName.trim()) {
    const name = `${metadata.generateName.trim()}${randomBytes(5).toString("hex")}`;
    if (/^\d+$/.test(name)) {
      throw new TypeError("metadata.generateName must produce a non-numeric name");
    }
    return name;
  }
  throw new TypeError("metadata.name or metadata.generateName is required");
}

function tokenName(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9._-]{1,190}$/.test(value)) {
    throw new TypeError("tokenName may contain up to 190 letters, numbers, dots, underscores, or hyphens");
  }
  return value;
}

function tokenResponse(token: ServiceAccountToken) {
  const created = Math.floor(Date.parse(token.createdAt) / 1_000);
  return {
    title: token.name,
    revoked: false,
    expires: token.expiration === null ? 0 : Math.floor(Date.parse(token.expiration) / 1_000),
    created,
    updated: created,
    lastUsed: 0,
  };
}

function registerIamServiceAccountRoutes(
  app: FastifyInstance,
  store: ServiceAccountStore,
  users: UserStore,
  authentication: AuthenticationService,
  config: GrafanaConfig,
): void {
  const collectionPath = `/apis/${apiVersion}/namespaces/:namespace/serviceaccounts`;
  const itemPath = `${collectionPath}/:name`;

  app.get<{ Params: ServiceAccountParams; Querystring: ServiceAccountQuery }>(collectionPath, async (request, reply) => {
    const context = await namespaceContext(request, reply, authentication, users, config);
    if (!context) {
      return reply;
    }
    try {
      const limit = parseInteger(request.query.limit, 0, "limit");
      const namespace = request.params.namespace ?? "";
      const version = store.latestResourceVersion(context.organizationId);
      const selectors = {
        namespace,
        labelSelector: request.query.labelSelector ?? "",
        fieldSelector: request.query.fieldSelector ?? "",
        limit,
      };
      const lastName = decodeContinue(request.query.continue, selectors, version);
      validateLabelSelector(request.query.labelSelector);
      validateFieldSelector(request.query.fieldSelector);
      const all = store.list(context.organizationId, { perPage: 1_000_000, page: 1 }).serviceAccounts
        .sort((left, right) => left.uid.localeCompare(right.uid))
        .filter((account) => filterByLabelSelector(account.labels, request.query.labelSelector) &&
          filterByFieldSelector(account, namespace, request.query.fieldSelector));
      const remaining = lastName ? all.filter((account) => account.uid > lastName) : all;
      const items = limit > 0 ? remaining.slice(0, limit) : remaining;
      const hasMore = limit > 0 && remaining.length > items.length;
      const nextName = hasMore ? items.at(-1)?.uid : undefined;
      return reply.send({
        apiVersion,
        kind: "ServiceAccountList",
        metadata: {
          resourceVersion: version,
          ...(nextName ? { continue: encodeContinue({ ...selectors, version, name: nextName }) } : {}),
        },
        items: items.map((account) => serviceAccountResource(account, namespace)),
      });
    } catch (error) {
      return accountError(reply, error);
    }
  });

  app.post<{ Params: ServiceAccountParams; Body: Record<string, unknown> }>(collectionPath, async (request, reply) => {
    const context = await namespaceContext(request, reply, authentication, users, config);
    if (!context) {
      return reply;
    }
    try {
      const { metadata, spec } = requireResourceBody(request.body);
      if (spec.plugin) {
        return status(reply, 403, "Forbidden", "Plugin-backed service accounts require an access-policy identity");
      }
      const account = store.create(context.organizationId, spec.title, spec.role, spec.disabled, serviceAccountName(metadata), {
        labels: metadataStringMap(metadata, "labels"),
        annotations: metadataStringMap(metadata, "annotations"),
      });
      return reply.code(201).send(serviceAccountResource(account, request.params.namespace ?? ""));
    } catch (error) {
      return accountError(reply, error);
    }
  });

  app.post<{ Params: ServiceAccountParams; Body: Record<string, unknown> }>(`${collectionPath}/search`, async (request, reply) => {
    const context = await namespaceContext(request, reply, authentication, users, config);
    if (!context) {
      return reply;
    }
    try {
      const query = requestBody(request.body);
      const where = asRecord(query.where);
      let textQuery = "";
      const filters: Array<(account: ServiceAccountRecord) => boolean> = [];
      const readWhere = (node: Record<string, unknown>) => {
        if (node.text !== undefined) {
          const text = asRecord(node.text);
          if (!text || typeof text.value !== "string") {
            throw new ServiceAccountStoreError(422, "Invalid", "where.text.value must be a string", { field: "where.text.value" });
          }
          textQuery = text.value.trim();
          return;
        }
        if (node.filter !== undefined) {
          const filter = asRecord(node.filter);
          if (!filter || typeof filter.field !== "string" || !Array.isArray(filter.values) ||
              filter.values.some((value) => typeof value !== "string") ||
              (filter.operator !== "In" && filter.operator !== "NotIn")) {
            throw new ServiceAccountStoreError(422, "Invalid", "where.filter must use a string field, values, and In or NotIn");
          }
          const field = filter.field;
          const values = filter.values as string[];
          const include = filter.operator === "In";
          if (!["title", "role", "disabled", "plugin"].includes(field)) {
            throw new ServiceAccountStoreError(422, "Invalid", `Search field ${field} is not supported`, { field });
          }
          filters.push((account) => {
            const value = field === "title" ? account.name : field === "role" ? account.organizationRole :
              field === "disabled" ? String(account.disabled) : "";
            return include ? values.includes(value) : !values.includes(value);
          });
          return;
        }
        if (Array.isArray(node.and)) {
          for (const child of node.and) {
            const childRecord = asRecord(child);
            if (!childRecord) {
              throw new ServiceAccountStoreError(422, "Invalid", "where.and entries must be objects");
            }
            readWhere(childRecord);
          }
          return;
        }
        throw new ServiceAccountStoreError(422, "Invalid", "The service-account search predicate is not supported", { field: "where" });
      };
      if (where) {
        readWhere(where);
      }
      matchesSearchLabelSelector({}, query.labelSelector);
      let accounts = store.list(context.organizationId, { perPage: 1_000_000, page: 1 }).serviceAccounts;
      accounts = accounts.filter((account) => matchesSearchLabelSelector(account.labels, query.labelSelector));
      if (textQuery) {
        const normalized = textQuery.toLowerCase();
        accounts = accounts.filter((account) => account.name.toLowerCase().includes(normalized));
      }
      accounts = accounts.filter((account) => filters.every((filter) => filter(account)));
      const limit = parseInteger(query.limit === undefined ? undefined : String(query.limit), 30, "limit");
      const pageSize = limit || 30;
      const selectedFields = query.fields === undefined ? ["title", "role", "disabled"] : query.fields;
      if (!Array.isArray(selectedFields) || selectedFields.some((field) => typeof field !== "string")) {
        throw new ServiceAccountStoreError(400, "BadRequest", "fields must be an array of strings");
      }
      const sorts = query.sort === undefined ? [] : query.sort;
      if (!Array.isArray(sorts) || sorts.some((sort) => !asRecord(sort))) {
        throw new ServiceAccountStoreError(400, "BadRequest", "sort must be an array of sort fields");
      }
      for (const rawSort of sorts) {
        const sort = asRecord(rawSort)!;
        if (typeof sort.field !== "string" || !["title", "role", "disabled", "login"].includes(sort.field) ||
            (sort.direction !== undefined && sort.direction !== "asc" && sort.direction !== "desc")) {
          throw new ServiceAccountStoreError(400, "BadRequest", "sort contains an unsupported field or direction");
        }
      }
      const fieldsFor = (account: ServiceAccountRecord) => {
        const fields: Record<string, unknown> = {};
        for (const field of selectedFields as string[]) {
          if (field === "title") {
            fields[field] = account.name;
          } else if (field === "role") {
            fields[field] = account.organizationRole;
          } else if (field === "disabled") {
            fields[field] = account.disabled;
          } else if (field === "plugin") {
            fields[field] = "";
          } else if (field === "login") {
            fields[field] = account.login;
          } else {
            throw new ServiceAccountStoreError(400, "BadRequest", `Search field ${field} is not supported`, { field });
          }
        }
        return fields;
      };
      const fingerprintSource = { ...query };
      delete fingerprintSource.continue;
      const fingerprint = createHash("sha256").update(JSON.stringify(fingerprintSource)).digest("hex");
      const version = store.latestResourceVersion(context.organizationId);
      let offset = 0;
      if (query.continue !== undefined) {
        if (typeof query.continue !== "string") {
          throw new ServiceAccountStoreError(400, "BadRequest", "continue must be a string");
        }
        try {
          const token = JSON.parse(Buffer.from(query.continue, "base64url").toString("utf8")) as {
            fingerprint?: unknown;
            offset?: unknown;
            version?: unknown;
          };
          if (token.fingerprint !== fingerprint || typeof token.offset !== "number" || !Number.isSafeInteger(token.offset) || token.offset < 0) {
            throw new ServiceAccountStoreError(400, "BadRequest", "The search continue token is invalid");
          }
          if (token.version !== version) {
            throw new ServiceAccountStoreError(410, "Expired", "The service-account search changed while it was being paginated. Restart the search.");
          }
          offset = token.offset;
        } catch (error) {
          if (error instanceof ServiceAccountStoreError) {
            throw error;
          }
          throw new ServiceAccountStoreError(400, "BadRequest", "The search continue token is invalid");
        }
      }
      accounts.sort((left, right) => {
        for (const rawSort of sorts) {
          const sort = asRecord(rawSort)!;
          const direction = sort.direction === "desc" ? -1 : 1;
          const comparison = sort.field === "disabled"
            ? Number(left.disabled) - Number(right.disabled)
            : String(sort.field === "role" ? left.organizationRole : sort.field === "login" ? left.login : left.name).localeCompare(
              String(sort.field === "role" ? right.organizationRole : sort.field === "login" ? right.login : right.name),
              undefined,
              { sensitivity: "base" },
            );
          if (comparison !== 0) {
            return comparison * direction;
          }
        }
        return left.uid.localeCompare(right.uid);
      });
      const page = accounts.slice(offset, offset + pageSize);
      const items = page.map((account) => ({
        resource: { group: "iam.grafana.app", resource: "serviceaccounts", kind: "ServiceAccount", name: account.uid },
        fields: fieldsFor(account),
        ...(textQuery ? { score: 1 } : {}),
      }));
      return reply.send({
        apiVersion: "search.grafana.app/v0alpha1",
        kind: "SearchResults",
        metadata: {
          totalHits: accounts.length,
          totalHitsRelation: "eq",
          ...(offset + items.length < accounts.length ? {
            continue: Buffer.from(JSON.stringify({ fingerprint, offset: offset + items.length, version }), "utf8").toString("base64url"),
          } : {}),
        },
        items,
        ...(Array.isArray(query.facets) && query.facets.length > 0 ? { facets: {} } : {}),
      });
    } catch (error) {
      return accountError(reply, error);
    }
  });

  app.get<{ Params: ServiceAccountParams }>(itemPath, async (request, reply) => {
    const context = await namespaceContext(request, reply, authentication, users, config);
    if (!context) {
      return reply;
    }
    const account = store.getByUid(request.params.name ?? "", context.organizationId);
    if (!account) {
      return status(reply, 404, "NotFound", `Service account ${request.params.name} was not found`);
    }
    return reply.send(serviceAccountResource(account, request.params.namespace ?? ""));
  });

  app.put<{ Params: ServiceAccountParams; Body: Record<string, unknown> }>(itemPath, async (request, reply) => {
    const context = await namespaceContext(request, reply, authentication, users, config);
    if (!context) {
      return reply;
    }
    try {
      const { metadata, spec } = requireResourceBody(request.body);
      if (metadata.name !== undefined && metadata.name !== request.params.name) {
        throw new TypeError("metadata.name must match the service-account path");
      }
      if (spec.plugin) {
        throw new TypeError("plugin of a service account cannot be changed");
      }
      const existing = store.getByUid(request.params.name ?? "", context.organizationId);
      if (!existing) {
        return status(reply, 404, "NotFound", `Service account ${request.params.name} was not found`);
      }
      const resourceVersion = metadata.resourceVersion;
      if (resourceVersion !== undefined && typeof resourceVersion !== "string") {
        throw new TypeError("metadata.resourceVersion must be a string");
      }
      const account = store.update(existing.id, context.organizationId, {
        name: spec.title,
        role: spec.role,
        disabled: spec.disabled,
        labels: metadataStringMap(metadata, "labels"),
        annotations: metadataStringMap(metadata, "annotations"),
      }, typeof resourceVersion === "string" ? resourceVersion : undefined);
      return reply.send(serviceAccountResource(account, request.params.namespace ?? ""));
    } catch (error) {
      return accountError(reply, error);
    }
  });

  app.patch<{ Params: ServiceAccountParams; Body: Record<string, unknown> }>(itemPath, async (request, reply) => {
    const context = await namespaceContext(request, reply, authentication, users, config);
    if (!context) {
      return reply;
    }
    try {
      const existing = store.getByUid(request.params.name ?? "", context.organizationId);
      if (!existing) {
        return status(reply, 404, "NotFound", `Service account ${request.params.name} was not found`);
      }
      const patch = requestBody(request.body);
      const merged = mergePatch(serviceAccountResource(existing, request.params.namespace ?? ""), patch);
      const { metadata, spec } = requireResourceBody(merged);
      if (metadata.name !== request.params.name) {
        throw new TypeError("metadata.name must match the service-account path");
      }
      if (spec.plugin) {
        throw new TypeError("plugin of a service account cannot be changed");
      }
      const resourceVersion = metadata.resourceVersion;
      if (resourceVersion !== undefined && typeof resourceVersion !== "string") {
        throw new TypeError("metadata.resourceVersion must be a string");
      }
      const account = store.update(existing.id, context.organizationId, {
        name: spec.title,
        role: spec.role,
        disabled: spec.disabled,
        labels: metadataStringMap(metadata, "labels"),
        annotations: metadataStringMap(metadata, "annotations"),
      }, typeof resourceVersion === "string" ? resourceVersion : undefined);
      return reply.send(serviceAccountResource(account, request.params.namespace ?? ""));
    } catch (error) {
      return accountError(reply, error);
    }
  });

  app.delete<{ Params: ServiceAccountParams }>(itemPath, async (request, reply) => {
    const context = await namespaceContext(request, reply, authentication, users, config);
    if (!context) {
      return reply;
    }
    const name = request.params.name ?? "";
    const account = store.getByUid(name, context.organizationId);
    if (!account) {
      return status(reply, 404, "NotFound", `Service account ${name} was not found`);
    }
    store.delete(account.id, context.organizationId);
    return reply.send({
      kind: "Status",
      apiVersion: "v1",
      metadata: {},
      status: "Success",
      reason: "Deleted",
      code: 200,
      message: `ServiceAccount ${name} deleted`,
      details: { name, kind: "ServiceAccount" },
    });
  });

  app.get<{ Params: ServiceAccountParams; Querystring: { limit?: string; continue?: string } }>(`${itemPath}/tokens`, async (request, reply) => {
    const context = await namespaceContext(request, reply, authentication, users, config);
    if (!context) {
      return reply;
    }
    try {
      const account = store.getByUid(request.params.name ?? "", context.organizationId);
      if (!account) {
        return status(reply, 404, "NotFound", `Service account ${request.params.name} was not found`);
      }
      const limit = parseInteger(request.query.limit, 0, "limit");
      const tokens = store.listTokens(account.id, context.organizationId).sort((left, right) => left.name.localeCompare(right.name));
      const snapshot = createHash("sha256").update(JSON.stringify(tokens.map((token) => [token.name, token.createdAt, token.expiration]))).digest("hex");
      let lastName: string | undefined;
      if (request.query.continue) {
        try {
          const continuation = JSON.parse(Buffer.from(request.query.continue, "base64url").toString("utf8")) as {
            account?: unknown;
            snapshot?: unknown;
            limit?: unknown;
            name?: unknown;
          };
          if (continuation.account !== account.uid || continuation.limit !== limit || typeof continuation.name !== "string") {
            throw new Error("continue scope changed");
          }
          if (continuation.snapshot !== snapshot) {
            throw new ServiceAccountStoreError(410, "Expired", "The service-account token list changed while it was being paginated.");
          }
          lastName = continuation.name;
        } catch (error) {
          if (error instanceof ServiceAccountStoreError) {
            throw error;
          }
          throw new ServiceAccountStoreError(400, "BadRequest", "The continue token is invalid or expired");
        }
      }
      const remaining = lastName ? tokens.filter((token) => token.name > lastName!) : tokens;
      const page = limit > 0 ? remaining.slice(0, limit) : remaining;
      const hasMore = limit > 0 && remaining.length > page.length;
      const nextName = hasMore ? page.at(-1)?.name : undefined;
      return reply.send({
        apiVersion,
        kind: "ListServiceAccountTokensResponse",
        items: page.map(tokenResponse),
        continue: nextName ? Buffer.from(JSON.stringify({ account: account.uid, snapshot, limit, name: nextName }), "utf8").toString("base64url") : "",
      });
    } catch (error) {
      return accountError(reply, error);
    }
  });

  app.post<{ Params: ServiceAccountParams; Body: Record<string, unknown> }>(`${itemPath}/tokens`, async (request, reply) => {
    const context = await namespaceContext(request, reply, authentication, users, config);
    if (!context) {
      return reply;
    }
    try {
      const account = store.getByUid(request.params.name ?? "", context.organizationId);
      if (!account) {
        return status(reply, 404, "NotFound", `Service account ${request.params.name} was not found`);
      }
      const body = requestBody(request.body);
      const name = tokenName(body.tokenName);
      const expiration = body.expiresInSeconds ?? 0;
      if (typeof expiration !== "number" || !Number.isSafeInteger(expiration) || expiration < 0 || expiration > 157_680_000) {
        throw new TypeError("expiresInSeconds must be a non-negative integer no greater than five years");
      }
      const now = Date.now();
      const created = store.createToken(account.id, context.organizationId, name, expiration, now);
      return reply.code(201).send({
        apiVersion,
        kind: "CreateServiceAccountTokenResponse",
        token: created.key,
        serviceAccountTokenName: created.name,
        expires: expiration === 0 ? 0 : Math.floor(now / 1_000) + expiration,
      });
    } catch (error) {
      return accountError(reply, error);
    }
  });

  app.get<{ Params: ServiceAccountParams }>(`${itemPath}/tokens/:tokenName`, async (request, reply) => {
    const context = await namespaceContext(request, reply, authentication, users, config);
    if (!context) {
      return reply;
    }
    try {
      const account = store.getByUid(request.params.name ?? "", context.organizationId);
      if (!account) {
        return status(reply, 404, "NotFound", `Service account ${request.params.name} was not found`);
      }
      const token = store.getTokenByName(account.id, context.organizationId, request.params.tokenName ?? "");
      if (!token) {
        return status(reply, 404, "NotFound", `Service account token ${request.params.tokenName} was not found`);
      }
      return reply.send({ apiVersion, kind: "GetServiceAccountTokenResponse", body: tokenResponse(token) });
    } catch (error) {
      return accountError(reply, error);
    }
  });

  app.delete<{ Params: ServiceAccountParams }>(`${itemPath}/tokens/:tokenName`, async (request, reply) => {
    const context = await namespaceContext(request, reply, authentication, users, config);
    if (!context) {
      return reply;
    }
    const account = store.getByUid(request.params.name ?? "", context.organizationId);
    if (!account) {
      return status(reply, 404, "NotFound", `Service account ${request.params.name} was not found`);
    }
    const name = request.params.tokenName ?? "";
    if (!store.deleteTokenByName(account.id, context.organizationId, name)) {
      return status(reply, 404, "NotFound", `Service account token ${name} was not found`);
    }
    return reply.send({ apiVersion, kind: "DeleteServiceAccountTokenResponse", message: `token ${JSON.stringify(name)} deleted` });
  });
}

export function registerServiceAccountResourceRoutes(
  app: FastifyInstance,
  users: UserStore,
  store: ServiceAccountStore,
  authentication: AuthenticationService,
  config: GrafanaConfig,
): void {
  registerIamServiceAccountRoutes(app, store, users, authentication, config);
}
