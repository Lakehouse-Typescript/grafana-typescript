import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import test from "node:test";
import { Centrifuge } from "centrifuge";
import type { RawData, WebSocket } from "ws";
import WebSocketClient from "ws";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { DataSourceStore } from "../src/datasources/store.js";
import { UserStore } from "../src/identity/user-store.js";
import {
  LiveDataSourceStreamProviderRegistry,
  GRAFANA_LIVE_PUSH_WEBSOCKET_MESSAGE_SIZE_LIMIT,
  GrafanaLiveService,
  LiveChannelRegistry,
  LivePluginStreamProviderRegistry,
  type LivePushContext,
} from "../src/resources/live.js";
import { dashboardDefinition } from "../src/resources/routes.js";
import { ResourceStore } from "../src/resources/resource-store.js";
import { provisioningGroup, provisioningResourceDefinitions } from "../src/resources/provisioning.js";

function createConfig(): GrafanaConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    rootUrl: "https://grafana.example.test/",
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "live-test" },
    anonymous: { hideVersion: false },
    security: {
      disableInitialAdminCreation: false,
      allowOrganizationCreation: false,
      adminUser: "admin",
      adminPassword: "admin",
      adminEmail: "admin@localhost",
    },
    auth: {
      basicAuthEnabled: true,
      disableLogin: true,
      disableLoginForm: true,
      loginCookieName: "grafana_session",
      secureCookie: false,
      sessionMaximumLifetimeMs: 30 * 24 * 60 * 60 * 1_000,
      sessionMaximumInactiveMs: 7 * 24 * 60 * 60 * 1_000,
    },
    users: {
      allowSignUp: true,
      verifyEmailEnabled: false,
      autoAssignOrg: true,
      autoAssignOrgId: 1,
    },
    dashboards: { minRefreshInterval: "5s" },
    snapshots: { enabled: true, publicMode: true },
    healthCacheMs: 5_000,
  };
}

function authorization(login: string, password: string): string {
  return `Basic ${Buffer.from(`${login}:${password}`).toString("base64")}`;
}

function messageText(raw: RawData): string {
  if (typeof raw === "string") {
    return raw;
  }
  if (Array.isArray(raw)) {
    return Buffer.concat(raw).toString("utf8");
  }
  return Buffer.from(raw).toString("utf8");
}

function nextMessageRaw(socket: WebSocket, label: string, timeoutMs = 15_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      socket.off("message", onMessage);
      reject(new Error(`Timed out waiting for the ${label} WebSocket message`));
    }, timeoutMs);
    const onMessage = (raw: RawData) => {
      clearTimeout(timeout);
      socket.off("message", onMessage);
      resolve(messageText(raw));
    };
    socket.on("message", onMessage);
  });
}

function nextMessage(socket: WebSocket, label: string, timeoutMs = 15_000): Promise<Record<string, unknown>> {
  return nextMessageRaw(socket, label, timeoutMs).then((message) => JSON.parse(message) as Record<string, unknown>);
}

function nextMessageMatching(
  socket: WebSocket,
  label: string,
  matches: (message: Record<string, unknown>) => boolean,
  timeoutMs = 15_000,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      socket.off("message", onMessage);
      reject(new Error(`Timed out waiting for the ${label} WebSocket message`));
    }, timeoutMs);
    const onMessage = (raw: RawData) => {
      const message = JSON.parse(messageText(raw)) as Record<string, unknown>;
      if (!matches(message)) {
        return;
      }
      clearTimeout(timeout);
      socket.off("message", onMessage);
      resolve(message);
    };
    socket.on("message", onMessage);
  });
}

