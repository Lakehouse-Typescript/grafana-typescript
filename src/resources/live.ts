import { randomUUID } from "node:crypto";

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { RawData, WebSocket } from "ws";

import {
  DEFAULT_LIVE_CLIENT_QUEUE_MAX_SIZE,
  DEFAULT_LIVE_MAX_CONNECTIONS,
  type GrafanaConfig,
} from "../config.js";
import { dataSourceAccessAllowed } from "../datasources/permissions.js";
import type { DataSourceRecord, DataSourceStore } from "../datasources/store.js";
import type { AuthenticationService, AuthenticatedIdentity } from "../identity/authentication.js";
import type { TeamStore } from "../identity/team-store.js";
import { effectiveResourcePermission, permissionAllows } from "./permissions.js";
import { provisioningGroup, provisioningResourceDefinitions } from "./provisioning.js";
import { dashboardDefinition, folderDefinition } from "./routes.js";
import { ResourceStoreError, type ResourceStore, type ResourceWatchEvent } from "./resource-store.js";
import { InMemoryLivePushProvider } from "./live-streams.js";

const liveChannelPattern = /^[A-Za-z0-9_./=-]+$/;
const liveTokenPattern = /^[A-Za-z0-9_.-]+$/;
export const GRAFANA_LIVE_MESSAGE_SIZE_LIMIT = 8_388_608;
export const GRAFANA_LIVE_CLIENT_QUEUE_MAX_SIZE = DEFAULT_LIVE_CLIENT_QUEUE_MAX_SIZE;
export const GRAFANA_LIVE_PUSH_HTTP_BODY_SIZE_LIMIT = 500 * 1024;
export const GRAFANA_LIVE_PUSH_WEBSOCKET_MESSAGE_SIZE_LIMIT = 1_048_576;

export interface LiveWebSocketLimits {
  maxConnections: number;
  clientQueueMaxSize: number;
}

function normalizeLiveWebSocketLimits(limits: Partial<LiveWebSocketLimits> = {}): LiveWebSocketLimits {
  const normalized = {
    maxConnections: limits.maxConnections ?? DEFAULT_LIVE_MAX_CONNECTIONS,
    clientQueueMaxSize: limits.clientQueueMaxSize ?? DEFAULT_LIVE_CLIENT_QUEUE_MAX_SIZE,
  };
  if (!Number.isSafeInteger(normalized.maxConnections) || normalized.maxConnections < -1) {
    throw new RangeError("Live maxConnections must be -1 or a non-negative safe integer");
  }
  if (!Number.isSafeInteger(normalized.clientQueueMaxSize) || normalized.clientQueueMaxSize <= 0) {
    throw new RangeError("Live clientQueueMaxSize must be a positive safe integer");
  }
  return normalized;
}

/** How long a connection may stay silent, in milliseconds, before the server gives up on it. */
export interface LiveConnectionTimings {
  /** How often the server pings a connected client. */
  pingIntervalMs: number;
  /** How long a client has to answer a ping. */
  pongTimeoutMs: number;
  /** How long a new socket has to send its `connect` command. */
  connectTimeoutMs: number;
}

const DEFAULT_LIVE_CONNECTION_TIMINGS: LiveConnectionTimings = {
  pingIntervalMs: 25_000,
  pongTimeoutMs: 8_000,
  connectTimeoutMs: 15_000,
};
const LIVE_MAX_SUBSCRIPTIONS_PER_CONNECTION = 128;

export interface LiveChannelAddress {
  scope: string;
  stream: string;
  path: string;
}

export interface LiveChannelContext {
  identity: AuthenticatedIdentity;
  namespace: string;
  channel: string;
  address: LiveChannelAddress;
  data?: unknown;
}

export interface LiveChannelRunContext extends LiveChannelContext {
  signal: AbortSignal;
  publish(data: unknown): void;
}

export type LiveChannelStatus = "ok" | "not-found" | "permission-denied";

export interface LiveSubscribeResult {
  status: LiveChannelStatus;
  data?: unknown;
  presence?: boolean;
  joinLeave?: boolean;
}

export interface LivePublishResult {
  status: LiveChannelStatus;
  broadcast?: boolean;
  data?: unknown;
}

export type LivePushAddress =
  | { protocol: "http" | "websocket"; streamId: string }
  | { protocol: "pipeline-websocket"; channel: string };

export type LivePushAuthorizationContext = LivePushAddress & {
  identity: AuthenticatedIdentity;
  namespace: string;
};

export type LivePushContext = LivePushAuthorizationContext & {
  body: unknown;
  contentType?: string;
  query: Record<string, string | string[]>;
};

export type LivePushStatus = "ok" | "invalid" | "not-found" | "permission-denied" | "failed";

export interface LivePushResult {
  status: LivePushStatus;
}

export interface LivePushProvider {
  list?(namespace: string): Promise<readonly unknown[]> | readonly unknown[];
  authorize?(context: LivePushAuthorizationContext): Promise<boolean> | boolean;
  push(context: LivePushContext): Promise<LivePushResult> | LivePushResult;
}

export interface LiveChannelHandler {
  onSubscribe?(context: LiveChannelContext): Promise<LiveSubscribeResult> | LiveSubscribeResult;
  onPublish?(context: LiveChannelContext): Promise<LivePublishResult> | LivePublishResult;
  run?(context: LiveChannelRunContext): Promise<void> | void;
}

export interface LivePluginStreamContext extends LiveChannelContext {
  pluginId: string;
}

export interface LivePluginStreamRunContext extends LivePluginStreamContext, LiveChannelRunContext {}

export interface LivePluginStreamProvider {
  onSubscribe(context: LivePluginStreamContext): Promise<LiveSubscribeResult> | LiveSubscribeResult;
  onPublish?(context: LivePluginStreamContext): Promise<LivePublishResult> | LivePublishResult;
  run?(context: LivePluginStreamRunContext): Promise<void> | void;
}

export interface LiveDataSourceStreamContext extends LiveChannelContext {
  pluginId: string;
  dataSource: DataSourceRecord;
  secureJsonData: Record<string, string>;
}

