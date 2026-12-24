import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import websocket from "@fastify/websocket";
import Fastify from "fastify";
import type { WebSocket } from "ws";

import type { GrafanaConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import type { AuthenticatedIdentity, AuthenticationService } from "../src/identity/authentication.js";
import {
  GrafanaLiveService,
  LiveChannelRegistry,
  registerGrafanaLiveRoutes,
  type LiveChannelHandler,
  type LiveConnectionTimings,
} from "../src/resources/live.js";
import { InMemoryLivePushProvider } from "../src/resources/live-streams.js";
import { provisioningGroup } from "../src/resources/provisioning.js";
import { ResourceStore } from "../src/resources/resource-store.js";

type Message = Record<string, unknown>;

const identity = {
  method: "basic",
  user: { id: 1, uid: "user-1", organizationId: 1, organizationRole: "Admin", serverAdmin: true },
} as unknown as AuthenticatedIdentity;

class FakeSocket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  closed: { code: number; reason: string } | undefined;
  readonly sent: Message[] = [];

  send(payload: string): void {
    this.sent.push(JSON.parse(payload) as Message);
  }

  close(code: number, reason: string): void {
    if (!this.closed) {
      this.closed = { code, reason };
      this.readyState = 3;
      this.emit("close");
    }
  }

  receive(...commands: Message[]): void {
    this.emit("message", Buffer.from(commands.map((command) => JSON.stringify(command)).join("\n")), false);
  }

  reply(id: number): Message | undefined {
    return this.sent.find((message) => message.id === id);
  }
}

function connect(handler: LiveChannelHandler = {}, timings: Partial<LiveConnectionTimings> = {}) {
  const service = new GrafanaLiveService(new LiveChannelRegistry().registerScope("test", handler), {}, timings);
  const socket = new FakeSocket();
  service.serveWebSocket(socket as unknown as WebSocket, identity, "default");
  return { service, socket };
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, "Timed out waiting for a condition");
    await delay(2);
  }
}

test("drops a Live connection that stops answering pings", async () => {
  const { service, socket } = connect({}, { pingIntervalMs: 20, pongTimeoutMs: 15 });
  socket.receive({ id: 1, connect: {} });
  assert.deepEqual((socket.reply(1)?.connect as Message).ping, 1);
  assert.equal((socket.reply(1)?.connect as Message).pong, true);

  await until(() => socket.closed !== undefined);
  assert.deepEqual(socket.sent.at(-1), {});
  assert.deepEqual(socket.closed, { code: 3012, reason: "no pong" });
  assert.equal(service.connectionCount, 0);
});

test("keeps a Live connection that answers pings", async () => {
  const { service, socket } = connect({}, { pingIntervalMs: 40, pongTimeoutMs: 35 });
  const send = socket.send.bind(socket);
  socket.send = (payload) => {
    send(payload);
    if (payload === "{}") {
      socket.receive({});
    }
  };
  socket.receive({ id: 1, connect: {} });
  await until(() => socket.sent.length >= 5);
  assert.equal(socket.closed, undefined);
  assert.equal(service.connectionCount, 1);
  socket.close(1000, "done");
});

test("drops a Live socket that never sends its connect command", async () => {
  const { service, socket } = connect({}, { connectTimeoutMs: 15 });
  socket.receive({});
  await until(() => socket.closed !== undefined);
  assert.deepEqual(socket.closed, { code: 3502, reason: "stale" });
  assert.equal(service.connectionCount, 0);
});

test("limits the subscriptions of one Live connection", async () => {
  const { socket } = connect({ onSubscribe: () => ({ status: "ok" }) });
  socket.receive({ id: 1, connect: {} });
  for (let index = 0; index < 129; index += 1) {
    socket.receive({ id: index + 2, subscribe: { channel: `default/test/stream/${index}` } });
  }
  await until(() => socket.reply(130) !== undefined);
  assert.ok(socket.reply(129)?.subscribe);
  assert.deepEqual(socket.reply(130)?.error, { code: 106, message: "limit exceeded" });
  socket.close(1000, "done");
});