test("serves authenticated Live HTTP routes and dashboard channel publications", async (context) => {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const resources = new ResourceStore(database);
  const config = createConfig();
  await users.ensureInitialAdmin(config.security);
  const viewer = await users.createUser({
    login: "live-viewer",
    email: "live-viewer@example.test",
    password: "viewer-password",
    organizationId: 1,
    role: "Viewer",
  });
  resources.create(dashboardDefinition, "default", {
    apiVersion: "dashboard.grafana.app/v2",
    kind: "Dashboard",
    metadata: { name: "ops-board" },
    spec: { title: "Operations" },
  });
  const app = createGrafanaApp({ config, database, userStore: users, resourceStore: resources });
  context.after(() => app.close());
  await app.ready();

  const unauthorizedList = await app.inject({ method: "GET", url: "/api/live/list" });
  assert.equal(unauthorizedList.statusCode, 401);

  const headers = { authorization: authorization("admin", "admin") };
  const list = await app.inject({ method: "GET", url: "/api/live/list", headers });
  assert.equal(list.statusCode, 200, list.body);
  assert.deepEqual(list.json(), { channels: [] });

  const info = await app.inject({ method: "GET", url: "/api/live/info/grafana/dashboard/uid/ops-board", headers });
  assert.equal(info.statusCode, 404);
  assert.deepEqual(info.json(), { message: "Info is not supported for this channel" });

  const defaultPush = await app.inject({
    method: "POST",
    url: "/api/live/push/metrics",
    headers: { ...headers, "content-type": "text/plain" },
    payload: "temperature,room=lab value=21.5\n",
  });
  assert.equal(defaultPush.statusCode, 200, defaultPush.body);

  const viewerPublish = await app.inject({
    method: "POST",
    url: "/api/live/publish",
    headers: { authorization: authorization(viewer.login, "viewer-password") },
    payload: {
      channel: "grafana/dashboard/uid/ops-board",
      data: { uid: "ops-board", action: "editing-started" },
    },
  });
  assert.equal(viewerPublish.statusCode, 404);

  const socket = await app.injectWS("/api/live/ws", { headers: { ...headers, origin: "https://grafana.example.test" } });
  try {
    const connectReply = nextMessage(socket, "connect reply");
    socket.send(JSON.stringify({ id: 1, connect: { name: "js" } }));
    const connected = await connectReply;
    assert.equal(connected.id, 1);
    assert.equal(typeof (connected.connect as Record<string, unknown>).client, "string");

    const subscribeReply = nextMessage(socket, "subscribe reply");
    socket.send(JSON.stringify({
      id: 2,
      subscribe: { channel: "default/grafana/dashboard/uid/ops-board" },
    }));
    const subscribed = await subscribeReply;
    assert.deepEqual(subscribed, {
      id: 2,
      subscribe: { recoverable: false, positioned: false },
    });

    const publishedEvent = nextMessage(socket, "publication");
    const publishResponse = await app.inject({
      method: "POST",
      url: "/api/live/publish",
      headers,
      payload: {
        channel: "grafana/dashboard/uid/ops-board",
        data: { uid: "ops-board", action: "editing-started", sessionId: "session-1", rv: "4" },
      },
    });
    assert.equal(publishResponse.statusCode, 200, publishResponse.body);
    assert.deepEqual(await publishedEvent, {
      push: {
        channel: "default/grafana/dashboard/uid/ops-board",
        pub: { data: { uid: "ops-board", action: "editing-started", sessionId: "session-1", rv: "4" } },
      },
    });

    const rejectedPublish = await app.inject({
      method: "POST",
      url: "/api/live/publish",
      headers,
      payload: { channel: "grafana/dashboard/uid/missing", data: { uid: "missing", action: "editing-started" } },
    });
    assert.equal(rejectedPublish.statusCode, 404);
  } finally {
    socket.terminate();
  }
});

test("enforces the configured Live WebSocket connection limit and releases closed slots", async (context) => {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const config = createConfig();
  config.live = { maxConnections: 1 };
  await users.ensureInitialAdmin(config.security);
  const live = new GrafanaLiveService(new LiveChannelRegistry());
  const app = createGrafanaApp({ config, database, userStore: users, liveService: live });
  context.after(() => app.close());
  await app.ready();
  const headers = { authorization: authorization("admin", "admin") };

  const first = await app.injectWS("/api/live/ws", { headers });
  assert.equal(live.connectionCount, 1);
  await assert.rejects(
    app.injectWS("/apis/live.grafana.app/v1alpha1/namespaces/default/ws", { headers }),
    /Unexpected server response: 429/,
  );
  assert.equal(live.connectionCount, 1);

  const firstClosed = once(first, "close");
  first.terminate();
  await firstClosed;
  assert.equal(live.connectionCount, 0);

  const namespaced = await app.injectWS("/apis/live.grafana.app/v1alpha1/namespaces/default/ws", { headers });
  assert.equal(live.connectionCount, 1);
  const namespacedClosed = once(namespaced, "close");
  namespaced.terminate();
  await namespacedClosed;
  assert.equal(live.connectionCount, 0);
});

test("disables regular Live WebSockets at zero while keeping managed-stream push available", async (context) => {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const config = createConfig();
  config.live = { maxConnections: 0 };
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({ config, database, userStore: users });
  context.after(() => app.close());
  await app.ready();
  const headers = { authorization: authorization("admin", "admin") };

  await assert.rejects(app.injectWS("/api/live/ws", { headers }), /Unexpected server response: 503/);
  await assert.rejects(
    app.injectWS("/apis/live.grafana.app/v1alpha1/namespaces/default/ws", { headers }),
    /Unexpected server response: 503/,
  );

  const pushed = await app.inject({
    method: "POST",
    url: "/api/live/push/metrics",
    headers: { ...headers, "content-type": "text/plain" },
    payload: "cpu,host=node-1 value=42i\n",
  });
  assert.equal(pushed.statusCode, 200, pushed.body);

  const pushSocket = await app.injectWS("/api/live/push/metrics", { headers });
  const pushSocketClosed = once(pushSocket, "close");
  pushSocket.terminate();
  await pushSocketClosed;
});