export interface LiveDataSourceStreamRunContext extends LiveDataSourceStreamContext, LiveChannelRunContext {}

export interface LiveDataSourceStreamProvider {
  onSubscribe(context: LiveDataSourceStreamContext): Promise<LiveSubscribeResult> | LiveSubscribeResult;
  onPublish?(context: LiveDataSourceStreamContext): Promise<LivePublishResult> | LivePublishResult;
  run?(context: LiveDataSourceStreamRunContext): Promise<void> | void;
}

class LiveStreamProviderRegistry<TProvider> {
  private readonly providers = new Map<string, TProvider>();

  constructor(private readonly providerKind: string) {}

  register(key: string, provider: TProvider): this {
    const normalizedKey = key.trim();
    if (!normalizedKey) {
      throw new TypeError(`A ${this.providerKind} is required`);
    }
    if (this.providers.has(normalizedKey)) {
      throw new Error(`A Live stream provider is already registered for ${this.providerKind} ${normalizedKey}`);
    }
    this.providers.set(normalizedKey, provider);
    return this;
  }

  get(key: string): TProvider | undefined {
    return this.providers.get(key.trim());
  }
}

export class LivePluginStreamProviderRegistry extends LiveStreamProviderRegistry<LivePluginStreamProvider> {
  constructor() {
    super("plugin ID");
  }
}

export class LiveDataSourceStreamProviderRegistry extends LiveStreamProviderRegistry<LiveDataSourceStreamProvider> {
  constructor() {
    super("data-source type");
  }
}

export class LiveChannelRegistry {
  private readonly handlers = new Map<string, LiveChannelHandler>();
  private readonly scopeHandlers = new Map<string, LiveChannelHandler>();

  register(scope: string, stream: string, handler: LiveChannelHandler): this {
    if (!liveTokenPattern.test(scope) || !liveTokenPattern.test(stream)) {
      throw new TypeError("Live channel scope and stream must be URL-safe identifiers");
    }
    const key = `${scope}/${stream}`;
    if (this.handlers.has(key)) {
      throw new Error(`Live channel handler ${key} is already registered`);
    }
    this.handlers.set(key, handler);
    return this;
  }

  has(scope: string, stream: string): boolean {
    return this.handlers.has(`${scope}/${stream}`);
  }

  registerScope(scope: string, handler: LiveChannelHandler): this {
    if (!liveTokenPattern.test(scope)) {
      throw new TypeError("Live channel scope must be a URL-safe identifier");
    }
    if (this.scopeHandlers.has(scope)) {
      throw new Error(`Live channel scope handler ${scope} is already registered`);
    }
    this.scopeHandlers.set(scope, handler);
    return this;
  }

  hasScope(scope: string): boolean {
    return this.scopeHandlers.has(scope);
  }

  clone(): LiveChannelRegistry {
    const clone = new LiveChannelRegistry();
    for (const [key, handler] of this.handlers) {
      clone.handlers.set(key, handler);
    }
    for (const [scope, handler] of this.scopeHandlers) {
      clone.scopeHandlers.set(scope, handler);
    }
    return clone;
  }

  resolve(address: LiveChannelAddress): LiveChannelHandler | undefined {
    return this.handlers.get(`${address.scope}/${address.stream}`) ?? this.scopeHandlers.get(address.scope);
  }

}

interface LiveSubscription {
  channel: string;
  presence: boolean;
  joinLeave: boolean;
}

interface LiveConnection {
  socket: WebSocket;
  clientId: string;
  identity: AuthenticatedIdentity;
  namespace: string;
  clientQueueMaxSize: number;
  connected: boolean;
  subscriptions: Map<string, LiveSubscription>;
  /** How many subscribe commands are still waiting for their provider. */
  pendingSubscriptions: number;
  /** The last command still running for each channel. Later commands for that channel wait for it. */
  pendingCommands: Map<string, Promise<void>>;
  /** Closes a socket that never connects, and later one that stops answering pings. */
  deadline?: NodeJS.Timeout;
  pingTimer?: NodeJS.Timeout;
}

interface ProtocolCommand {
  id?: unknown;
  connect?: unknown;
  subscribe?: unknown;
  unsubscribe?: unknown;
  publish?: unknown;
  presence?: unknown;
  presence_stats?: unknown;
  [key: string]: unknown;
}

interface ProtocolError {
  code: number;
  message: string;
  temporary?: boolean;
}

function liveNamespace(organizationId: number): string {
  return organizationId === 1 ? "default" : `org-${organizationId}`;
}

function parseChannel(channel: unknown): LiveChannelAddress | null {
  if (typeof channel !== "string" || channel.length > 160) {
    return null;
  }
  const [scope, stream, ...pathParts] = channel.split("/");
  const path = pathParts.join("/");
  if (
    !scope || !stream || !path ||
    !liveTokenPattern.test(scope) || !liveTokenPattern.test(stream) ||
    !liveChannelPattern.test(path) || path.startsWith("/") || path.endsWith("/")
  ) {
    return null;
  }
  return { scope, stream, path };
}

function channelKey(namespace: string, channel: string): string {
  return `${namespace}/${channel}`;
}

function namespacedChannel(namespace: string, channel: unknown): string | null {
  if (typeof channel !== "string" || !channel.startsWith(`${namespace}/`)) {
    return null;
  }
  return channel.slice(namespace.length + 1);
}

