import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import type { GrafanaConfig } from "../config.js";
import type { AuthenticatedIdentity, AuthenticationService } from "../identity/authentication.js";
import type { UserStore } from "../identity/user-store.js";
import {
  ResourceStore,
  ResourceStoreError,
  type ApiResource,
  type ResourceDefinition,
} from "./resource-store.js";

const group = "playlist.grafana.app";
const resource = "playlists";
const kind = "Playlist";
const itemTypes = new Set(["dashboard_by_tag", "dashboard_by_uid", "dashboard_by_id"]);

export const playlistAlphaDefinition: ResourceDefinition = {
  group,
  version: "v0alpha1",
  resource,
  kind,
  includeStatus: true,
  statusSubresource: true,
  searchableFields: { title: "spec.title", interval: "spec.interval" },
  defaultSearchField: "title",
};

export const playlistDefinition: ResourceDefinition = {
  ...playlistAlphaDefinition,
  version: "v1",
};

export const playlistResourceDefinitions = [playlistAlphaDefinition, playlistDefinition] as const;

export function isPlaylistDefinition(definition: ResourceDefinition): boolean {
  return definition.group === group && definition.resource === resource;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function invalid(field: string, message = `${field} does not match the playlist resource schema`): never {
  throw new ResourceStoreError(422, "Invalid", message, { field });
}

function rejectUnknownFields(value: Record<string, unknown>, allowed: readonly string[], field: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      invalid(`${field}.${key}`, `${field}.${key} is not supported`);
    }
  }
}

export function validatePlaylistResourceBody(body: Record<string, unknown>, definition: ResourceDefinition): void {
  if (body.apiVersion !== `${definition.group}/${definition.version}` || body.kind !== definition.kind) {
    throw new ResourceStoreError(400, "Invalid", `apiVersion and kind must identify ${definition.kind}`, {
      apiVersion: `${definition.group}/${definition.version}`,
      kind: definition.kind,
    });
  }
  const spec = asRecord(body.spec);
  if (!spec) {
    invalid("spec", "spec must be an object");
  }
  rejectUnknownFields(spec, ["title", "interval", "items"], "spec");
  if (typeof spec.title !== "string") {
    invalid("spec.title", "spec.title must be a string");
  }
  if (typeof spec.interval !== "string") {
    invalid("spec.interval", "spec.interval must be a string");
  }
  if (!Array.isArray(spec.items)) {
    invalid("spec.items", "spec.items must be an array");
  }
  for (const [index, value] of spec.items.entries()) {
    const item = asRecord(value);
    if (!item) {
      invalid(`spec.items[${index}]`, `spec.items[${index}] must be an object`);
    }
    rejectUnknownFields(item, ["type", "value", "interval"], `spec.items[${index}]`);
    if (typeof item.type !== "string" || !itemTypes.has(item.type)) {
      invalid(`spec.items[${index}].type`, `spec.items[${index}].type must be dashboard_by_tag, dashboard_by_uid, or dashboard_by_id`);
    }
    if (typeof item.value !== "string") {
      invalid(`spec.items[${index}].value`, `spec.items[${index}].value must be a string`);
    }
    if (item.interval !== undefined && typeof item.interval !== "string") {
      invalid(`spec.items[${index}].interval`, `spec.items[${index}].interval must be a string`);
    }
  }
}

export function validatePlaylistStatus(status: Record<string, unknown>): void {
  rejectUnknownFields(status, ["operatorStates", "additionalFields"], "status");
  if (status.additionalFields !== undefined && !asRecord(status.additionalFields)) {
    invalid("status.additionalFields", "status.additionalFields must be an object");
  }
  if (status.operatorStates === undefined) {
    return;
  }
  const states = asRecord(status.operatorStates);
  if (!states) {
    invalid("status.operatorStates", "status.operatorStates must be an object");
  }
  for (const [name, value] of Object.entries(states)) {
    const state = asRecord(value);
    if (!state) {
      invalid(`status.operatorStates.${name}`);
    }
    rejectUnknownFields(state, ["lastEvaluation", "state", "descriptiveState", "details"], `status.operatorStates.${name}`);
    if (typeof state.lastEvaluation !== "string" || !["success", "in_progress", "failed"].includes(String(state.state))) {
      invalid(`status.operatorStates.${name}`);
    }
    if (state.descriptiveState !== undefined && typeof state.descriptiveState !== "string") {
      invalid(`status.operatorStates.${name}.descriptiveState`);
    }
    if (state.details !== undefined && !asRecord(state.details)) {
      invalid(`status.operatorStates.${name}.details`);
    }
  }
}