test("disconnects a Live WebSocket when outbound data would exceed its configured queue limit", async (context) => {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const config = createConfig();
  config.live = { clientQueueMaxSize: 1_024 };
  await users.ensureInitialAdmin(config.security);
  const channels = new LiveChannelRegistry().register("grafana", "dashboard", {
    onSubscribe: () => ({ status: "ok" }),
  });
  const live = new GrafanaLiveService(channels);
  const app = createGrafanaApp({ config, database, userStore: users, liveService: live });
  context.after(async () => {
    for (const serverSocket of app.websocketServer.clients) {
      serverSocket.terminate();
    }
    await app.close();
  });
  await app.ready();
  const socket = await app.injectWS("/api/live/ws", {
    headers: { authorization: authorization("admin", "admin") },
  });

  const connectReply = nextMessage(socket, "queue limit connect reply");
  socket.send(JSON.stringify({ id: 1, connect: {} }));
  await connectReply;
  const subscribeReply = nextMessage(socket, "queue limit subscribe reply");
  socket.send(JSON.stringify({ id: 2, subscribe: { channel: "default/grafana/dashboard/uid/test" } }));
  await subscribeReply;

  const [serverSocket] = app.websocketServer.clients;
  assert.ok(serverSocket);
  Object.defineProperty(serverSocket, "bufferedAmount", { configurable: true, get: () => 900 });
  const closed = once(socket, "close");
  live.publishServer("default", "grafana/dashboard/uid/test", { message: "x".repeat(200) });
  const [code] = await closed;
  assert.equal(code, 1013);
  assert.equal(live.connectionCount, 0);
});

test("does not start a Live stream when its subscribe reply exceeds the client queue limit", async (context) => {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const config = createConfig();
  config.live = { clientQueueMaxSize: 256 };
  await users.ensureInitialAdmin(config.security);
  let streamStarts = 0;
  const channels = new LiveChannelRegistry().register("grafana", "dashboard", {
    onSubscribe: () => ({ status: "ok", data: "x".repeat(512) }),
    run: () => {
      streamStarts += 1;
    },
  });
  const live = new GrafanaLiveService(channels);
  const app = createGrafanaApp({ config, database, userStore: users, liveService: live });
  context.after(async () => {
    for (const serverSocket of app.websocketServer.clients) {
      serverSocket.terminate();
    }
    await app.close();
  });
  await app.ready();
  const socket = await app.injectWS("/api/live/ws", {
    headers: { authorization: authorization("admin", "admin") },
  });
  const connectReply = nextMessage(socket, "queue limit stream connect reply");
  socket.send(JSON.stringify({ id: 1, connect: {} }));
  await connectReply;

  const closed = once(socket, "close");
  socket.send(JSON.stringify({ id: 2, subscribe: { channel: "default/grafana/dashboard/uid/test" } }));
  const [code] = await closed;
  assert.equal(code, 1013);
  assert.equal(streamStarts, 0);
  assert.equal(live.connectionCount, 0);
});

test("converts Influx pushes into cached and published Live data frames", async (context) => {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const config = createConfig();
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({ config, database, userStore: users });
  context.after(() => app.close());
  await app.ready();
  const headers = { authorization: authorization("admin", "admin") };

  const initialPush = await app.inject({
    method: "POST",
    url: "/api/live/push/metrics",
    headers: { ...headers, "content-type": "text/plain" },
    payload: "cpu,host=node-1,a=lower,A=upper healthy=true,count=2i,note=\"NaN\",usage=20.5 1651498849000000000\n",
  });
  assert.equal(initialPush.statusCode, 200, initialPush.body);

  const streamList = await app.inject({ method: "GET", url: "/api/live/list", headers });
  assert.equal(streamList.statusCode, 200, streamList.body);
  assert.deepEqual(streamList.json().channels.map((channel: { channel: string; minute_rate: number }) => ({
    channel: channel.channel,
    minute_rate: channel.minute_rate,
  })), [{ channel: "stream/metrics/cpu", minute_rate: 1 }]);

  const socket = await app.injectWS("/api/live/ws", { headers });
  try {
    const connectReply = nextMessage(socket, "built-in stream connect reply");
    socket.send(JSON.stringify({ id: 1, connect: {} }));
    await connectReply;

    const subscribeReply = nextMessage(socket, "built-in stream subscribe reply");
    socket.send(JSON.stringify({
      id: 2,
      subscribe: { channel: "default/stream/metrics/cpu" },
    }));
    assert.deepEqual(await subscribeReply, {
      id: 2,
      subscribe: {
        recoverable: false,
        positioned: false,
        data: {
          schema: {
            name: "cpu",
            fields: [
              { name: "labels", type: "string", typeInfo: { frame: "string" } },
              { name: "time", type: "time", typeInfo: { frame: "time.Time" } },
              { name: "count", type: "number", typeInfo: { frame: "int64", nullable: true } },
              { name: "healthy", type: "boolean", typeInfo: { frame: "bool", nullable: true } },
              { name: "note", type: "number", typeInfo: { frame: "float64", nullable: true } },
              { name: "usage", type: "number", typeInfo: { frame: "float64", nullable: true } },
            ],
          },
          data: { values: [["A=upper, a=lower, host=node-1"], [1651498849000], [2], [true], [null], [20.5]] },
        },
      },
    });

    const publication = nextMessage(socket, "built-in stream publication");
    const nextPush = await app.inject({
      method: "POST",
      url: "/api/live/push/metrics",
      headers: { ...headers, "content-type": "text/plain" },
      payload: "cpu,host=node-1,a=lower,A=upper healthy=false,count=3i,note=\"reading\",usage=21.5 1651498850000000000\n",
    });
    assert.equal(nextPush.statusCode, 200, nextPush.body);
    assert.deepEqual(await publication, {
      push: {
        channel: "default/stream/metrics/cpu",
        pub: {
          data: {
            schema: {
              name: "cpu",
              fields: [
                { name: "labels", type: "string", typeInfo: { frame: "string" } },
                { name: "time", type: "time", typeInfo: { frame: "time.Time" } },
                { name: "count", type: "number", typeInfo: { frame: "int64", nullable: true } },
                { name: "healthy", type: "boolean", typeInfo: { frame: "bool", nullable: true } },
                { name: "note", type: "string", typeInfo: { frame: "string", nullable: true } },
                { name: "usage", type: "number", typeInfo: { frame: "float64", nullable: true } },
              ],
            },
            data: { values: [["A=upper, a=lower, host=node-1"], [1651498850000], [3], [false], ["reading"], [21.5]] },
          },
        },
      },
    });

    const exactIntegerPublication = nextMessageRaw(socket, "exact int64 publication");
    const exactIntegerPush = await app.inject({
      method: "POST",
      url: "/api/live/push/metrics",
      headers: { ...headers, "content-type": "text/plain" },
      payload: 'cpu,host=node-1,a=lower,A=upper healthy=false,count=9007199254740993i,note="reading",usage=21.5 1651498851000000000\n',
    });
    assert.equal(exactIntegerPush.statusCode, 200, exactIntegerPush.body);
    assert.match(await exactIntegerPublication, /\[9007199254740993\]/);
  } finally {
    socket.terminate();
  }
});