function objectValue(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function sendProtocol(socket: WebSocket, message: Record<string, unknown>, clientQueueMaxSize: number): boolean {
  if (socket.readyState !== 1) {
    return false;
  }
  try {
    const jsonWithRawJSON = JSON as typeof JSON & { rawJSON?: (value: string) => unknown };
    const payload = JSON.stringify(message, (_key, value: unknown) => {
      if (typeof value !== "bigint") {
        return value;
      }
      if (!jsonWithRawJSON.rawJSON) {
        throw new TypeError("Raw JSON integer support is unavailable");
      }
      return jsonWithRawJSON.rawJSON(value.toString());
    });
    if (socket.bufferedAmount + Buffer.byteLength(payload) > clientQueueMaxSize) {
      socket.close(1013, "Live client queue limit reached");
      return false;
    }
    socket.send(payload);
    return true;
  } catch {
    socket.close(3009, "write error");
    return false;
  }
}

function protocolError(code: number, message: string): ProtocolError {
  return { code, message };
}

function protocolReply(
  id: unknown,
  resultName: string,
  result: Record<string, unknown>,
): Record<string, unknown> {
  return { id, [resultName]: result };
}

function errorReply(id: unknown, error: ProtocolError): Record<string, unknown> {
  return { id, error };
}

function requestOriginAllowed(request: FastifyRequest, config: GrafanaConfig): boolean {
  const origin = request.headers.origin;
  if (!origin) {
    return true;
  }
  try {
    const originUrl = new URL(origin);
    // A page that this server delivered may always connect back to it, whatever name or port it was opened with.
    return originUrl.host === request.host.toLowerCase() ||
      (config.rootUrl !== undefined && originUrl.origin === new URL(config.rootUrl).origin);
  } catch {
    return false;
  }
}

function requestAuthorization(request: FastifyRequest): string | undefined {
  if (request.headers.authorization) {
    return request.headers.authorization;
  }
  try {
    const token = new URL(request.url, "http://grafana.local").searchParams.get("auth_token");
    return token ? `Bearer ${token}` : undefined;
  } catch {
    return undefined;
  }
}

function requestQuery(request: FastifyRequest): Record<string, string | string[]> {
  // A map, because a query parameter can be called `constructor` or `__proto__`.
  const values = new Map<string, string | string[]>();
  for (const [key, value] of new URL(request.url, "http://grafana.local").searchParams) {
    const previous = values.get(key);
    values.set(key, previous === undefined ? value : [previous, value].flat());
  }
  return Object.fromEntries(values);
}

function webSocketBody(raw: RawData): Buffer {
  if (typeof raw === "string") {
    return Buffer.from(raw);
  }
  if (Buffer.isBuffer(raw)) {
    return raw;
  }
  if (Array.isArray(raw)) {
    return Buffer.concat(raw);
  }
  return Buffer.from(raw);
}

function serveLivePushWebSocket(
  socket: WebSocket,
  provider: LivePushProvider,
  context: LivePushAuthorizationContext,
  query: Record<string, string | string[]>,
): void {
  let processing = Promise.resolve();
  socket.on("message", (raw) => {
    const body = webSocketBody(raw);
    if (body.byteLength > GRAFANA_LIVE_PUSH_WEBSOCKET_MESSAGE_SIZE_LIMIT) {
      socket.close(1009, "message too big");
      return;
    }
    processing = processing.then(async () => {
      if (socket.readyState !== 1) {
        return;
      }
      const result = await provider.push({ ...context, body, query });
      if (result.status === "not-found" || result.status === "permission-denied" || result.status === "failed") {
        socket.close(1011, "Live push failed");
      }
    }).catch(() => {
      socket.close(1011, "Live push failed");
    });
  });
}

function sendUnauthorized(reply: FastifyReply, config: GrafanaConfig) {
  if (config.auth.basicAuthEnabled) {
    reply.header("WWW-Authenticate", 'Basic realm="Grafana"');
  }
  return reply.code(401).send({ message: "Unauthorized" });
}

function dashboardUIDFromPath(path: string): string | null {
  const parts = path.split("/");
  return parts.length === 2 && parts[0] === "uid" && parts[1] ? parts[1] : null;
}

function dashboardPermissionLevel(
  resources: ResourceStore,
  teams: TeamStore | undefined,
  identity: AuthenticatedIdentity,
  namespace: string,
  uid: string,
): number | null {
  if (!resources.get(dashboardDefinition, namespace, uid)) {
    return null;
  }
  return effectiveResourcePermission(
    resources,
    teams,
    identity,
    dashboardDefinition,
    folderDefinition,
    namespace,
    uid,
  );
}

function dashboardResource(
  resources: ResourceStore,
  teams: TeamStore | undefined,
): LiveChannelHandler {
  return {
    onSubscribe(context) {
      const uid = dashboardUIDFromPath(context.address.path);
      if (!uid) {
        return { status: "not-found" };
      }
      const level = dashboardPermissionLevel(resources, teams, context.identity, context.namespace, uid);
      return level !== null && permissionAllows(level, "read")
        ? { status: "ok", presence: true, joinLeave: true }
        : { status: "permission-denied" };
    },
    onPublish(context) {
      const uid = dashboardUIDFromPath(context.address.path);
      const event = objectValue(context.data);
      if (!uid || event?.uid !== uid || event.action !== "editing-started") {
        return { status: "not-found" };
      }
      const level = dashboardPermissionLevel(resources, teams, context.identity, context.namespace, uid);
      if (level === null || !permissionAllows(level, "write")) {
        return { status: "not-found" };
      }
      const data = {
        uid,
        action: "editing-started",
        ...(typeof event.sessionId === "string" ? { sessionId: event.sessionId } : {}),
        ...(typeof event.rv === "string" ? { rv: event.rv } : {}),
      };
      return { status: "ok", broadcast: true, data };
    },
  };
}

function pluginStreamHandler(registry: LivePluginStreamProviderRegistry): LiveChannelHandler {
  const providerFor = (context: LiveChannelContext) => registry.get(context.address.stream);
  return {
    onSubscribe(context) {
      const pluginId = context.address.stream;
      const provider = providerFor(context);
      return provider ? provider.onSubscribe({ ...context, pluginId }) : { status: "not-found" };
    },
    onPublish(context) {
      const pluginId = context.address.stream;
      const provider = providerFor(context);
      return provider?.onPublish
        ? provider.onPublish({ ...context, pluginId })
        : provider ? { status: "permission-denied" } : { status: "not-found" };
    },
    run(context) {
      const pluginId = context.address.stream;
      return providerFor(context)?.run?.({ ...context, pluginId });
    },
  };
}

function dataSourceStreamHandler(
  dataSources: DataSourceStore,
  teams: TeamStore | undefined,
  registry: LiveDataSourceStreamProviderRegistry,
): LiveChannelHandler {
  const resolve = (context: LiveChannelContext):
    | { status: "not-found" | "permission-denied" }
    | { provider: LiveDataSourceStreamProvider; context: LiveDataSourceStreamContext } => {
    const dataSource = dataSources.getByUid(context.address.stream, context.identity.user.organizationId);
    if (!dataSource) {
      return { status: "not-found" };
    }
    if (!dataSourceAccessAllowed(dataSources, teams, context.identity, dataSource, "query")) {
      return { status: "permission-denied" };
    }
    const provider = registry.get(dataSource.type);
    if (!provider) {
      return { status: "not-found" };
    }
    return {
      provider,
      context: {
        ...context,
        dataSource,
        pluginId: dataSource.type,
        secureJsonData: dataSources.decryptedSecureJsonData(dataSource.uid, dataSource.organizationId, dataSource.type),
      },
    };
  };

  return {
    onSubscribe(context) {
      const resolved = resolve(context);
      return "provider" in resolved ? resolved.provider.onSubscribe(resolved.context) : resolved;
    },
    onPublish(context) {
      const resolved = resolve(context);
      if (!("provider" in resolved)) {
        return resolved;
      }
      return resolved.provider.onPublish
        ? resolved.provider.onPublish(resolved.context)
        : { status: "permission-denied" };
    },
    run(context) {
      const resolved = resolve(context);
      return "provider" in resolved
        ? resolved.provider.run?.({ ...resolved.context, signal: context.signal, publish: context.publish })
        : undefined;
    },
  };
}

class LiveResourceWatchQueue {
  private readonly events: ResourceWatchEvent[] = [];
  private wakeup: (() => void) | undefined;

  push(event: ResourceWatchEvent): void {
    this.events.push(event);
    this.wakeup?.();
  }

  async next(signal: AbortSignal): Promise<ResourceWatchEvent | undefined> {
    while (this.events.length === 0 && !signal.aborted) {
      await new Promise<void>((resolve) => {
        let finished = false;
        const finish = () => {
          if (finished) return;
          finished = true;
          signal.removeEventListener("abort", finish);
          if (this.wakeup === finish) {
            this.wakeup = undefined;
          }
          resolve();
        };
        this.wakeup = finish;
        signal.addEventListener("abort", finish, { once: true });
        if (this.events.length > 0 || signal.aborted) {
          finish();
        }
      });
    }
    return signal.aborted ? undefined : this.events.shift();
  }
}

function resourceWatchHandler(resources: ResourceStore): LiveChannelHandler {
  const resolveDefinition = (context: LiveChannelContext):
    | { status: "not-found" | "permission-denied" }
    | { definition: typeof provisioningResourceDefinitions[number]; name?: string; resourceVersion?: string } => {
    if (context.address.stream !== provisioningGroup) {
      return { status: "permission-denied" };
    }
    if (context.identity.method === "service-account" && context.identity.user.organizationRole === "None") {
      return { status: "permission-denied" };
    }
    const parts = context.address.path.split("/");
    if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
      return { status: "not-found" };
    }
    const [version, resourceSelector, userUid] = parts;
    if (userUid !== context.identity.user.uid) {
      return { status: "permission-denied" };
    }
    const separator = resourceSelector.indexOf("=");
    const resource = separator < 0 ? resourceSelector : resourceSelector.slice(0, separator);
    const name = separator < 0 ? undefined : resourceSelector.slice(separator + 1);
    if (!resource || (separator >= 0 && (!name || name.includes("=")))) {
      return { status: "not-found" };
    }
    const subscribeData = objectValue(context.data);
    let resourceVersion: string | undefined;
    if (subscribeData && Object.hasOwn(subscribeData, "resourceVersion")) {
      if (typeof subscribeData.resourceVersion !== "string" || !/^\d+$/.test(subscribeData.resourceVersion)) {
        return { status: "not-found" };
      }
      resourceVersion = subscribeData.resourceVersion;
    }
    const definition = provisioningResourceDefinitions.find((candidate) =>
      candidate.group === context.address.stream && candidate.version === version && candidate.resource === resource
    );
    return definition
      ? {
        definition,
        ...(name === undefined ? {} : { name }),
        ...(resourceVersion === undefined ? {} : { resourceVersion }),
      }
      : { status: "not-found" };
  };
  const watch = (
    context: LiveChannelContext,
    resolved: Extract<ReturnType<typeof resolveDefinition>, { definition: unknown }>,
    listener: (event: ResourceWatchEvent) => void,
  ) => resources.watch(resolved.definition, context.namespace, listener, {
    ...(resolved.name === undefined ? {} : { name: resolved.name }),
    ...(resolved.resourceVersion === undefined ? {} : { resourceVersion: resolved.resourceVersion }),
  });

  return {
    onSubscribe(context) {
      const resolved = resolveDefinition(context);
      if (!("definition" in resolved)) {
        return resolved;
      }
      try {
        // Only `run` keeps a watcher, because a subscription that fails after this point never calls it.
        watch(context, resolved, () => undefined)();
      } catch (error) {
        if (error instanceof ResourceStoreError) {
          return { status: "not-found" };
        }
        throw error;
      }
      return { status: "ok" };
    },
    onPublish() {
      return { status: "not-found" };
    },
    async run(context) {
      const resolved = resolveDefinition(context);
      if (!("definition" in resolved)) {
        return;
      }
      const queue = new LiveResourceWatchQueue();
      const unsubscribe = watch(context, resolved, (event) => queue.push(event));
      try {
        while (!context.signal.aborted) {
          const event = await queue.next(context.signal);
          if (!event) {
            return;
          }
          context.publish({ type: event.type, object: event.object });
        }
      } finally {
        unsubscribe();
      }
    },
  };
}