interface PlaylistItemInput {
  type: string;
  value: string;
}

interface PlaylistInput {
  uid?: string;
  title: string;
  interval: string;
  items: PlaylistItemInput[];
}

function parseLegacyPlaylistInput(value: unknown): PlaylistInput {
  const body = asRecord(value);
  if (!body || typeof body.name !== "string" || !body.name) {
    throw new ResourceStoreError(400, "Invalid", "bad request data");
  }
  if (body.uid !== undefined && typeof body.uid !== "string") {
    throw new ResourceStoreError(400, "Invalid", "bad request data");
  }
  if (body.interval !== undefined && typeof body.interval !== "string") {
    throw new ResourceStoreError(400, "Invalid", "bad request data");
  }
  const values = body.items === undefined || body.items === null ? [] : body.items;
  if (!Array.isArray(values)) {
    throw new ResourceStoreError(400, "Invalid", "bad request data");
  }
  const items = values.map((valueItem, index) => {
    const item = asRecord(valueItem);
    if (!item || typeof item.type !== "string" || typeof item.value !== "string") {
      throw new ResourceStoreError(400, "Invalid", `items[${index}] must include type and value strings`);
    }
    return { type: item.type, value: item.value };
  });
  return {
    ...(typeof body.uid === "string" && body.uid ? { uid: body.uid } : {}),
    title: body.name,
    interval: typeof body.interval === "string" ? body.interval : "",
    items,
  };
}

function playlistBody(namespace: string, input: PlaylistInput, name?: string): Record<string, unknown> {
  return {
    apiVersion: `${playlistDefinition.group}/${playlistDefinition.version}`,
    kind: playlistDefinition.kind,
    metadata: {
      namespace,
      ...(name ? { name } : input.uid ? { name: input.uid } : {}),
    },
    spec: {
      title: input.title,
      interval: input.interval,
      items: input.items,
    },
  };
}

function playlistDTO(store: ResourceStore, namespace: string, playlist: ApiResource, includeItems: boolean): Record<string, unknown> {
  const items = Array.isArray(playlist.spec.items) ? playlist.spec.items : [];
  return {
    id: store.getLegacyPlaylistId(namespace, playlist.metadata.name),
    uid: playlist.metadata.name,
    name: typeof playlist.spec.title === "string" ? playlist.spec.title : "",
    interval: typeof playlist.spec.interval === "string" ? playlist.spec.interval : "",
    ...(includeItems ? {
      items: items.map((value) => {
        const item = asRecord(value);
        return { type: typeof item?.type === "string" ? item.type : "", value: typeof item?.value === "string" ? item.value : "" };
      }),
    } : {}),
  };
}

function legacyError(reply: FastifyReply, status: number, message: string) {
  return reply.code(status).send({ message });
}

function namespaceForOrganization(organizationId: number): string {
  return organizationId === 1 ? "default" : `org-${organizationId}`;
}

async function authenticateLegacyPlaylistRequest(
  request: FastifyRequest,
  reply: FastifyReply,
  authentication: AuthenticationService,
  users: UserStore,
  config: GrafanaConfig,
  write: boolean,
): Promise<AuthenticatedIdentity | null> {
  const identity = await authentication.authenticate(
    request.headers.authorization,
    request.cookies?.[config.auth.loginCookieName],
  );
  if (!identity) {
    if (config.auth.basicAuthEnabled) reply.header("WWW-Authenticate", 'Basic realm="Grafana"');
    legacyError(reply, 401, "Authentication is required");
    return null;
  }
  if (!users.hasOrganization(identity.user.organizationId)) {
    legacyError(reply, 404, `Organization ${identity.user.organizationId} was not found`);
    return null;
  }
  if (identity.method === "service-account" && identity.user.organizationRole === "None") {
    legacyError(reply, 403, "The authenticated identity does not have access to this organization");
    return null;
  }
  if (write && !identity.user.serverAdmin && identity.user.organizationRole === "Viewer") {
    legacyError(reply, 403, "The authenticated user does not have write access");
    return null;
  }
  return identity;
}

function generatedPlaylistUID(): string {
  const letters = "abcdefghijklmnopqrstuvwxyz";
  const alphabet = `${letters}0123456789`;
  const random = randomBytes(14);
  return `${letters[random[0]! % letters.length]}${Array.from(random.subarray(1), (value) => alphabet[value % alphabet.length]).join("")}`;
}