test("combines wide Influx metrics with matching measurements and timestamps", async (context) => {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const config = createConfig();
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({ config, database, userStore: users });
  context.after(() => app.close());
  await app.ready();
  const headers = { authorization: authorization("admin", "admin") };
  const socket = await app.injectWS("/api/live/ws", { headers });
  try {
    const connected = nextMessage(socket, "wide frame connect reply");
    socket.send(JSON.stringify({ id: 1, connect: {} }));
    await connected;

    const subscribed = nextMessage(socket, "wide frame subscribe reply");
    socket.send(JSON.stringify({
      id: 2,
      subscribe: { channel: "default/stream/metrics/cpu" },
    }));
    assert.deepEqual(await subscribed, {
      id: 2,
      subscribe: { recoverable: false, positioned: false },
    });

    const publication = nextMessage(socket, "combined wide frame");
    const pushed = await app.inject({
      method: "POST",
      url: "/api/live/push/metrics?gf_live_frame_format=wide",
      headers: { ...headers, "content-type": "text/plain" },
      payload: "cpu,z=1 value=1i -1000001\ncpu,a=2 ratio=2.5 -1000001\n",
    });
    assert.equal(pushed.statusCode, 200, pushed.body);
    assert.deepEqual(await publication, {
      push: {
        channel: "default/stream/metrics/cpu",
        pub: {
          data: {
            schema: {
              name: "cpu",
              fields: [
                { name: "time", type: "time", typeInfo: { frame: "time.Time" } },
                { name: "value", type: "number", typeInfo: { frame: "int64", nullable: true }, labels: { z: "1" } },
                { name: "ratio", type: "number", typeInfo: { frame: "float64", nullable: true }, labels: { a: "2" } },
              ],
            },
            data: { values: [[-2], [1], [2.5]] },
          },
        },
      },
    });

    const invalid = await app.inject({
      method: "POST",
      url: "/api/live/push/metrics?gf_live_frame_format=wide",
      headers: { ...headers, "content-type": "text/plain" },
      payload: 'cpu value="unfinished -1000001\n',
    });
    assert.equal(invalid.statusCode, 400);
  } finally {
    socket.terminate();
  }
});

test("routes managed-stream pushes through an authorized provider", async (context) => {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const config = createConfig();
  await users.ensureInitialAdmin(config.security);
  const viewer = await users.createUser({
    login: "push-viewer",
    email: "push-viewer@example.test",
    password: "viewer-password",
    organizationId: 1,
    role: "Viewer",
  });
  const pushed: LivePushContext[] = [];
  const app = createGrafanaApp({
    config,
    database,
    userStore: users,
    livePushProvider: {
      list: (namespace) => [{ id: "metrics", namespace }],
      authorize: ({ identity }) => identity.user.organizationRole === "Admin" || identity.user.serverAdmin,
      push: (request) => {
        pushed.push(request);
        return request.streamId === "invalid" ? { status: "invalid" } : { status: "ok" };
      },
    },
  });
  context.after(() => app.close());
  await app.ready();

  const list = await app.inject({
    method: "GET",
    url: "/api/live/list",
    headers: { authorization: authorization("admin", "admin") },
  });
  assert.equal(list.statusCode, 200, list.body);
  assert.deepEqual(list.json(), { channels: [{ id: "metrics", namespace: "default" }] });

  const viewerPush = await app.inject({
    method: "POST",
    url: "/api/live/push/metrics",
    headers: { authorization: authorization(viewer.login, "viewer-password"), "content-type": "text/plain" },
    payload: "temperature,room=lab value=21.5 1651498849000000000\n",
  });
  assert.equal(viewerPush.statusCode, 403);
  assert.equal(pushed.length, 0);

  const push = await app.inject({
    method: "POST",
    url: "/api/live/push/metrics?format=influx&precision=ns",
    headers: { authorization: authorization("admin", "admin"), "content-type": "text/plain" },
    payload: "temperature,room=lab value=21.5 1651498849000000000\n",
  });
  assert.equal(push.statusCode, 200, push.body);
  assert.equal(push.body, "");
  const pushContext = pushed[0];
  assert.ok(pushContext);
  assert.equal(pushContext.identity.user.login, "admin");
  assert.deepEqual({
    protocol: pushContext.protocol,
    namespace: pushContext.namespace,
    streamId: pushContext.streamId,
    body: pushContext.body,
    contentType: pushContext.contentType,
    query: pushContext.query,
  }, {
    protocol: "http",
    namespace: "default",
    streamId: "metrics",
    body: "temperature,room=lab value=21.5 1651498849000000000\n",
    contentType: "text/plain",
    query: { format: "influx", precision: "ns" },
  });

  const invalid = await app.inject({
    method: "POST",
    url: "/api/live/push/invalid",
    headers: { authorization: authorization("admin", "admin"), "content-type": "text/plain" },
    payload: "bad line protocol",
  });
  assert.equal(invalid.statusCode, 400);
  assert.deepEqual(invalid.json(), { message: "Invalid Live stream data" });

  const oversized = await app.inject({
    method: "POST",
    url: "/api/live/push/metrics",
    headers: { authorization: authorization("admin", "admin"), "content-type": "text/plain" },
    payload: "x".repeat(500 * 1024 + 1),
  });
  assert.equal(oversized.statusCode, 413);
  assert.equal(pushed.length, 2);
});