test("runs the commands for one Live channel in order without holding up other channels", async () => {
  const started: string[] = [];
  let release = () => {};
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const { service, socket } = connect({
    async onSubscribe(context) {
      started.push(context.address.path);
      if (context.address.path === "slow") {
        await blocked;
      }
      return { status: "ok" };
    },
  });
  socket.receive({ id: 1, connect: {} });
  socket.receive({ id: 2, subscribe: { channel: "default/test/stream/slow" } });
  socket.receive({ id: 3, unsubscribe: { channel: "default/test/stream/slow" } });
  socket.receive({ id: 4, subscribe: { channel: "default/test/stream/fast" } });
  await until(() => socket.reply(4) !== undefined);
  assert.deepEqual(started, ["slow", "fast"]);
  assert.equal(socket.reply(3), undefined);

  release();
  await until(() => socket.reply(3) !== undefined);
  assert.ok(socket.reply(2)?.subscribe);
  service.publishServer("default", "test/stream/slow", { value: 1 });
  assert.equal(socket.sent.some((message) => "push" in message), false, "the client unsubscribed");
  socket.close(1000, "done");
});

test("answers a failing Live provider with an error and keeps the connection", async () => {
  const { service, socket } = connect({
    onSubscribe() {
      throw new Error("provider failed");
    },
  });
  socket.receive({ id: 1, connect: {} });
  socket.receive({ id: 2, subscribe: { channel: "default/test/stream/path" } });
  await until(() => socket.reply(2) !== undefined);
  assert.deepEqual(socket.reply(2)?.error, { code: 100, message: "internal server error", temporary: true });
  assert.equal(service.connectionCount, 1);
  socket.close(1000, "done");
});

test("keeps Live stream columns equal in length when a field is repeated", () => {
  const published: unknown[] = [];
  const provider = new InMemoryLivePushProvider((_namespace, _channel, data) => published.push(data));
  const result = provider.push({
    protocol: "http",
    identity,
    namespace: "default",
    streamId: "metrics",
    body: "cpu value=1,value=2 1000000\ncpu value=3 2000000\n",
    query: {},
  });
  assert.equal(result.status, "ok");
  assert.deepEqual((published[0] as { data: { values: unknown[][] } }).data.values, [["", ""], [1, 2], [2, 3]]);
});

test("keeps no resource watcher for a subscription that never starts", async () => {
  const database = new SqliteDatabase(":memory:");
  const resources = new ResourceStore(database);
  let watchers = 0;
  const watch = resources.watch.bind(resources);
  resources.watch = (...args) => {
    const unsubscribe = watch(...args);
    watchers += 1;
    return () => {
      watchers -= 1;
      unsubscribe();
    };
  };
  const channels = new LiveChannelRegistry();
  const service = new GrafanaLiveService(channels);
  const app = Fastify();
  await app.register(websocket);
  registerGrafanaLiveRoutes({
    app,
    authentication: {} as AuthenticationService,
    config: { auth: {} } as GrafanaConfig,
    resources,
    service,
  });
  const channel = `watch/${provisioningGroup}/v1beta1/connections/user-1`;
  const handler = channels.resolve({ scope: "watch", stream: provisioningGroup, path: "v1beta1/connections/user-1" });
  const result = await handler?.onSubscribe?.({
    identity,
    namespace: "default",
    channel,
    address: { scope: "watch", stream: provisioningGroup, path: "v1beta1/connections/user-1" },
  });
  assert.equal(result?.status, "ok");
  assert.equal(watchers, 0);

  const socket = new FakeSocket();
  service.serveWebSocket(socket as unknown as WebSocket, identity, "default");
  socket.receive({ id: 1, connect: {} });
  socket.receive({ id: 2, subscribe: { channel: `default/${channel}` } });
  await until(() => watchers === 1);
  socket.close(1000, "done");
  await until(() => watchers === 0);
  await app.close();
});