function mapLegacyError(reply: FastifyReply, error: unknown) {
  if (error instanceof ResourceStoreError) {
    return legacyError(reply, error.statusCode, error.message);
  }
  throw error;
}

export function registerLegacyPlaylistRoutes(
  app: FastifyInstance,
  store: ResourceStore,
  authentication: AuthenticationService,
  users: UserStore,
  config: GrafanaConfig,
): void {
  const path = "/api/playlists";

  app.get<{ Querystring: { query?: string } }>(path, async (request, reply) => {
    const identity = await authenticateLegacyPlaylistRequest(request, reply, authentication, users, config, false);
    if (!identity) return reply;
    const namespace = namespaceForOrganization(identity.user.organizationId);
    const query = typeof request.query.query === "string" ? request.query.query.toLocaleLowerCase() : "";
    const playlists = store.list(playlistDefinition, namespace).items
      .filter((playlist) => typeof playlist.spec.title === "string" && playlist.spec.title.toLocaleLowerCase().includes(query))
      .map((playlist) => playlistDTO(store, namespace, playlist, false));
    return reply.send(playlists);
  });

  app.post<{ Body: unknown }>(path, async (request, reply) => {
    const identity = await authenticateLegacyPlaylistRequest(request, reply, authentication, users, config, true);
    if (!identity) return reply;
    const namespace = namespaceForOrganization(identity.user.organizationId);
    try {
      const input = parseLegacyPlaylistInput(request.body);
      const body = playlistBody(namespace, { ...input, uid: input.uid ?? generatedPlaylistUID() });
      validatePlaylistResourceBody(body, playlistDefinition);
      const created = store.create(playlistDefinition, namespace, body);
      store.getLegacyPlaylistId(namespace, created.metadata.name);
      return reply.send(playlistDTO(store, namespace, created, true));
    } catch (error) {
      return mapLegacyError(reply, error);
    }
  });

  app.get<{ Params: { uid: string } }>(`${path}/:uid`, async (request, reply) => {
    const identity = await authenticateLegacyPlaylistRequest(request, reply, authentication, users, config, false);
    if (!identity) return reply;
    const namespace = namespaceForOrganization(identity.user.organizationId);
    const playlist = store.get(playlistDefinition, namespace, request.params.uid);
    if (!playlist) return legacyError(reply, 404, "Playlist not found");
    return reply.send(playlistDTO(store, namespace, playlist, true));
  });

  app.get<{ Params: { uid: string } }>(`${path}/:uid/items`, async (request, reply) => {
    const identity = await authenticateLegacyPlaylistRequest(request, reply, authentication, users, config, false);
    if (!identity) return reply;
    const namespace = namespaceForOrganization(identity.user.organizationId);
    const playlist = store.get(playlistDefinition, namespace, request.params.uid);
    if (!playlist) return legacyError(reply, 404, "Playlist not found");
    return reply.send(playlistDTO(store, namespace, playlist, true).items);
  });

  app.put<{ Params: { uid: string }; Body: unknown }>(`${path}/:uid`, async (request, reply) => {
    const identity = await authenticateLegacyPlaylistRequest(request, reply, authentication, users, config, true);
    if (!identity) return reply;
    const namespace = namespaceForOrganization(identity.user.organizationId);
    try {
      const input = parseLegacyPlaylistInput(request.body);
      const existing = store.get(playlistDefinition, namespace, request.params.uid);
      if (!existing) return legacyError(reply, 404, "Playlist not found");
      const body = playlistBody(namespace, input, request.params.uid);
      validatePlaylistResourceBody(body, playlistDefinition);
      const updated = store.replace(playlistDefinition, namespace, request.params.uid, {
        ...body,
        metadata: { ...(asRecord(body.metadata) ?? {}), resourceVersion: existing.metadata.resourceVersion },
      }).resource;
      store.getLegacyPlaylistId(namespace, updated.metadata.name);
      return reply.send(playlistDTO(store, namespace, updated, true));
    } catch (error) {
      return mapLegacyError(reply, error);
    }
  });

  app.delete<{ Params: { uid: string } }>(`${path}/:uid`, async (request, reply) => {
    const identity = await authenticateLegacyPlaylistRequest(request, reply, authentication, users, config, true);
    if (!identity) return reply;
    const namespace = namespaceForOrganization(identity.user.organizationId);
    try {
      store.delete(playlistDefinition, namespace, request.params.uid);
      return reply.send("");
    } catch (error) {
      return mapLegacyError(reply, error);
    }
  });
}