test("serves managed-stream and pipeline Live push WebSocket routes", async (context) => {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const config = createConfig();
  await users.ensureInitialAdmin(config.security);
  const viewer = await users.createUser({
    login: "push-ws-viewer",
    email: "push-ws-viewer@example.test",
    password: "viewer-password",
    organizationId: 1,
    role: "Viewer",
  });
  const pushEvents = new EventEmitter();
  const app = createGrafanaApp({
    config,
    database,
    userStore: users,
    livePushProvider: {
      push: (request) => {
        pushEvents.emit("push", request);
        return { status: "ok" };
      },
    },
  });
  context.after(() => app.close());
  await app.ready();

  await assert.rejects(
    app.injectWS("/api/live/push/metrics", {
      headers: {
        authorization: authorization(viewer.login, "viewer-password"),
        origin: "https://grafana.example.test",
      },
    }),
    /Unexpected server response: 403/,
  );
  await assert.rejects(
    app.injectWS("/api/live/pipeline/push/grafana/dashboard/uid/ops-board", {
      headers: {
        authorization: authorization(viewer.login, "viewer-password"),
        origin: "https://grafana.example.test",
      },
    }),
    /Unexpected server response: 403/,
  );

  const headers = {
    authorization: authorization("admin", "admin"),
    origin: "https://grafana.example.test",
  };
  const streamSocket = await app.injectWS("/api/live/push/metrics?format=influx", { headers });
  const pipelineSocket = await app.injectWS(
    "/api/live/pipeline/push/grafana/dashboard/uid/ops-board?format=json",
    { headers },
  );
  try {
    const streamPush = once(pushEvents, "push") as Promise<[LivePushContext]>;
    streamSocket.send(Buffer.from("temperature,room=lab value=21.5\n"));
    const [streamContext] = await streamPush;
    assert.equal(streamContext.protocol, "websocket");
    assert.equal(streamContext.namespace, "default");
    assert.equal(streamContext.streamId, "metrics");
    assert.equal(streamContext.body.toString(), "temperature,room=lab value=21.5\n");
    assert.deepEqual(streamContext.query, { format: "influx" });

    const pipelinePush = once(pushEvents, "push") as Promise<[LivePushContext]>;
    pipelineSocket.send(Buffer.from('{"values":[1,2,3]}'));
    const [pipelineContext] = await pipelinePush;
    assert.equal(pipelineContext.protocol, "pipeline-websocket");
    assert.equal(pipelineContext.namespace, "default");
    assert.equal(pipelineContext.channel, "grafana/dashboard/uid/ops-board");
    assert.equal(pipelineContext.body.toString(), '{"values":[1,2,3]}');
    assert.deepEqual(pipelineContext.query, { format: "json" });

    const oversizedClose = new Promise<number>((resolve) => {
      streamSocket.once("close", (code) => resolve(code));
    });
    streamSocket.send(Buffer.alloc(GRAFANA_LIVE_PUSH_WEBSOCKET_MESSAGE_SIZE_LIMIT + 1));
    assert.equal(await oversizedClose, 1009);
  } finally {
    streamSocket.terminate();
    pipelineSocket.terminate();
  }
});