function statusHttpResponse(reply: FastifyReply, status: LiveChannelStatus) {
  if (status === "not-found") {
    return reply.code(404).send({ message: "Channel not found" });
  }
  if (status === "permission-denied") {
    return reply.code(403).send({ message: "Permission denied" });
  }
  return reply;
}

export class GrafanaLiveService {
  private readonly channels = new Map<string, Set<LiveConnection>>();
  private readonly connections = new Set<LiveConnection>();
  private readonly streamRuns = new Map<string, AbortController>();
  private readonly defaultLimits: LiveWebSocketLimits;
  private readonly timings: LiveConnectionTimings;

  constructor(
    readonly registry: LiveChannelRegistry,
    limits: Partial<LiveWebSocketLimits> = {},
    timings: Partial<LiveConnectionTimings> = {},
  ) {
    this.defaultLimits = normalizeLiveWebSocketLimits(limits);
    this.timings = { ...DEFAULT_LIVE_CONNECTION_TIMINGS, ...timings };
  }

  get connectionCount(): number {
    return this.connections.size;
  }

  canAcceptConnection(maxConnections = this.defaultLimits.maxConnections): boolean {
    if (!Number.isSafeInteger(maxConnections) || maxConnections < -1) {
      throw new RangeError("Live maxConnections must be -1 or a non-negative safe integer");
    }
    return maxConnections < 0 || this.connections.size < maxConnections;
  }

