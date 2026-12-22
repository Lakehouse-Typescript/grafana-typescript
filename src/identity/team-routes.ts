import { createHash } from "node:crypto";

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import type { GrafanaConfig } from "../config.js";
import { mergePatch } from "../resources/resource-store.js";
import { AuthenticationService, type AuthenticatedIdentity } from "./authentication.js";
import type { ServiceAccountStore } from "./service-account-store.js";
import { TeamStore, TeamStoreError, type TeamPermission, type TeamRecord, type TeamResourceInput } from "./team-store.js";
import type { UserStore } from "./user-store.js";

const iamVersion = "iam.grafana.app/v0alpha1";

interface TeamParams {
  id?: string;
  teamId?: string;
  userId?: string;
  namespace?: string;
  name?: string;
  userUid?: string;
}

interface TeamQuery {
  name?: string;
  query?: string;
  perpage?: string;
  page?: string;
  sort?: string;
  limit?: string;
  continue?: string;
  labelSelector?: string;
  fieldSelector?: string;
  title?: string;
  uid?: string | string[];
  teamId?: string | string[];
  member?: string;
  membercount?: string;
  offset?: string;
  groupId?: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function sessionToken(request: FastifyRequest, config: GrafanaConfig): string | undefined {
  const token = request.cookies?.[config.auth.loginCookieName];
  return token || undefined;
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

function forbidden(reply: FastifyReply) {
  return reply.code(403).send({
    kind: "Status",
    apiVersion: "v1",
    metadata: {},
    status: "Failure",
    reason: "Forbidden",
    code: 403,
    message: "The authenticated user does not have access to this team",
  });
}

function teamError(reply: FastifyReply, error: unknown, resourceApi = false) {
  if (error instanceof TeamStoreError) {
    if (!resourceApi) {
      return reply.code(error.statusCode).send({
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      });
    }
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
  if (error instanceof TypeError) {
    return reply.code(400).send(resourceApi
      ? { kind: "Status", apiVersion: "v1", metadata: {}, status: "Failure", reason: "Invalid", code: 400, message: error.message }
      : { message: error.message });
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

function legacyTeam(team: TeamRecord, includeMemberCount = false) {
  return {
    id: team.id,
    orgId: team.organizationId,
    name: team.title,
    email: team.email,
    uid: team.uid,
    avatarUrl: `/avatar/${createHash("md5").update(team.title.trim().toLowerCase()).digest("hex")}`,
    ...(includeMemberCount ? { memberCount: team.members.length } : {}),
  };
}

function legacyMember(team: TeamRecord, member: TeamRecord["members"][number]) {
  return {
    orgId: team.organizationId,
    teamId: team.id,
    userId: member.userId,
    email: member.email,
    login: member.login,
    avatarUrl: `/avatar/${createHash("md5").update(member.email.trim().toLowerCase()).digest("hex")}`,
  };
}

function legacyTeamGroup(team: TeamRecord, groupId: string) {
  return { orgId: team.organizationId, teamId: team.id, groupId };
}

function teamResource(team: TeamRecord, namespace: string) {
  return {
    apiVersion: iamVersion,
    kind: "Team",
    metadata: {
      name: team.uid,
      namespace,
      uid: team.resourceUid,
      resourceVersion: team.resourceVersion,
      generation: team.generation,
      creationTimestamp: team.createdAt,
      labels: team.labels,
      annotations: team.annotations,
    },
    spec: {
      title: team.title,
      email: team.email,
      provisioned: team.provisioned,
      externalUID: team.externalUid,
      members: team.members.map((member) => ({
        kind: "user",
        name: member.uid,
        permission: member.permission,
        external: member.external,
      })),
      externalGroups: team.externalGroups,
    },
  };
}

function requireResourceBody(value: unknown): { metadata: Record<string, unknown>; spec: TeamResourceInput } {
  const body = requestBody(value);
  const metadata = asRecord(body.metadata);
  const spec = asRecord(body.spec);
  if (!metadata || !spec) {
    throw new TypeError("metadata and spec are required");
  }
  if (typeof spec.title !== "string" || typeof spec.email !== "string" || typeof spec.provisioned !== "boolean" ||
      typeof spec.externalUID !== "string" || !Array.isArray(spec.members)) {
    throw new TypeError("spec.title, spec.email, spec.provisioned, spec.externalUID, and spec.members are required");
  }
  return { metadata, spec: spec as unknown as TeamResourceInput };
}

function teamDeleteStatus(team: TeamRecord) {
  return {
    kind: "Status",
    apiVersion: "v1",
    metadata: {},
    status: "Success",
    reason: "Deleted",
    code: 200,
    message: `Team ${team.uid} deleted`,
    details: { name: team.uid, kind: "Team" },
  };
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

function parseTeamPermission(value: unknown, field = "permission"): TeamPermission {
  if (value === undefined || value === "member") {
    return "member";
  }
  if (value === "admin") {
    return "admin";
  }
  throw new TypeError(`${field} must be admin or member`);
}

function requireStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new TypeError(`${field} must be an array of strings`);
  }
  return value as string[];
}

function canManage(identity: AuthenticatedIdentity, organizationId: number): boolean {
  return identity.user.serverAdmin || (
    identity.user.organizationId === organizationId && identity.user.organizationRole === "Admin"
  );
}

function canRead(identity: AuthenticatedIdentity, team: TeamRecord, store: TeamStore): boolean {
  return canManage(identity, team.organizationId) || (
    identity.method !== "service-account" &&
    identity.user.organizationId === team.organizationId && store.hasMember(team.id, identity.user.id)
  );
}

async function identityForNamespace(
  request: FastifyRequest<{ Params: TeamParams }>,
  reply: FastifyReply,
  authentication: AuthenticationService,
  users: UserStore,
  config: GrafanaConfig,
): Promise<{ identity: AuthenticatedIdentity; organizationId: number } | null> {
  const identity = await authentication.authenticate(
    request.headers.authorization,
    sessionToken(request, config),
  );
  if (!identity) {
    unauthorized(reply, config.auth.basicAuthEnabled);
    return null;
  }
  const namespace = request.params.namespace ?? "";
  const organizationId = organizationIdFromNamespace(namespace);
  if (!organizationId || !users.hasOrganization(organizationId)) {
    reply.code(404).send({
      kind: "Status",
      apiVersion: "v1",
      metadata: {},
      status: "Failure",
      reason: "NotFound",
      code: 404,
      message: `Organization namespace ${namespace} was not found`,
    });
    return null;
  }
  if (organizationId !== identity.user.organizationId && !identity.user.serverAdmin) {
    forbidden(reply);
    return null;
  }
  return { identity, organizationId };
}

function filterByLabelSelector(team: TeamRecord, selector: string | undefined): boolean {
  if (!selector?.trim()) {
    return true;
  }
  return selector.split(",").every((expression) => {
    const item = expression.trim();
    if (!item) {
      throw new TypeError("labelSelector contains an empty expression");
    }
    const present = /^!([^\s=]+)$/.exec(item);
    if (present) {
      return !Object.hasOwn(team.labels, present[1]!);
    }
    const pair = /^([^\s!=]+)\s*(==|!=|=)\s*(.*)$/.exec(item);
    if (pair) {
      const [, key, operator, value] = pair;
      return operator === "!=" ? team.labels[key!] !== value : team.labels[key!] === value;
    }
    if (/\s/.test(item)) {
      throw new TypeError("labelSelector expression is invalid");
    }
    return Object.hasOwn(team.labels, item);
  });
}

function filterByFieldSelector(team: TeamRecord, namespace: string, selector: string | undefined): boolean {
  if (!selector?.trim()) {
    return true;
  }
  return selector.split(",").every((expression) => {
    const equals = expression.indexOf("=");
    if (equals < 1) {
      throw new TypeError("fieldSelector expression is invalid");
    }
    const field = expression.slice(0, equals).trim();
    const expected = expression.slice(equals + 1).trim();
    const actual: Record<string, string> = {
      "metadata.name": team.uid,
      "metadata.namespace": namespace,
      "spec.title": team.title,
      "spec.email": team.email,
    };
    if (!Object.hasOwn(actual, field)) {
      throw new TypeError(`fieldSelector field ${field} is not supported`);
    }
    return actual[field] === expected;
  });
}

interface TeamContinueToken {
  namespace: string;
  version: string;
  name: string;
  labelSelector: string;
  fieldSelector: string;
  limit: number;
}

function decodeTeamContinue(value: string | undefined, expected: Omit<TeamContinueToken, "name" | "version">, version: string) {
  if (!value) {
    return undefined;
  }
  try {
    const decoded = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as TeamContinueToken;
    if (decoded.namespace !== expected.namespace || decoded.labelSelector !== expected.labelSelector ||
        decoded.fieldSelector !== expected.fieldSelector || decoded.limit !== expected.limit || typeof decoded.name !== "string") {
      throw new Error("continue scope changed");
    }
    if (decoded.version !== version) {
      throw new TeamStoreError(410, "Expired", "The team list changed while it was being paginated. Restart the list request.");
    }
    return decoded.name;
  } catch (error) {
    if (error instanceof TeamStoreError) {
      throw error;
    }
    throw new TeamStoreError(400, "BadRequest", "The continue token is invalid or expired");
  }
}

function encodeTeamContinue(token: TeamContinueToken): string {
  return Buffer.from(JSON.stringify(token), "utf8").toString("base64url");
}

function registerLegacyTeamRoutes(
  app: FastifyInstance,
  store: TeamStore,
  users: UserStore,
  authentication: AuthenticationService,
  config: GrafanaConfig,
): void {
  app.get<{ Querystring: TeamQuery }>("/api/teams/search", async (request, reply) => {
    const identity = await authentication.authenticate(request.headers.authorization, sessionToken(request, config));
    if (!identity) {
      unauthorized(reply, config.auth.basicAuthEnabled);
      return reply;
    }
    const organizationId = identity.user.organizationId;
    try {
      const perPage = parseInteger(request.query.perpage, 1_000, "perpage");
      const page = parseInteger(request.query.page, 1, "page", 1);
      const exactName = request.query.name?.trim();
      const result = store.listTeams(organizationId, {
        ...(request.query.query !== undefined ? { query: request.query.query } : {}),
        ...(exactName ? { name: exactName } : {}),
        ...(request.query.sort !== undefined ? { sort: request.query.sort } : {}),
        ...(canManage(identity, organizationId) ? {} : { memberUserId: identity.user.id }),
        limit: perPage <= 0 ? 1_000 : perPage,
        offset: (page - 1) * (perPage <= 0 ? 1_000 : perPage),
      });
      if (exactName && result.teams.length === 0) {
        return reply.code(404).send({ message: `Team ${exactName} was not found` });
      }
      return reply.send({
        totalCount: result.totalCount,
        teams: result.teams.map((team) => legacyTeam(team, true)),
        page,
        perPage: perPage <= 0 ? 1_000 : perPage,
      });
    } catch (error) {
      return teamError(reply, error);
    }
  });

  app.get<{ Params: TeamParams }>("/api/teams/:id", async (request, reply) => {
    const identity = await authentication.authenticate(request.headers.authorization, sessionToken(request, config));
    if (!identity) {
      unauthorized(reply, config.auth.basicAuthEnabled);
      return reply;
    }
    const id = Number(request.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return reply.code(400).send({ message: "id must be a positive integer" });
    }
    const team = store.getTeamById(identity.user.organizationId, id);
    if (!team) {
      return reply.code(404).send({ message: `Team ${id} was not found` });
    }
    if (!canRead(identity, team, store)) {
      return reply.code(403).send({ message: "Access denied" });
    }
    return reply.send({
      id: team.id,
      orgId: team.organizationId,
      name: team.title,
      email: team.email,
      created: team.createdAt,
      updated: team.updatedAt,
    });
  });

  app.post<{ Body: Record<string, unknown> }>("/api/teams", async (request, reply) => {
    const identity = await authentication.authenticate(request.headers.authorization, sessionToken(request, config));
    if (!identity) {
      unauthorized(reply, config.auth.basicAuthEnabled);
      return reply;
    }
    if (!canManage(identity, identity.user.organizationId)) {
      return reply.code(403).send({ message: "Organization Admin access is required" });
    }
    try {
      const body = requestBody(request.body);
      if (typeof body.name !== "string" || !body.name.trim()) {
        throw new TypeError("name is required");
      }
      if (body.email !== undefined && typeof body.email !== "string") {
        throw new TypeError("email must be a string");
      }
      const team = store.createTeam(identity.user.organizationId, {
        title: body.name,
        email: typeof body.email === "string" ? body.email : "",
      });
      return reply.send({ message: "Team created", teamId: team.id, uid: team.uid });
    } catch (error) {
      return teamError(reply, error);
    }
  });

  app.put<{ Params: TeamParams; Body: Record<string, unknown> }>("/api/teams/:id", async (request, reply) => {
    const identity = await authentication.authenticate(request.headers.authorization, sessionToken(request, config));
    if (!identity) {
      unauthorized(reply, config.auth.basicAuthEnabled);
      return reply;
    }
    if (!canManage(identity, identity.user.organizationId)) {
      return reply.code(403).send({ message: "Organization Admin access is required" });
    }
    const id = Number(request.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return reply.code(400).send({ message: "id must be a positive integer" });
    }
    const existing = store.getTeamById(identity.user.organizationId, id);
    if (!existing) {
      return reply.code(404).send({ message: `Team ${id} was not found` });
    }
    try {
      const body = requestBody(request.body);
      if (typeof body.name !== "string" || !body.name.trim()) {
        throw new TypeError("name is required");
      }
      if (body.email !== undefined && typeof body.email !== "string") {
        throw new TypeError("email must be a string");
      }
      store.replaceTeam(identity.user.organizationId, existing.uid, {
        title: body.name,
        email: typeof body.email === "string" ? body.email : "",
        provisioned: existing.provisioned,
        externalUID: existing.externalUid,
        externalGroups: existing.externalGroups,
        members: existing.members.map((member) => ({
          kind: "user",
          name: member.uid,
          permission: member.permission,
          external: member.external,
        })),
      }, {
        name: existing.uid,
        resourceVersion: existing.resourceVersion,
        labels: existing.labels,
        annotations: existing.annotations,
      });
      return reply.send({ message: "Team updated" });
    } catch (error) {
      return teamError(reply, error);
    }
  });

  app.delete<{ Params: TeamParams }>("/api/teams/:id", async (request, reply) => {
    const identity = await authentication.authenticate(request.headers.authorization, sessionToken(request, config));
    if (!identity) {
      unauthorized(reply, config.auth.basicAuthEnabled);
      return reply;
    }
    if (!canManage(identity, identity.user.organizationId)) {
      return reply.code(403).send({ message: "Organization Admin access is required" });
    }
    const id = Number(request.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return reply.code(400).send({ message: "id must be a positive integer" });
    }
    try {
      store.deleteTeam(identity.user.organizationId, id);
      return reply.send({ message: "Team deleted" });
    } catch (error) {
      return teamError(reply, error);
    }
  });

  app.get<{ Params: TeamParams }>("/api/teams/:teamId/members", async (request, reply) => {
    const identity = await authentication.authenticate(request.headers.authorization, sessionToken(request, config));
    if (!identity) {
      unauthorized(reply, config.auth.basicAuthEnabled);
      return reply;
    }
    const id = Number(request.params.teamId);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return reply.code(400).send({ message: "teamId must be a positive integer" });
    }
    const team = store.getTeamById(identity.user.organizationId, id);
    if (!team) {
      return reply.code(404).send({ message: `Team ${id} was not found` });
    }
    if (!canRead(identity, team, store)) {
      return reply.code(403).send({ message: "Access denied" });
    }
    return reply.send(team.members.map((member) => legacyMember(team, member)));
  });

  app.post<{ Params: TeamParams; Body: Record<string, unknown> }>("/api/teams/:teamId/members", async (request, reply) => {
    const identity = await authentication.authenticate(request.headers.authorization, sessionToken(request, config));
    if (!identity) {
      unauthorized(reply, config.auth.basicAuthEnabled);
      return reply;
    }
    if (!canManage(identity, identity.user.organizationId)) {
      return reply.code(403).send({ message: "Organization Admin access is required" });
    }
    const id = Number(request.params.teamId);
    const team = Number.isSafeInteger(id) ? store.getTeamById(identity.user.organizationId, id) : null;
    if (!team) {
      return reply.code(404).send({ message: `Team ${request.params.teamId} was not found` });
    }
    try {
      const body = requestBody(request.body);
      if (typeof body.userId !== "number" || !Number.isSafeInteger(body.userId) || body.userId <= 0) {
        throw new TypeError("userId must be a positive integer");
      }
      store.addMember(identity.user.organizationId, team.uid, body.userId);
      return reply.send({ message: "Member added to team" });
    } catch (error) {
      return teamError(reply, error);
    }
  });

  app.delete<{ Params: TeamParams }>("/api/teams/:teamId/members/:userId", async (request, reply) => {
    const identity = await authentication.authenticate(request.headers.authorization, sessionToken(request, config));
    if (!identity) {
      unauthorized(reply, config.auth.basicAuthEnabled);
      return reply;
    }
    if (!canManage(identity, identity.user.organizationId)) {
      return reply.code(403).send({ message: "Organization Admin access is required" });
    }
    const teamId = Number(request.params.teamId);
    const userId = Number(request.params.userId);
    const team = Number.isSafeInteger(teamId) ? store.getTeamById(identity.user.organizationId, teamId) : null;
    if (!team) {
      return reply.code(404).send({ message: `Team ${request.params.teamId} was not found` });
    }
    if (!Number.isSafeInteger(userId) || userId <= 0) {
      return reply.code(400).send({ message: "userId must be a positive integer" });
    }
    try {
      store.removeMember(identity.user.organizationId, team.uid, userId);
      return reply.send({ message: "Member removed from team" });
    } catch (error) {
      return teamError(reply, error);
    }
  });

  app.put<{ Params: TeamParams; Body: Record<string, unknown> }>("/api/teams/:teamId/members", async (request, reply) => {
    const identity = await authentication.authenticate(request.headers.authorization, sessionToken(request, config));
    if (!identity) {
      unauthorized(reply, config.auth.basicAuthEnabled);
      return reply;
    }
    if (!canManage(identity, identity.user.organizationId)) {
      return reply.code(403).send({ message: "Organization Admin access is required" });
    }
    const id = Number(request.params.teamId);
    const team = Number.isSafeInteger(id) ? store.getTeamById(identity.user.organizationId, id) : null;
    if (!team) {
      return reply.code(404).send({ message: `Team ${request.params.teamId} was not found` });
    }
    try {
      const body = requestBody(request.body);
      const members = body.members === undefined ? [] : requireStringArray(body.members, "members");
      const admins = body.admins === undefined ? [] : requireStringArray(body.admins, "admins");
      store.replaceLegacyMembers(identity.user.organizationId, team.uid, members, admins);
      return reply.send({ message: "Team memberships have been updated" });
    } catch (error) {
      return teamError(reply, error);
    }
  });

  app.get<{ Params: TeamParams }>("/api/teams/:teamId/groups", async (request, reply) => {
    const identity = await authentication.authenticate(request.headers.authorization, sessionToken(request, config));
    if (!identity) {
      unauthorized(reply, config.auth.basicAuthEnabled);
      return reply;
    }
    const id = Number(request.params.teamId);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return reply.code(400).send({ message: "teamId must be a positive integer" });
    }
    const team = store.getTeamById(identity.user.organizationId, id);
    if (!team) {
      return reply.code(404).send({ message: `Team ${request.params.teamId} was not found` });
    }
    if (!canRead(identity, team, store)) {
      return reply.code(403).send({ message: "Access denied" });
    }
    return reply.send(team.externalGroups.map((groupId) => legacyTeamGroup(team, groupId)));
  });

  app.post<{ Params: TeamParams; Body: Record<string, unknown> }>("/api/teams/:teamId/groups", async (request, reply) => {
    const identity = await authentication.authenticate(request.headers.authorization, sessionToken(request, config));
    if (!identity) {
      unauthorized(reply, config.auth.basicAuthEnabled);
      return reply;
    }
    if (!canManage(identity, identity.user.organizationId)) {
      return reply.code(403).send({ message: "Organization Admin access is required" });
    }
    const id = Number(request.params.teamId);
    const team = Number.isSafeInteger(id) && id > 0 ? store.getTeamById(identity.user.organizationId, id) : null;
    if (!team) {
      return reply.code(Number.isSafeInteger(id) && id > 0 ? 404 : 400).send({
        message: Number.isSafeInteger(id) && id > 0 ? `Team ${request.params.teamId} was not found` : "teamId must be a positive integer",
      });
    }
    try {
      const body = requestBody(request.body);
      if (typeof body.groupId !== "string") {
        throw new TypeError("groupId is required");
      }
      store.addExternalGroup(identity.user.organizationId, team.uid, body.groupId);
      return reply.send({ message: "Group added to Team" });
    } catch (error) {
      return teamError(reply, error);
    }
  });

  app.delete<{ Params: TeamParams; Querystring: TeamQuery }>("/api/teams/:teamId/groups", async (request, reply) => {
    const identity = await authentication.authenticate(request.headers.authorization, sessionToken(request, config));
    if (!identity) {
      unauthorized(reply, config.auth.basicAuthEnabled);
      return reply;
    }
    if (!canManage(identity, identity.user.organizationId)) {
      return reply.code(403).send({ message: "Organization Admin access is required" });
    }
    const id = Number(request.params.teamId);
    const team = Number.isSafeInteger(id) ? store.getTeamById(identity.user.organizationId, id) : null;
    if (!team) {
      return reply.code(Number.isSafeInteger(id) && id > 0 ? 404 : 400).send({
        message: Number.isSafeInteger(id) && id > 0 ? `Team ${request.params.teamId} was not found` : "teamId must be a positive integer",
      });
    }
    try {
      const groupId = request.query.groupId;
      if (typeof groupId !== "string" || !groupId.trim()) {
        throw new TypeError("groupId is required");
      }
      store.removeExternalGroup(identity.user.organizationId, team.uid, groupId);
      return reply.send({ message: "Team Group removed" });
    } catch (error) {
      return teamError(reply, error);
    }
  });

  app.get<{ Params: TeamParams; Querystring: TeamQuery }>("/api/teams/:teamId/groups/search", async (request, reply) => {
    const identity = await authentication.authenticate(request.headers.authorization, sessionToken(request, config));
    if (!identity) {
      unauthorized(reply, config.auth.basicAuthEnabled);
      return reply;
    }
    const id = Number(request.params.teamId);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return reply.code(400).send({ message: "teamId must be a positive integer" });
    }
    const team = store.getTeamById(identity.user.organizationId, id);
    if (!team) {
      return reply.code(404).send({ message: `Team ${request.params.teamId} was not found` });
    }
    if (!canRead(identity, team, store)) {
      return reply.code(403).send({ message: "Access denied" });
    }
    try {
      const page = parseInteger(request.query.page, 1, "page", 1);
      const requestedPerPage = parseInteger(request.query.perpage, 1_000, "perpage");
      const perPage = requestedPerPage <= 0 ? 1_000 : requestedPerPage;
      const offset = (page - 1) * perPage;
      if (!Number.isSafeInteger(offset)) {
        throw new TypeError("page and perpage exceed the safe range");
      }
      const name = request.query.name?.trim().toLowerCase();
      const query = request.query.query?.trim().toLowerCase();
      const groups = team.externalGroups.filter((groupId) =>
        (!name || groupId.toLowerCase() === name) &&
        (!query || groupId.toLowerCase().includes(query))
      );
      return reply.send([{
        totalCount: groups.length,
        teamGroups: groups.slice(offset, offset + perPage).map((groupId) => legacyTeamGroup(team, groupId)),
        page,
        perPage,
      }]);
    } catch (error) {
      return teamError(reply, error);
    }
  });

  app.get("/api/user/teams", async (request, reply) => {
    const identity = await authentication.authenticate(request.headers.authorization, sessionToken(request, config));
    if (!identity) {
      unauthorized(reply, config.auth.basicAuthEnabled);
      return reply;
    }
    if (identity.method === "service-account") {
      return reply.code(304).send({ message: "Endpoint only available for users" });
    }
    return reply.send(store.listTeamsForUser(identity.user.organizationId, identity.user.id).map((team) => legacyTeam(team)));
  });

  app.get<{ Params: TeamParams }>("/api/users/:userId/teams", async (request, reply) => {
    const identity = await authentication.authenticate(request.headers.authorization, sessionToken(request, config));
    if (!identity) {
      unauthorized(reply, config.auth.basicAuthEnabled);
      return reply;
    }
    if (!canManage(identity, identity.user.organizationId)) {
      return reply.code(403).send({ message: "Access denied" });
    }
    const userId = users.resolveUserId(request.params.userId ?? "");
    if (userId === null) {
      return reply.code(404).send({ message: `User ${request.params.userId} was not found` });
    }
    return reply.send(store.listTeamsForUser(identity.user.organizationId, userId).map((team) => legacyTeam(team)));
  });
}

function registerIamTeamRoutes(
  app: FastifyInstance,
  store: TeamStore,
  users: UserStore,
  authentication: AuthenticationService,
  config: GrafanaConfig,
): void {
  const collectionPath = `/apis/${iamVersion}/namespaces/:namespace/teams`;
  const itemPath = `${collectionPath}/:name`;

  app.get<{ Params: TeamParams; Querystring: TeamQuery }>(collectionPath, async (request, reply) => {
    const context = await identityForNamespace(request, reply, authentication, users, config);
    if (!context) {
      return reply;
    }
    try {
      const limit = parseInteger(request.query.limit, 0, "limit");
      const version = store.latestResourceVersion();
      const selectors = {
        namespace: request.params.namespace ?? "",
        labelSelector: request.query.labelSelector ?? "",
        fieldSelector: request.query.fieldSelector ?? "",
        limit,
      };
      const lastName = decodeTeamContinue(request.query.continue, selectors, version);
      const all = store.listTeams(context.organizationId, {
        ...(canManage(context.identity, context.organizationId) ? {} : { memberUserId: context.identity.user.id }),
        limit: 1_000_000,
      }).teams
        .sort((left, right) => left.uid.localeCompare(right.uid))
        .filter((team) => filterByLabelSelector(team, request.query.labelSelector) && filterByFieldSelector(team, selectors.namespace, request.query.fieldSelector));
      const remaining = lastName ? all.filter((team) => team.uid > lastName) : all;
      const pageItems = limit > 0 ? remaining.slice(0, limit) : remaining;
      const hasMore = limit > 0 && remaining.length > pageItems.length;
      const nextName = hasMore ? pageItems.at(-1)?.uid : undefined;
      return reply.send({
        apiVersion: iamVersion,
        kind: "TeamList",
        metadata: {
          resourceVersion: version,
          ...(nextName ? { continue: encodeTeamContinue({ ...selectors, version, name: nextName }) } : {}),
        },
        items: pageItems.map((team) => teamResource(team, selectors.namespace)),
      });
    } catch (error) {
      return teamError(reply, error, true);
    }
  });

  app.post<{ Params: TeamParams; Body: Record<string, unknown> }>(collectionPath, async (request, reply) => {
    const context = await identityForNamespace(request, reply, authentication, users, config);
    if (!context) {
      return reply;
    }
    if (!canManage(context.identity, context.organizationId)) {
      return forbidden(reply);
    }
    try {
      const { metadata, spec } = requireResourceBody(request.body);
      const team = store.createTeam(context.organizationId, spec, metadata as { name?: string; generateName?: string; labels?: unknown; annotations?: unknown });
      return reply.code(201).send(teamResource(team, request.params.namespace ?? ""));
    } catch (error) {
      return teamError(reply, error, true);
    }
  });

  app.post<{ Params: TeamParams; Body: Record<string, unknown> }>(`${collectionPath}/search`, async (request, reply) => {
    const context = await identityForNamespace(request, reply, authentication, users, config);
    if (!context) {
      return reply;
    }
    try {
      const query = requestBody(request.body);
      const where = asRecord(query.where);
      let textQuery = "";
      const filters: Array<(team: TeamRecord) => boolean> = [];
      const readWhere = (node: Record<string, unknown>) => {
        if (node.text !== undefined) {
          const text = asRecord(node.text);
          if (!text || typeof text.value !== "string") {
            throw new TeamStoreError(422, "Invalid", "where.text.value must be a string", { field: "where.text.value" });
          }
          textQuery = text.value.trim();
          return;
        }
        if (node.filter !== undefined) {
          const filter = asRecord(node.filter);
          if (!filter || typeof filter.field !== "string" || !Array.isArray(filter.values) ||
              filter.values.some((value) => typeof value !== "string") ||
              (filter.operator !== "In" && filter.operator !== "NotIn")) {
            throw new TeamStoreError(422, "Invalid", "where.filter must use a string field, values, and In or NotIn", { field: "where.filter" });
          }
          const field = filter.field;
          const values = filter.values as string[];
          const include = filter.operator === "In";
          if (!["title", "email", "provisioned", "externalUID"].includes(field)) {
            throw new TeamStoreError(422, "Invalid", `Search field ${field} is not supported`, { field });
          }
          filters.push((team) => {
            const value = field === "title"
              ? team.title
              : field === "email"
                ? team.email
                : field === "provisioned"
                  ? String(team.provisioned)
                  : team.externalUid;
            const matches = values.includes(value);
            return include ? matches : !matches;
          });
          return;
        }
        if (Array.isArray(node.and)) {
          for (const child of node.and) {
            const childRecord = asRecord(child);
            if (!childRecord) {
              throw new TeamStoreError(422, "Invalid", "where.and entries must be objects", { field: "where.and" });
            }
            readWhere(childRecord);
          }
          return;
        }
        throw new TeamStoreError(422, "Invalid", "The team search predicate is not supported", { field: "where" });
      };
      if (where) {
        readWhere(where);
      }
      let teams = store.listTeams(context.organizationId, {
        ...(canManage(context.identity, context.organizationId) ? {} : { memberUserId: context.identity.user.id }),
        limit: 1_000_000,
      }).teams;
      const selector = asRecord(query.labelSelector);
      const matchLabels = selector?.matchLabels;
      if (matchLabels !== undefined) {
        const labels = asRecord(matchLabels);
        if (!labels || Object.values(labels).some((value) => typeof value !== "string")) {
          throw new TeamStoreError(400, "BadRequest", "labelSelector.matchLabels must be a string map");
        }
        teams = teams.filter((team) => Object.entries(labels).every(([key, value]) => team.labels[key] === value));
      } else if (query.labelSelector !== undefined && !selector) {
        throw new TeamStoreError(400, "BadRequest", "labelSelector must be an object");
      }
      if (textQuery) {
        const normalizedQuery = textQuery.toLocaleLowerCase();
        teams = teams.filter((team) => team.title.toLocaleLowerCase().includes(normalizedQuery));
      }
      teams = teams.filter((team) => filters.every((filter) => filter(team)));
      const sorts = query.sort === undefined ? [] : query.sort;
      if (!Array.isArray(sorts) || sorts.some((sort) => !asRecord(sort))) {
        throw new TeamStoreError(400, "BadRequest", "sort must be an array of sort fields");
      }
      if (sorts.length > 0) {
        for (const rawSort of sorts) {
          const sort = asRecord(rawSort)!;
          if (typeof sort.field !== "string" || !["title", "email", "memberCount"].includes(sort.field) ||
              (sort.direction !== undefined && sort.direction !== "asc" && sort.direction !== "desc")) {
            throw new TeamStoreError(400, "BadRequest", "sort contains an unsupported field or direction");
          }
        }
        teams.sort((left, right) => {
          for (const rawSort of sorts) {
            const sort = asRecord(rawSort)!;
            const direction = sort.direction === "desc" ? -1 : 1;
            const comparison = sort.field === "memberCount"
              ? left.members.length - right.members.length
              : String(sort.field === "email" ? left.email : left.title).localeCompare(
                String(sort.field === "email" ? right.email : right.title),
                undefined,
                { sensitivity: "base" },
              );
            if (comparison !== 0) {
              return comparison * direction;
            }
          }
          return left.uid.localeCompare(right.uid);
        });
      } else {
        teams.sort((left, right) => left.title.localeCompare(right.title, undefined, { sensitivity: "base" }) || left.uid.localeCompare(right.uid));
      }
      const limit = parseInteger(query.limit === undefined ? undefined : String(query.limit), 30, "limit");
      const pageSize = limit || 30;
      const selectedFields = query.fields === undefined ? ["title", "email", "memberCount"] : query.fields;
      if (!Array.isArray(selectedFields) || selectedFields.some((field) => typeof field !== "string")) {
        throw new TeamStoreError(400, "BadRequest", "fields must be an array of strings");
      }
      const totalHits = teams.length;
      const fingerprintSource = { ...query };
      delete fingerprintSource.continue;
      const fingerprint = createHash("sha256").update(JSON.stringify(fingerprintSource)).digest("hex");
      const version = store.latestResourceVersion();
      let offset = 0;
      if (query.continue !== undefined) {
        if (typeof query.continue !== "string") {
          throw new TeamStoreError(400, "BadRequest", "continue must be a string");
        }
        try {
          const token = JSON.parse(Buffer.from(query.continue, "base64url").toString("utf8")) as {
            fingerprint?: unknown;
            offset?: unknown;
            version?: unknown;
          };
          if (token.fingerprint !== fingerprint || typeof token.offset !== "number" || !Number.isSafeInteger(token.offset) || token.offset < 0) {
            throw new TeamStoreError(400, "BadRequest", "The search continue token is invalid");
          }
          if (token.version !== version) {
            throw new TeamStoreError(410, "Expired", "The team search changed while it was being paginated. Restart the search.");
          }
          offset = token.offset;
        } catch (error) {
          if (error instanceof TeamStoreError) {
            throw error;
          }
          throw new TeamStoreError(400, "BadRequest", "The search continue token is invalid");
        }
      }
      const page = teams.slice(offset, offset + pageSize);
      const items = page.map((team) => {
        const fields: Record<string, unknown> = {};
        for (const field of selectedFields as string[]) {
          if (field === "title") {
            fields[field] = team.title;
          } else if (field === "email") {
            fields[field] = team.email;
          } else if (field === "memberCount") {
            fields[field] = team.members.length;
          } else if (field === "provisioned") {
            fields[field] = team.provisioned;
          } else if (field === "externalUID") {
            fields[field] = team.externalUid;
          } else {
            throw new TeamStoreError(400, "BadRequest", `Search field ${field} is not supported`, { field });
          }
        }
        return {
          resource: { group: "iam.grafana.app", resource: "teams", kind: "Team", name: team.uid },
          fields,
          ...(textQuery ? { score: 1 } : {}),
        };
      });
      return reply.send({
        apiVersion: "search.grafana.app/v0alpha1",
        kind: "SearchResults",
        metadata: {
          totalHits,
          totalHitsRelation: "eq",
          ...(offset + items.length < totalHits ? {
            continue: Buffer.from(JSON.stringify({ fingerprint, offset: offset + items.length, version }), "utf8").toString("base64url"),
          } : {}),
        },
        items,
        ...(Array.isArray(query.facets) && query.facets.length > 0 ? { facets: {} } : {}),
      });
    } catch (error) {
      return teamError(reply, error, true);
    }
  });

  app.get<{ Params: TeamParams }>(itemPath, async (request, reply) => {
    const context = await identityForNamespace(request, reply, authentication, users, config);
    if (!context) {
      return reply;
    }
    const team = store.getTeamByUid(context.organizationId, request.params.name ?? "");
    if (!team) {
      return teamError(reply, new TeamStoreError(404, "NotFound", `Team ${request.params.name} was not found`), true);
    }
    if (!canRead(context.identity, team, store)) {
      return forbidden(reply);
    }
    return reply.send(teamResource(team, request.params.namespace ?? ""));
  });

  app.put<{ Params: TeamParams; Body: Record<string, unknown> }>(itemPath, async (request, reply) => {
    const context = await identityForNamespace(request, reply, authentication, users, config);
    if (!context) {
      return reply;
    }
    if (!canManage(context.identity, context.organizationId)) {
      return forbidden(reply);
    }
    try {
      const { metadata, spec } = requireResourceBody(request.body);
      const result = store.replaceTeam(context.organizationId, request.params.name ?? "", spec, metadata as {
        name?: string;
        resourceVersion?: string;
        labels?: unknown;
        annotations?: unknown;
      });
      return reply.code(result.created ? 201 : 200).send(teamResource(result.team, request.params.namespace ?? ""));
    } catch (error) {
      return teamError(reply, error, true);
    }
  });

  app.patch<{ Params: TeamParams; Body: Record<string, unknown> }>(itemPath, async (request, reply) => {
    const context = await identityForNamespace(request, reply, authentication, users, config);
    if (!context) {
      return reply;
    }
    if (!canManage(context.identity, context.organizationId)) {
      return forbidden(reply);
    }
    try {
      const patch = requestBody(request.body);
      const existing = store.getTeamByUid(context.organizationId, request.params.name ?? "");
      if (!existing) {
        throw new TeamStoreError(404, "NotFound", `Team ${request.params.name} was not found`, { name: request.params.name });
      }
      const merged = mergePatch(teamResource(existing, request.params.namespace ?? ""), patch);
      const { metadata, spec } = requireResourceBody(merged);
      metadata.resourceVersion = existing.resourceVersion;
      const result = store.replaceTeam(context.organizationId, request.params.name ?? "", spec, metadata as {
        name?: string;
        resourceVersion?: string;
        labels?: unknown;
        annotations?: unknown;
      });
      return reply.send(teamResource(result.team, request.params.namespace ?? ""));
    } catch (error) {
      return teamError(reply, error, true);
    }
  });

  app.delete<{ Params: TeamParams }>(itemPath, async (request, reply) => {
    const context = await identityForNamespace(request, reply, authentication, users, config);
    if (!context) {
      return reply;
    }
    if (!canManage(context.identity, context.organizationId)) {
      return forbidden(reply);
    }
    try {
      const team = store.deleteTeam(context.organizationId, request.params.name ?? "");
      return reply.send(teamDeleteStatus(team));
    } catch (error) {
      return teamError(reply, error, true);
    }
  });

  app.get<{ Params: TeamParams; Querystring: TeamQuery }>(`${itemPath}/members`, async (request, reply) => {
    const context = await identityForNamespace(request, reply, authentication, users, config);
    if (!context) {
      return reply;
    }
    const team = store.getTeamByUid(context.organizationId, request.params.name ?? "");
    if (!team) {
      return teamError(reply, new TeamStoreError(404, "NotFound", `Team ${request.params.name} was not found`), true);
    }
    if (!canRead(context.identity, team, store)) {
      return forbidden(reply);
    }
    try {
      const limit = parseInteger(request.query.limit, 0, "limit");
      const offset = request.query.offset !== undefined
        ? parseInteger(request.query.offset, 0, "offset")
        : (parseInteger(request.query.page, 1, "page", 1) - 1) * (limit || 1_000);
      const members = limit > 0 ? team.members.slice(offset, offset + limit) : team.members.slice(offset);
      return reply.send({
        apiVersion: iamVersion,
        kind: "TeamMemberList",
        items: members.map((member) => ({
          identity: { type: "user", name: member.uid },
          displayName: member.name || member.login,
          avatarURL: `/avatar/${createHash("md5").update(member.email.trim().toLowerCase()).digest("hex")}`,
          internalId: member.userId,
          permission: member.permission,
          external: member.external,
        })),
      });
    } catch (error) {
      return teamError(reply, error, true);
    }
  });

  const changeMember = (operation: "add" | "remove") => async (request: FastifyRequest<{ Params: TeamParams; Body: Record<string, unknown> }>, reply: FastifyReply) => {
    const context = await identityForNamespace(request, reply, authentication, users, config);
    if (!context) {
      return reply;
    }
    if (!canManage(context.identity, context.organizationId)) {
      return forbidden(reply);
    }
    try {
      const team = store.getTeamByUid(context.organizationId, request.params.name ?? "");
      if (!team) {
        throw new TeamStoreError(404, "NotFound", `Team ${request.params.name} was not found`);
      }
      const body = requestBody(request.body);
      const identityRef = asRecord(body.identity);
      const identityType = identityRef?.type ?? identityRef?.kind;
      const memberUid = typeof identityRef?.name === "string"
        ? identityRef.name
        : typeof body.user === "string"
          ? body.user
          : typeof body.name === "string"
            ? body.name
            : undefined;
      if (!memberUid || (identityType !== undefined && identityType !== "user")) {
        throw new TypeError("identity.type must be user and identity.name is required");
      }
      if (operation === "add") {
        store.addMemberByIdentity(context.organizationId, team.uid, memberUid, parseTeamPermission(body.permission));
      } else {
        const member = team.members.find((entry) => entry.uid === memberUid || String(entry.userId) === memberUid);
        if (!member) {
          throw new TeamStoreError(404, "NotFound", `User ${memberUid} is not a member of team ${team.uid}`);
        }
        store.removeMember(context.organizationId, team.uid, member.userId);
      }
      const updated = store.getTeamByUid(context.organizationId, team.uid)!;
      return reply.send({
        apiVersion: iamVersion,
        kind: "TeamMemberList",
        items: updated.members.map((member) => ({
          identity: { type: "user", name: member.uid },
          displayName: member.name || member.login,
          avatarURL: `/avatar/${createHash("md5").update(member.email.trim().toLowerCase()).digest("hex")}`,
          internalId: member.userId,
          permission: member.permission,
          external: member.external,
        })),
      });
    } catch (error) {
      return teamError(reply, error, true);
    }
  };

  app.post<{ Params: TeamParams; Body: Record<string, unknown> }>(`${itemPath}/addmember`, changeMember("add"));
  app.post<{ Params: TeamParams; Body: Record<string, unknown> }>(`${itemPath}/removemember`, changeMember("remove"));

  app.get<{ Params: TeamParams; Querystring: TeamQuery }>("/apis/iam.grafana.app/v0alpha1/namespaces/:namespace/searchTeams", async (request, reply) => {
    const context = await identityForNamespace(request, reply, authentication, users, config);
    if (!context) {
      return reply;
    }
    try {
      if (request.query.query !== undefined && request.query.title !== undefined) {
        throw new TypeError("query and title are mutually exclusive");
      }
      if (request.query.uid !== undefined && request.query.teamId !== undefined) {
        throw new TypeError("uid and teamId are mutually exclusive");
      }
      const limit = parseInteger(request.query.limit, 30, "limit");
      const offset = request.query.offset !== undefined
        ? parseInteger(request.query.offset, 0, "offset")
        : (parseInteger(request.query.page, 1, "page", 1) - 1) * limit;
      const memberId = request.query.member === undefined ? undefined : users.resolveUserId(request.query.member);
      if (memberId !== undefined && memberId !== null && memberId !== context.identity.user.id &&
          !canManage(context.identity, context.organizationId)) {
        return forbidden(reply);
      }
      const result = store.listTeams(context.organizationId, {
        ...(request.query.query !== undefined ? { query: request.query.query } : {}),
        ...(request.query.title !== undefined ? { name: request.query.title } : {}),
        ...(request.query.sort !== undefined ? { sort: request.query.sort } : {}),
        ...(memberId !== undefined && memberId !== null ? { memberUserId: memberId } : {}),
        ...(request.query.member === undefined && !canManage(context.identity, context.organizationId)
          ? { memberUserId: context.identity.user.id }
          : {}),
        limit: 1_000_000,
      });
      if (request.query.member !== undefined && memberId === null) {
        return reply.send({ apiVersion: iamVersion, kind: "GetSearchTeamsResponse", offset: 0, totalHits: 0, hits: [], queryCost: 0, maxScore: 0 });
      }
      const uids = request.query.uid === undefined ? undefined : Array.isArray(request.query.uid) ? request.query.uid : [request.query.uid];
      const ids = request.query.teamId === undefined ? undefined : (Array.isArray(request.query.teamId) ? request.query.teamId : [request.query.teamId]).map(Number);
      let teams = result.teams;
      if (uids) {
        teams = teams.filter((team) => uids.includes(team.uid));
      }
      if (ids) {
        teams = teams.filter((team) => ids.includes(team.id));
      }
      if (request.query.membercount !== undefined && request.query.membercount !== "true" && request.query.membercount !== "false") {
        throw new TypeError("membercount must be true or false");
      }
      const memberCount = request.query.membercount === "true";
      const totalHits = teams.length;
      const hits = teams.slice(offset, offset + limit).map((team) => ({
        name: team.uid,
        title: team.title,
        email: team.email,
        provisioned: team.provisioned,
        externalUID: team.externalUid,
        internalId: team.id,
        ...(memberCount ? { memberCount: team.members.length } : {}),
      }));
      return reply.send({
        apiVersion: iamVersion,
        kind: "GetSearchTeamsResponse",
        offset,
        totalHits,
        hits,
        queryCost: 0,
        maxScore: 0,
      });
    } catch (error) {
      return teamError(reply, error, true);
    }
  });

  app.get<{ Params: TeamParams }>(`${itemPath}/groups`, async (request, reply) => {
    const context = await identityForNamespace(request, reply, authentication, users, config);
    if (!context) {
      return reply;
    }
    const team = store.getTeamByUid(context.organizationId, request.params.name ?? "");
    if (!team) {
      return teamError(reply, new TeamStoreError(404, "NotFound", `Team ${request.params.name} was not found`), true);
    }
    if (!canRead(context.identity, team, store)) {
      return forbidden(reply);
    }
    return reply.send({ apiVersion: iamVersion, kind: "GetTeamGroupsResponse", externalGroups: team.externalGroups });
  });

  app.get<{ Params: TeamParams; Querystring: TeamQuery }>("/apis/iam.grafana.app/v0alpha1/namespaces/:namespace/users/:userUid/teams", async (request, reply) => {
    const context = await identityForNamespace(request, reply, authentication, users, config);
    if (!context) {
      return reply;
    }
    const userUid = request.params.userUid === "~" ? context.identity.user.uid : request.params.userUid ?? "";
    const userId = users.resolveUserId(userUid);
    if (userId === null) {
      return teamError(reply, new TeamStoreError(404, "NotFound", `User ${userUid} was not found`), true);
    }
    if (!store.userBelongsToOrganization(context.organizationId, userId)) {
      return teamError(reply, new TeamStoreError(404, "NotFound", `User ${userUid} was not found in namespace ${request.params.namespace}`), true);
    }
    if (userId !== context.identity.user.id && !canManage(context.identity, context.organizationId)) {
      return forbidden(reply);
    }
    const limit = parseInteger(request.query.limit, 0, "limit");
    const all = store.listTeamsForUser(context.organizationId, userId).sort((left, right) => left.uid.localeCompare(right.uid));
    const continuationName = decodeTeamContinue(request.query.continue, {
      namespace: request.params.namespace ?? "",
      labelSelector: "user-teams",
      fieldSelector: userUid,
      limit,
    }, store.latestResourceVersion());
    const remaining = continuationName ? all.filter((team) => team.uid > continuationName) : all;
    const items = limit > 0 ? remaining.slice(0, limit) : remaining;
    const nextName = limit > 0 && remaining.length > items.length ? items.at(-1)?.uid : undefined;
    return reply.send({
      apiVersion: iamVersion,
      kind: "UserTeamList",
      metadata: {
        resourceVersion: store.latestResourceVersion(),
        ...(nextName ? { continue: encodeTeamContinue({
          namespace: request.params.namespace ?? "",
          labelSelector: "user-teams",
          fieldSelector: userUid,
          limit,
          version: store.latestResourceVersion(),
          name: nextName,
        }) } : {}),
      },
      items: items.map((team) => ({
        user: userUid,
        team: team.uid,
        teamInternalId: team.id,
        permission: team.members.find((member) => member.userId === userId)?.permission ?? "member",
        external: team.members.find((member) => member.userId === userId)?.external ?? false,
      })),
    });
  });
}

export function registerTeamRoutes(
  app: FastifyInstance,
  store: TeamStore,
  users: UserStore,
  config: GrafanaConfig,
  serviceAccounts?: ServiceAccountStore,
): void {
  const authentication = new AuthenticationService(users, config.auth, serviceAccounts);
  registerLegacyTeamRoutes(app, store, users, authentication, config);
  registerIamTeamRoutes(app, store, users, authentication, config);
}