test("enforces Live WebSocket origin and namespace access", async (context) => {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const config = createConfig();
  await users.ensureInitialAdmin(config.security);
  const admin = users.getProfileByLoginOrEmail("admin");
  assert.ok(admin);
  const otherOrganization = users.createOrganization("Other organization", admin.id);
  await users.createUser({
    login: "other-org-user",
    email: "other-org-user@example.test",
    password: "other-password",
    organizationId: otherOrganization.id,
    role: "Viewer",
  });
  const liveService = new GrafanaLiveService(new LiveChannelRegistry().register("custom.scope", "stream.name", {
    onSubscribe: () => ({ status: "ok" }),
  }));
  const app = createGrafanaApp({ config, database, userStore: users, liveService });
  context.after(() => app.close());
  await app.ready();

  await assert.rejects(
    app.injectWS("/api/live/ws", {
      headers: { authorization: authorization("admin", "admin"), origin: "https://other.example.test" },
    }),
    /Unexpected server response: 403/,
  );
  await assert.rejects(
    app.injectWS("/apis/live.grafana.app/v1alpha1/namespaces/default/ws", {
      headers: { authorization: authorization("other-org-user", "other-password") },
    }),
    /Unexpected server response: 403/,
  );

  const nativeSocket = await app.injectWS("/apis/live.grafana.app/v1alpha1/namespaces/org-2/ws", {
    headers: { authorization: authorization("other-org-user", "other-password") },
  });
  try {
    const connected = nextMessage(nativeSocket, "native connect reply");
    nativeSocket.send(JSON.stringify({ id: 1, connect: {} }));
    assert.equal((await connected).id, 1);

    const subscribed = nextMessage(nativeSocket, "native subscribe reply");
    nativeSocket.send(JSON.stringify({
      id: 2,
      subscribe: { channel: "org-2/custom.scope/stream.name/live-test" },
    }));
    assert.deepEqual(await subscribed, {
      id: 2,
      subscribe: { recoverable: false, positioned: false },
    });

    const publication = nextMessage(nativeSocket, "native publication");
    liveService.publishServer("org-2", "custom.scope/stream.name/live-test", { value: 42 });
    assert.deepEqual(await publication, {
      push: {
        channel: "org-2/custom.scope/stream.name/live-test",
        pub: { data: { value: 42 } },
      },
    });
  } finally {
    nativeSocket.terminate();
  }
});

test("accepts subscriptions from the Centrifuge JavaScript client", async (context) => {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const resources = new ResourceStore(database);
  const config = createConfig();
  await users.ensureInitialAdmin(config.security);
  resources.create(dashboardDefinition, "default", {
    apiVersion: "dashboard.grafana.app/v2",
    kind: "Dashboard",
    metadata: { name: "client-board" },
    spec: { title: "Client board" },
  });
  const app = createGrafanaApp({ config, database, userStore: users, resourceStore: resources });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  assert.ok(address && typeof address !== "string");
  const auth = authorization("admin", "admin");
  const AuthorizedWebSocket = class extends WebSocketClient {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols, { headers: { authorization: auth, origin: "https://grafana.example.test" } });
    }
  };
  const client = new Centrifuge(`ws://127.0.0.1:${address.port}/api/live/ws`, { websocket: AuthorizedWebSocket, timeout: 15_000 });
  context.after(async () => {
    client.disconnect();
    await app.close();
  });

  const connected = new Promise<void>((resolve, reject) => {
    client.on("connected", () => resolve());
    client.on("error", (event) => reject(event.error));
  });
  client.connect();
  await connected;

  const subscription = client.newSubscription("default/grafana/dashboard/uid/client-board");
  const subscribed = new Promise<void>((resolve, reject) => {
    subscription.on("subscribed", () => resolve());
    subscription.on("error", (event) => reject(event.error));
  });
  const publication = new Promise<unknown>((resolve) => {
    subscription.on("publication", (event) => resolve(event.data));
  });
  subscription.subscribe();
  await subscribed;
  const presence = await subscription.presence();
  assert.equal(Object.keys(presence.clients).length, 1);

  const response = await app.inject({
    method: "POST",
    url: "/api/live/publish",
    headers: { authorization: auth },
    payload: {
      channel: "grafana/dashboard/uid/client-board",
      data: { uid: "client-board", action: "editing-started", sessionId: "sdk-session" },
    },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(await publication, {
    uid: "client-board",
    action: "editing-started",
    sessionId: "sdk-session",
  });
});