  publishServer(namespace: string, channel: string, data: unknown): void {
    if (!liveTokenPattern.test(namespace) || !parseChannel(channel)) {
      throw new TypeError("Live channel must include a valid scope, stream, and path");
    }
    this.broadcast(namespace, channel, data);
  }

  async publish(
    namespace: string,
    channel: string,
    data: unknown,
    identity: AuthenticatedIdentity,
  ): Promise<LivePublishResult> {
    const address = parseChannel(channel);
    if (!address) {
      return { status: "not-found" };
    }
    const handler = this.registry.resolve(address);
    if (!handler?.onPublish) {
      return { status: "not-found" };
    }
    const result = await handler.onPublish({ identity, namespace, channel, address, data });
    if (result.status === "ok" && result.broadcast && result.data !== undefined) {
      this.broadcast(namespace, channel, result.data);
    }
    return result;
  }

  serveWebSocket(
    socket: WebSocket,
    identity: AuthenticatedIdentity,
    namespace: string,
    limits: LiveWebSocketLimits = this.defaultLimits,
  ): void {
    const normalizedLimits = normalizeLiveWebSocketLimits(limits);
    if (!this.canAcceptConnection(normalizedLimits.maxConnections)) {
      socket.close(1013, normalizedLimits.maxConnections === 0 ? "Live connections are disabled" : "Live connection limit reached");
      return;
    }
    const connection: LiveConnection = {
      socket,
      clientId: randomUUID(),
      identity,
      namespace,
      clientQueueMaxSize: normalizedLimits.clientQueueMaxSize,
      connected: false,
      subscriptions: new Map(),
      pendingSubscriptions: 0,
      pendingCommands: new Map(),
    };
    this.connections.add(connection);
    this.closeUnlessCleared(connection, this.timings.connectTimeoutMs, 3502, "stale");

    socket.on("message", (raw, isBinary) => {
      if (isBinary) {
        socket.close(3506, "inappropriate protocol");
        return;
      }
      this.processFrame(connection, Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw));
    });
    socket.on("close", () => this.closeConnection(connection));
    socket.on("error", () => this.closeConnection(connection));
  }

  /** Closes the connection after `delayMs`, unless its deadline is replaced or cleared first. */
  private closeUnlessCleared(connection: LiveConnection, delayMs: number, code: number, reason: string): void {
    clearTimeout(connection.deadline);
    connection.deadline = setTimeout(() => {
      connection.socket.close(code, reason);
      // A peer that has gone away never answers the close, so free its slot now.
      this.closeConnection(connection);
    }, delayMs);
    connection.deadline.unref();
  }

  /** Pings the client regularly. Without this, a half-open connection would hold its slot forever. */
  private startPinging(connection: LiveConnection): void {
    connection.pingTimer = setInterval(() => {
      this.closeUnlessCleared(connection, this.timings.pongTimeoutMs, 3012, "no pong");
      this.sendToConnection(connection, {});
    }, this.timings.pingIntervalMs);
    connection.pingTimer.unref();
  }

  private sendToConnection(connection: LiveConnection, message: Record<string, unknown>): void {
    if (!sendProtocol(connection.socket, message, connection.clientQueueMaxSize)) {
      this.closeConnection(connection);
    }
  }

  private processFrame(connection: LiveConnection, frame: string): void {
    const commands = frame.split("\n").filter((line) => line.trim().length > 0);
    for (const line of commands) {
      if (!this.connections.has(connection)) {
        return;
      }
      let command: ProtocolCommand;
      try {
        const parsed: unknown = JSON.parse(line);
        const object = objectValue(parsed);
        if (!object) {
          connection.socket.close(3501, "bad request");
          return;
        }
        command = object as ProtocolCommand;
      } catch {
        connection.socket.close(3501, "bad request");
        return;
      }

      if (Object.keys(command).length === 0) {
        // An empty command is the answer to a ping.
        if (connection.connected) {
          clearTimeout(connection.deadline);
        }
        continue;
      }
      const id = command.id;
      const operations = ["connect", "subscribe", "unsubscribe", "publish", "presence", "presence_stats"]
        .filter((key) => Object.hasOwn(command, key));
      const operation = operations[0];
      if (
        operations.length !== 1 || !operation || typeof id !== "number" ||
        !Number.isSafeInteger(id) || id < 1 || id > 0xffff_ffff
      ) {
        connection.socket.close(3501, "bad request");
        return;
      }
      if (operation !== "connect" && !connection.connected) {
        this.sendToConnection(connection, errorReply(id, protocolError(101, "unauthorized")));
        continue;
      }
      this.enqueueCommand(connection, operation, id, command[operation]);
    }
  }

  /**
   * Runs the commands for one channel in the order they arrived, so that an unsubscribe cannot overtake the
   * subscribe before it. Channels do not wait for each other, so one slow provider cannot hold up the rest.
   */
  private enqueueCommand(connection: LiveConnection, operation: string, id: number, body: unknown): void {
    const channel = objectValue(body)?.channel;
    const key = typeof channel === "string" ? channel : "";
    const run = async () => {
      if (!this.connections.has(connection)) {
        return;
      }
      try {
        await this.processCommand(connection, operation, id, body);
      } catch {
        this.sendToConnection(connection, errorReply(id, { ...protocolError(100, "internal server error"), temporary: true }));
      }
    };
    const previous = connection.pendingCommands.get(key);
    const current = previous ? previous.then(run) : run();
    connection.pendingCommands.set(key, current);
    void current.then(() => {
      if (connection.pendingCommands.get(key) === current) {
        connection.pendingCommands.delete(key);
      }
    });
  }

  private async processCommand(
    connection: LiveConnection,
    operation: string,
    id: number,
    body: unknown,
  ): Promise<void> {
    const request = objectValue(body);
    if (!request) {
      this.sendToConnection(connection, errorReply(id, protocolError(107, "bad request")));
      return;
    }

    if (operation === "connect") {
      if (connection.connected) {
        this.sendToConnection(connection, errorReply(id, protocolError(107, "bad request")));
        return;
      }
      connection.connected = true;
      clearTimeout(connection.deadline);
      this.sendToConnection(connection, protocolReply(id, "connect", {
        client: connection.clientId,
        expires: false,
        ttl: 0,
        ping: Math.ceil(this.timings.pingIntervalMs / 1_000),
        pong: true,
        subs: {},
      }));
      if (this.connections.has(connection)) {
        this.startPinging(connection);
      }
      return;
    }

    const rawChannel = request.channel;
    const channel = namespacedChannel(connection.namespace, rawChannel);
    const address = channel ? parseChannel(channel) : null;
    if (!channel || !address) {
      this.sendToConnection(connection, errorReply(id, protocolError(107, "bad request")));
      return;
    }
    const key = channelKey(connection.namespace, channel);

    if (operation === "subscribe") {
      if (connection.subscriptions.has(key)) {
        this.sendToConnection(connection, errorReply(id, protocolError(105, "already subscribed")));
        return;
      }
      if (connection.subscriptions.size + connection.pendingSubscriptions >= LIVE_MAX_SUBSCRIPTIONS_PER_CONNECTION) {
        this.sendToConnection(connection, errorReply(id, protocolError(106, "limit exceeded")));
        return;
      }
      const handler = this.registry.resolve(address);
      if (!handler?.onSubscribe) {
        this.sendToConnection(connection, errorReply(id, protocolError(102, "unknown channel")));
        return;
      }
      connection.pendingSubscriptions += 1;
      let result: LiveSubscribeResult;
      try {
        result = await handler.onSubscribe({
          identity: connection.identity,
          namespace: connection.namespace,
          channel,
          address,
          ...(Object.hasOwn(request, "data") ? { data: request.data } : {}),
        });
      } finally {
        connection.pendingSubscriptions -= 1;
      }
      if (result.status !== "ok") {
        this.sendToConnection(connection, errorReply(id, protocolError(
          result.status === "not-found" ? 102 : 103,
          result.status === "not-found" ? "unknown channel" : "permission denied",
        )));
        return;
      }
      if (!this.connections.has(connection)) {
        return;
      }
      const subscription: LiveSubscription = {
        channel,
        presence: result.presence ?? false,
        joinLeave: result.joinLeave ?? false,
      };
      connection.subscriptions.set(key, subscription);
      const subscribers = this.channels.get(key) ?? new Set<LiveConnection>();
      this.channels.set(key, subscribers);
      subscribers.add(connection);
      if (subscription.joinLeave) {
        this.broadcastMembership(key, "join", connection, connection);
      }
      this.sendToConnection(connection, protocolReply(id, "subscribe", {
        recoverable: false,
        positioned: false,
        ...(result.data === undefined ? {} : { data: result.data }),
      }));
      if (this.connections.has(connection)) {
        this.startStream(key, handler, {
          identity: connection.identity,
          namespace: connection.namespace,
          channel,
          address,
          ...(Object.hasOwn(request, "data") ? { data: request.data } : {}),
        });
      }
      return;
    }

    if (operation === "unsubscribe") {
      this.unsubscribe(connection, key);
      this.sendToConnection(connection, protocolReply(id, "unsubscribe", {}));
      return;
    }

    if (operation === "publish") {
      const result = await this.publish(connection.namespace, channel, request.data, connection.identity);
      if (result.status !== "ok") {
        this.sendToConnection(connection, errorReply(id, protocolError(
          result.status === "not-found" ? 102 : 103,
          result.status === "not-found" ? "unknown channel" : "permission denied",
        )));
        return;
      }
      this.sendToConnection(connection, protocolReply(id, "publish", {}));
      return;
    }

    const subscription = connection.subscriptions.get(key);
    if (!subscription?.presence) {
      this.sendToConnection(connection, errorReply(id, protocolError(108, "not available")));
      return;
    }
    const clients = this.channels.get(key) ?? new Set<LiveConnection>();
    if (operation === "presence_stats") {
      const users = new Set([...clients].map((client) => String(client.identity.user.id)));
      this.sendToConnection(connection, protocolReply(id, "presence_stats", {
        numClients: clients.size,
        numUsers: users.size,
      }));
      return;
    }
    const presence: Record<string, Record<string, unknown>> = {};
    for (const client of clients) {
      presence[client.clientId] = {
        user: String(client.identity.user.id),
        client: client.clientId,
        connInfo: null,
        chanInfo: null,
      };
    }
    this.sendToConnection(connection, protocolReply(id, "presence", { presence }));
  }

  private broadcast(namespace: string, channel: string, data: unknown): void {
    const key = channelKey(namespace, channel);
    for (const connection of this.channels.get(key) ?? []) {
      this.sendToConnection(connection, {
        push: { channel: key, pub: { data } },
      });
    }
  }

  private startStream(key: string, handler: LiveChannelHandler, context: LiveChannelContext): void {
    if (!handler.run || this.streamRuns.has(key)) {
      return;
    }
    const controller = new AbortController();
    this.streamRuns.set(key, controller);
    const runContext: LiveChannelRunContext = {
      ...context,
      signal: controller.signal,
      publish: (data) => {
        if (!controller.signal.aborted) {
          this.broadcast(context.namespace, context.channel, data);
        }
      },
    };
    void this.runStream(handler, runContext)
      .finally(() => {
        if (this.streamRuns.get(key) === controller) {
          this.streamRuns.delete(key);
        }
      });
  }

  private async runStream(handler: LiveChannelHandler, context: LiveChannelRunContext): Promise<void> {
    let fastFailures = 0;
    while (!context.signal.aborted) {
      const startedAt = Date.now();
      try {
        await handler.run!(context);
        return;
      } catch {
        if (context.signal.aborted) {
          return;
        }
        fastFailures = Date.now() - startedAt >= 100 ? 0 : fastFailures + 1;
        const delayMs = fastFailures === 0 ? 0 : Math.min(100 * 2 ** (fastFailures - 1), 5_000);
        if (delayMs > 0) {
          await new Promise<void>((resolve) => {
            const finish = () => {
              clearTimeout(timeout);
              context.signal.removeEventListener("abort", finish);
              resolve();
            };
            const timeout = setTimeout(finish, delayMs);
            context.signal.addEventListener("abort", finish, { once: true });
          });
        }
      }
    }
  }

  private stopStream(key: string): void {
    const controller = this.streamRuns.get(key);
    if (controller) {
      controller.abort();
      this.streamRuns.delete(key);
    }
  }

  private broadcastMembership(
    key: string,
    type: "join" | "leave",
    member: LiveConnection,
    exclude?: LiveConnection,
  ): void {
    const info = {
      user: String(member.identity.user.id),
      client: member.clientId,
      connInfo: null,
      chanInfo: null,
    };
    for (const connection of this.channels.get(key) ?? []) {
      if (connection === exclude || !connection.subscriptions.get(key)?.joinLeave) {
        continue;
      }
      this.sendToConnection(connection, { push: { channel: key, [type]: { info } } });
    }
  }

  private unsubscribe(connection: LiveConnection, key: string): void {
    const subscription = connection.subscriptions.get(key);
    if (!subscription) {
      return;
    }
    connection.subscriptions.delete(key);
    const subscribers = this.channels.get(key);
    subscribers?.delete(connection);
    if (subscribers?.size === 0) {
      this.channels.delete(key);
      this.stopStream(key);
    } else if (subscription.joinLeave) {
      this.broadcastMembership(key, "leave", connection, connection);
    }
  }

  private closeConnection(connection: LiveConnection): void {
    for (const key of [...connection.subscriptions.keys()]) {
      this.unsubscribe(connection, key);
    }
    this.connections.delete(connection);
    clearTimeout(connection.deadline);
    clearInterval(connection.pingTimer);
  }
}