test("routes Live datasource and plugin channels through typed stream providers", async (context) => {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const dataSources = new DataSourceStore(database, "live-test-secret-key-with-32-bytes");
  const config = createConfig();
  await users.ensureInitialAdmin(config.security);
  const dataSource = dataSources.create(1, {
    uid: "live-test-datasource",
    name: "Live test datasource",
    type: "live-demo",
    secureJsonData: { token: "live-secret-token" },
  });
  const viewer = await users.createUser({
    login: "live-stream-viewer",
    email: "live-stream-viewer@example.test",
    password: "viewer-password",
    organizationId: 1,
    role: "Viewer",
  });
  dataSources.setAccessGrant(dataSource.uid, 1, {
    subjectKind: "role",
    subjectId: "Viewer",
    permission: "",
  });

  const datasourceContexts: Array<{ pluginId: string; token: string | undefined }> = [];
  let resolveStreamStarted!: (signal: AbortSignal) => void;
  const streamStarted = new Promise<AbortSignal>((resolve) => {
    resolveStreamStarted = resolve;
  });
  let runInvocationCount = 0;
  const dataSourceProviders = new LiveDataSourceStreamProviderRegistry().register("live-demo", {
    onSubscribe(streamContext) {
      datasourceContexts.push({
        pluginId: streamContext.pluginId,
        token: streamContext.secureJsonData.token,
      });
      return { status: "ok", data: { initial: true } };
    },
    onPublish(streamContext) {
      return { status: "ok", broadcast: true, data: streamContext.data };
    },
    run(streamContext) {
      runInvocationCount += 1;
      if (runInvocationCount === 1) {
        throw new Error("temporary stream failure");
      }
      streamContext.publish({ frame: 1 });
      resolveStreamStarted(streamContext.signal);
      return new Promise<void>((resolve) => {
        streamContext.signal.addEventListener("abort", resolve, { once: true });
      });
    },
  });
  let pluginId: string | undefined;
  const pluginProviders = new LivePluginStreamProviderRegistry().register("live.demo-plugin", {
    onSubscribe(streamContext) {
      pluginId = streamContext.pluginId;
      return { status: "ok", data: { plugin: true } };
    },
  });
  const app = createGrafanaApp({
    config,
    database,
    userStore: users,
    dataSourceStore: dataSources,
    liveDataSourceStreamProviderRegistry: dataSourceProviders,
    livePluginStreamProviderRegistry: pluginProviders,
  });
  context.after(() => app.close());
  await app.ready();

  const adminHeaders = { authorization: authorization("admin", "admin") };
  const socket = await app.injectWS("/api/live/ws", { headers: adminHeaders });
  let secondSocket: WebSocket | undefined;
  try {
    const connected = nextMessage(socket, "typed stream connect reply");
    socket.send(JSON.stringify({ id: 1, connect: {} }));
    await connected;

    const pluginSubscribed = nextMessage(socket, "plugin stream subscribe reply");
    socket.send(JSON.stringify({ id: 2, subscribe: { channel: "default/plugin/live.demo-plugin/events" } }));
    assert.deepEqual(await pluginSubscribed, {
      id: 2,
      subscribe: { recoverable: false, positioned: false, data: { plugin: true } },
    });
    assert.equal(pluginId, "live.demo-plugin");

    const streamFramePromise = nextMessageMatching(socket, "datasource stream frame", (message) => {
      const push = message.push;
      return Boolean(push && typeof push === "object");
    });
    const dataSourceSubscribed = nextMessage(socket, "datasource stream subscribe reply");
    socket.send(JSON.stringify({ id: 3, subscribe: { channel: `default/ds/${dataSource.uid}/measurements` } }));
    assert.deepEqual(await dataSourceSubscribed, {
      id: 3,
      subscribe: { recoverable: false, positioned: false, data: { initial: true } },
    });
    assert.deepEqual(datasourceContexts, [{ pluginId: "live-demo", token: "live-secret-token" }]);

    const runSignal = await streamStarted;
    const streamFrame = await streamFramePromise;
    assert.deepEqual(streamFrame, {
      push: { channel: `default/ds/${dataSource.uid}/measurements`, pub: { data: { frame: 1 } } },
    });
    assert.equal(runSignal.aborted, false);

    secondSocket = await app.injectWS("/api/live/ws", { headers: adminHeaders });
    const secondConnected = nextMessage(secondSocket, "second stream connect reply");
    secondSocket.send(JSON.stringify({ id: 1, connect: {} }));
    await secondConnected;
    const secondSubscribed = nextMessage(secondSocket, "second datasource stream subscribe reply");
    secondSocket.send(JSON.stringify({ id: 2, subscribe: { channel: `default/ds/${dataSource.uid}/measurements` } }));
    assert.deepEqual(await secondSubscribed, {
      id: 2,
      subscribe: { recoverable: false, positioned: false, data: { initial: true } },
    });
    assert.equal(runInvocationCount, 2);
    assert.equal(datasourceContexts.length, 2);

    const published = nextMessage(socket, "datasource stream publication");
    const publishReply = nextMessageMatching(socket, "datasource stream publish reply", (message) => message.id === 4);
    socket.send(JSON.stringify({
      id: 4,
      publish: { channel: `default/ds/${dataSource.uid}/measurements`, data: { frame: 2 } },
    }));
    assert.deepEqual(await published, {
      push: { channel: `default/ds/${dataSource.uid}/measurements`, pub: { data: { frame: 2 } } },
    });
    assert.deepEqual(await publishReply, { id: 4, publish: {} });

    const unsubscribed = nextMessage(socket, "datasource stream unsubscribe reply");
    socket.send(JSON.stringify({ id: 5, unsubscribe: { channel: `default/ds/${dataSource.uid}/measurements` } }));
    assert.deepEqual(await unsubscribed, { id: 5, unsubscribe: {} });
    assert.equal(runSignal.aborted, false);

    const lastUnsubscribed = nextMessage(secondSocket, "last datasource stream unsubscribe reply");
    secondSocket.send(JSON.stringify({ id: 3, unsubscribe: { channel: `default/ds/${dataSource.uid}/measurements` } }));
    assert.deepEqual(await lastUnsubscribed, { id: 3, unsubscribe: {} });
    assert.equal(runSignal.aborted, true);
  } finally {
    secondSocket?.terminate();
    socket.terminate();
  }

  const deniedSocket = await app.injectWS("/api/live/ws", {
    headers: { authorization: authorization(viewer.login, "viewer-password") },
  });
  try {
    const connected = nextMessage(deniedSocket, "denied datasource connect reply");
    deniedSocket.send(JSON.stringify({ id: 1, connect: {} }));
    await connected;
    const denied = nextMessage(deniedSocket, "denied datasource subscribe reply");
    deniedSocket.send(JSON.stringify({ id: 2, subscribe: { channel: `default/ds/${dataSource.uid}/measurements` } }));
    assert.deepEqual(await denied, {
      id: 2,
      error: { code: 103, message: "permission denied" },
    });
    assert.equal(datasourceContexts.length, 2);
  } finally {
    deniedSocket.terminate();
  }
});

test("streams provisioned resource changes through Grafana Live watch channels", async (context) => {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const resources = new ResourceStore(database);
  const config = createConfig();
  await users.ensureInitialAdmin(config.security);
  const admin = users.getProfileByLoginOrEmail("admin");
  assert.ok(admin);
  const viewer = await users.createUser({
    login: "resource-watch-viewer",
    email: "resource-watch-viewer@example.test",
    password: "viewer-password",
    organizationId: 1,
    role: "Viewer",
  });
  const definition = provisioningResourceDefinitions.find((candidate) =>
    candidate.version === "v1beta1" && candidate.resource === "connections"
  );
  assert.ok(definition);

  const app = createGrafanaApp({ config, database, userStore: users, resourceStore: resources });
  context.after(() => app.close());
  await app.ready();
  const discovery = await app.inject({ method: "GET", url: `/apis/${provisioningGroup}/v1beta1/` });
  const connectionResource = discovery.json().resources.find((resource: { name: string }) => resource.name === "connections");
  assert.ok(connectionResource?.verbs.includes("watch"));
  const resourceVersion = resources.list(definition, "default").resourceVersion;
  const created = resources.create(definition, "default", {
    apiVersion: `${provisioningGroup}/v1beta1`,
    kind: "Connection",
    metadata: { name: "github" },
    spec: { title: "GitHub", type: "githubOAuth" },
  });

  const channel = `watch/${provisioningGroup}/v1beta1/connections=github/${admin.uid}`;
  const namespacedChannel = `default/${channel}`;
  const socket = await app.injectWS("/api/live/ws", {
    headers: { authorization: authorization("admin", "admin") },
  });
  try {
    const connected = nextMessage(socket, "resource watch connect reply");
    socket.send(JSON.stringify({ id: 1, connect: {} }));
    await connected;
    const createPublication = nextMessageMatching(socket, "resource watch create event", (message) => {
      const push = message.push;
      return Boolean(push && typeof push === "object");
    });
    const subscribed = nextMessage(socket, "resource watch subscribe reply");
    socket.send(JSON.stringify({
      id: 2,
      subscribe: { channel: namespacedChannel, data: { resourceVersion } },
    }));
    assert.deepEqual(await subscribed, { id: 2, subscribe: { recoverable: false, positioned: false } });

    assert.deepEqual(await createPublication, {
      push: {
        channel: namespacedChannel,
        pub: { data: { type: "ADDED", object: created } },
      },
    });

    const updatePublication = nextMessage(socket, "resource watch update event");
    const updated = resources.replace(definition, "default", "github", {
      apiVersion: `${provisioningGroup}/v1beta1`,
      kind: "Connection",
      metadata: { name: "github", resourceVersion: created.metadata.resourceVersion },
      spec: { title: "GitHub updated", type: "githubOAuth" },
    }).resource;
    assert.deepEqual(await updatePublication, {
      push: {
        channel: namespacedChannel,
        pub: { data: { type: "MODIFIED", object: updated } },
      },
    });

    const deletePublication = nextMessage(socket, "resource watch delete event");
    const deleted = resources.delete(definition, "default", "github");
    assert.deepEqual(await deletePublication, {
      push: {
        channel: namespacedChannel,
        pub: { data: { type: "DELETED", object: deleted } },
      },
    });
  } finally {
    socket.terminate();
  }

  const viewerSocket = await app.injectWS("/api/live/ws", {
    headers: { authorization: authorization(viewer.login, "viewer-password") },
  });
  try {
    const connected = nextMessage(viewerSocket, "resource watch viewer connect reply");
    viewerSocket.send(JSON.stringify({ id: 1, connect: {} }));
    await connected;
    const denied = nextMessage(viewerSocket, "resource watch viewer subscribe reply");
    viewerSocket.send(JSON.stringify({ id: 2, subscribe: { channel: namespacedChannel } }));
    assert.deepEqual(await denied, {
      id: 2,
      error: { code: 103, message: "permission denied" },
    });
  } finally {
    viewerSocket.terminate();
  }
});

test("shuts down without waiting for WebSocket clients that do not answer", async () => {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const config = createConfig();
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({ config, database, userStore: users });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  assert.ok(address && typeof address !== "string");
  const client = new WebSocketClient(`ws://127.0.0.1:${address.port}/api/live/ws`, {
    headers: { authorization: authorization("admin", "admin"), origin: `http://127.0.0.1:${address.port}` },
  });
  await once(client, "open");
  client.pause();
  client.on("error", () => {});

  const startedAt = Date.now();
  await app.close();
  assert.ok(Date.now() - startedAt < 10_000, `closing took ${Date.now() - startedAt} ms`);
  client.terminate();
});