export interface RegisterLiveRoutesOptions {
  app: FastifyInstance;
  authentication: AuthenticationService;
  config: GrafanaConfig;
  resources?: ResourceStore;
  teams?: TeamStore;
  dataSources?: DataSourceStore;
  channels?: LiveChannelRegistry;
  dataSourceStreamProviders?: LiveDataSourceStreamProviderRegistry;
  pluginStreamProviders?: LivePluginStreamProviderRegistry;
  service?: GrafanaLiveService;
  pushProvider?: LivePushProvider;
}

export function registerGrafanaLiveRoutes(options: RegisterLiveRoutesOptions): GrafanaLiveService {
  const { app, authentication, config, resources, teams } = options;
  const limits = normalizeLiveWebSocketLimits(config.live);
  const channels = options.service?.registry ?? options.channels?.clone() ?? new LiveChannelRegistry();
  if (resources && !channels.has("grafana", "dashboard")) {
    channels.register("grafana", "dashboard", dashboardResource(resources, teams));
  }
  const live = options.service ?? new GrafanaLiveService(channels, limits);
  if (options.dataSources && options.dataSourceStreamProviders && !live.registry.hasScope("ds")) {
    live.registry.registerScope("ds", dataSourceStreamHandler(options.dataSources, teams, options.dataSourceStreamProviders));
  }
  if (options.pluginStreamProviders && !live.registry.hasScope("plugin")) {
    live.registry.registerScope("plugin", pluginStreamHandler(options.pluginStreamProviders));
  }
  if (resources && !live.registry.hasScope("watch")) {
    live.registry.registerScope("watch", resourceWatchHandler(resources));
  }
  const defaultPushProvider = options.pushProvider
    ? undefined
    : new InMemoryLivePushProvider((namespace, channel, data) => live.publishServer(namespace, channel, data));
  const pushProvider: LivePushProvider = options.pushProvider ?? defaultPushProvider!;
  if (!live.registry.hasScope("stream")) {
    live.registry.registerScope("stream", defaultPushProvider?.channelHandler ?? {
      onSubscribe: () => ({ status: "ok" }),
      onPublish: () => ({ status: "permission-denied" }),
    });
  }
  const authenticatedRequests = new WeakMap<FastifyRequest, AuthenticatedIdentity>();

  const authenticate = async (request: FastifyRequest): Promise<AuthenticatedIdentity | null> =>
    authentication.authenticateRequest(request, requestAuthorization(request));

  const identityFor = (request: FastifyRequest): AuthenticatedIdentity | null =>
    authenticatedRequests.get(request) ?? null;

  const canPush = async (context: LivePushAuthorizationContext): Promise<boolean> =>
    pushProvider.authorize
      ? pushProvider.authorize(context)
      : context.identity.user.serverAdmin || context.identity.user.organizationRole === "Admin";

  const authorizeUpgrade = (
    namespaceFromPath?: (request: FastifyRequest) => string | undefined,
    pushAddressFromPath?: (request: FastifyRequest) => LivePushAddress,
    enforceConnectionLimit = false,
  ) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      const identity = await authenticate(request);
      if (!identity) {
        return sendUnauthorized(reply, config);
      }
      if (!requestOriginAllowed(request, config)) {
        return reply.code(403).send({ message: "Origin not allowed" });
      }
      const userNamespace = liveNamespace(identity.user.organizationId);
      const requestedNamespace = namespaceFromPath?.(request);
      if (requestedNamespace !== undefined && requestedNamespace !== userNamespace) {
        return reply.code(403).send({ message: "Namespace does not match the authenticated user" });
      }
      if (enforceConnectionLimit && !live.canAcceptConnection(limits.maxConnections)) {
        return limits.maxConnections === 0
          ? reply.code(503).send({ message: "Live connections are disabled" })
          : reply.code(429).send({ message: "Live connection limit reached" });
      }
      const pushAddress = pushAddressFromPath?.(request);
      if (pushAddress) {
        try {
          if (!await canPush({ identity, namespace: userNamespace, ...pushAddress })) {
            return reply.code(403).send({ message: "Permission denied" });
          }
        } catch {
          return reply.code(500).send({ message: "Live stream push failed" });
        }
      }
      authenticatedRequests.set(request, identity);
    };

  const websocketOptions = { websocket: true as const, preValidation: authorizeUpgrade(undefined, undefined, true) };
  app.get("/api/live/ws", websocketOptions, (socket, request) => {
    const identity = identityFor(request);
    if (!identity) {
      socket.close(3507, "permission denied");
      return;
    }
    live.serveWebSocket(socket, identity, liveNamespace(identity.user.organizationId), limits);
  });

  app.get<{ Params: { namespace: string } }>(
    "/apis/live.grafana.app/v1alpha1/namespaces/:namespace/ws",
    {
      websocket: true,
      preValidation: authorizeUpgrade((request) => (request.params as { namespace?: string }).namespace, undefined, true),
    },
    (socket, request) => {
      const identity = identityFor(request);
      if (!identity) {
        socket.close(3507, "permission denied");
        return;
      }
      live.serveWebSocket(socket, identity, (request.params as { namespace: string }).namespace, limits);
    },
  );

  app.get<{ Params: { streamId: string } }>(
    "/api/live/push/:streamId",
    {
      websocket: true,
      preValidation: authorizeUpgrade(undefined, (request) => ({
        protocol: "websocket",
        streamId: (request.params as { streamId: string }).streamId,
      })),
    },
    (socket, request) => {
      const identity = identityFor(request);
      const provider = pushProvider;
      if (!identity || !provider) {
        socket.close(3507, "permission denied");
        return;
      }
      serveLivePushWebSocket(socket, provider, {
        protocol: "websocket",
        identity,
        namespace: liveNamespace(identity.user.organizationId),
        streamId: (request.params as { streamId: string }).streamId,
      }, requestQuery(request));
    },
  );

  app.get<{ Params: { "*": string } }>(
    "/api/live/pipeline/push/*",
    {
      websocket: true,
      preValidation: authorizeUpgrade(undefined, (request) => ({
        protocol: "pipeline-websocket",
        channel: (request.params as { "*": string })["*"],
      })),
    },
    (socket, request) => {
      const identity = identityFor(request);
      const provider = pushProvider;
      if (!identity || !provider) {
        socket.close(3507, "permission denied");
        return;
      }
      serveLivePushWebSocket(socket, provider, {
        protocol: "pipeline-websocket",
        identity,
        namespace: liveNamespace(identity.user.organizationId),
        channel: (request.params as { "*": string })["*"],
      }, requestQuery(request));
    },
  );

  app.get("/apis/live.grafana.app/v1alpha1/", async (_request, reply) => reply.send({
    apiVersion: "v1",
    kind: "APIResourceList",
    groupVersion: "live.grafana.app/v1alpha1",
    resources: [],
  }));

  app.post<{ Body: unknown }>("/api/live/publish", async (request, reply) => {
    const identity = await authenticate(request);
    if (!identity) {
      return sendUnauthorized(reply, config);
    }
    const body = objectValue(request.body);
    const address = parseChannel(body?.channel);
    if (!body || !address || !Object.hasOwn(body, "data")) {
      return reply.code(400).send({ message: "Invalid channel or publication data" });
    }
    const namespace = liveNamespace(identity.user.organizationId);
    const result = await live.publish(namespace, body.channel as string, body.data, identity);
    if (result.status !== "ok") {
      return statusHttpResponse(reply, result.status);
    }
    return reply.send({});
  });

  app.get("/api/live/list", async (request, reply) => {
    const identity = await authenticate(request);
    if (!identity) {
      return sendUnauthorized(reply, config);
    }
    try {
      const channels = await pushProvider.list?.(liveNamespace(identity.user.organizationId)) ?? [];
      return reply.send({ channels });
    } catch {
      return reply.code(500).send({ message: "Failed to list Live streams" });
    }
  });

  app.post<{ Params: { streamId: string } }>(
    "/api/live/push/:streamId",
    { bodyLimit: GRAFANA_LIVE_PUSH_HTTP_BODY_SIZE_LIMIT },
    async (request, reply) => {
      const identity = await authenticate(request);
      if (!identity) {
        return sendUnauthorized(reply, config);
      }
      const provider = pushProvider;

      const authorizationContext: LivePushAuthorizationContext = {
        protocol: "http",
        identity,
        namespace: liveNamespace(identity.user.organizationId),
        streamId: request.params.streamId,
      };
      try {
        if (!await canPush(authorizationContext)) {
          return reply.code(403).send({ message: "Permission denied" });
        }

        const result = await provider.push({
          ...authorizationContext,
          body: request.body,
          ...(request.headers["content-type"] ? { contentType: request.headers["content-type"] } : {}),
          query: requestQuery(request),
        });
        switch (result.status) {
          case "ok":
            return reply.code(200).send();
          case "invalid":
            return reply.code(400).send({ message: "Invalid Live stream data" });
          case "not-found":
            return reply.code(404).send({ message: "Live stream not found" });
          case "permission-denied":
            return reply.code(403).send({ message: "Permission denied" });
          case "failed":
            return reply.code(500).send({ message: "Live stream push failed" });
        }
      } catch {
        return reply.code(500).send({ message: "Live stream push failed" });
      }
    },
  );

  app.get("/api/live/info/*", async (request, reply) => {
    const identity = await authenticate(request);
    if (!identity) {
      return sendUnauthorized(reply, config);
    }
    return reply.code(404).send({ message: "Info is not supported for this channel" });
  });
  return live;
}

export function createDashboardLiveChannelHandler(
  resources: ResourceStore,
  teams?: TeamStore,
): LiveChannelHandler {
  return dashboardResource(resources, teams);
}
