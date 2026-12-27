import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { DataSourceResourceRegistry } from "../src/datasources/plugin-resources.js";
import { createDefaultDataSourceProxyRegistry } from "../src/datasources/proxy.js";
import { DataSourceStore } from "../src/datasources/store.js";
import { UserStore } from "../src/identity/user-store.js";

type TestContext = { after(callback: () => void | Promise<void>): void };

const authorization = `Basic ${Buffer.from("admin:admin").toString("base64")}`;

async function createProxyApp(
  context: TestContext,
  respond: (request: IncomingMessage, response: ServerResponse, body: Buffer) => void,
) {
  const requests: Array<{ method: string; url: string; contentType: string | undefined; body: Buffer }> = [];
  const upstream = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      requests.push({ method: request.method ?? "", url: request.url ?? "", contentType: request.headers["content-type"], body });
      respond(request, response, body);
    });
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  context.after(() => {
    upstream.closeAllConnections();
    upstream.close();
  });

  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const dataSources = new DataSourceStore(database);
  const config: GrafanaConfig = {
    server: { host: "127.0.0.1", port: 0 },
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "datasource-proxy-test" },
    anonymous: { hideVersion: false },
    security: {
      disableInitialAdminCreation: false,
      allowOrganizationCreation: true,
      adminUser: "admin",
      adminPassword: "admin",
      adminEmail: "admin@localhost",
    },
    auth: {
      basicAuthEnabled: true,
      loginCookieName: "grafana_session",
      secureCookie: false,
      sessionMaximumLifetimeMs: 30 * 24 * 60 * 60 * 1_000,
      sessionMaximumInactiveMs: 7 * 24 * 60 * 60 * 1_000,
    },
    healthCacheMs: 5_000,
  };
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({
    config,
    database,
    userStore: users,
    dataSourceStore: dataSources,
    dataSourceProxyRegistry: createDefaultDataSourceProxyRegistry().register("limited", [
      { method: "POST", path: "safe" },
    ]),
    dataSourceResourceRegistry: new DataSourceResourceRegistry().register("prometheus", {
      call: () => ({
        status: 200,
        headers: { "content-type": "text/html", "set-cookie": "grafana_session=stolen" },
        body: "<script>alert(1)</script>",
      }),
    }),
  });
  context.after(() => app.close());
  const url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/gateway`;
  const prometheus = dataSources.create(1, { name: "Prometheus", type: "prometheus", url });
  const limited = dataSources.create(1, { name: "Limited", type: "limited", url });
  return { app, requests, prometheus, limited };
}

function answerOk(_request: IncomingMessage, response: ServerResponse): void {
  response.end("ok");
}

test("proxy reports upstream authentication failures even when cleanup fails", async (context) => {
  const { app, prometheus } = await createProxyApp(context, answerOk);
  let canceled = false;
  const body = new ReadableStream({
    cancel() { canceled = true; throw new Error("cleanup failed"); },
  });
  context.mock.method(globalThis, "fetch", async () => new Response(body, { status: 401 }));
  const response = await app.inject({
    method: "GET", url: `/api/datasources/proxy/uid/${prometheus.uid}/query`, headers: { authorization },
  });
  assert.equal(response.statusCode, 400);
  assert.equal(response.json().message, "Authentication to data source failed");
  assert.equal(canceled, true);
});

test("keeps proxied paths below the data-source URL", async (context) => {
  const { app, requests, prometheus } = await createProxyApp(context, answerOk);
  for (const path of [
    "..%2fadmin",
    "%2e%2e/admin",
    "%252e%252e/admin",
    "%25252e%25252e%2fadmin",
    "api/..%5c..%5cadmin",
    ".%09./admin",
    "api/%2e%2e%2f%2e%2e/admin",
  ]) {
    const response = await app.inject({
      method: "GET",
      url: `/api/datasources/proxy/uid/${prometheus.uid}/${path}`,
      headers: { authorization },
    });
    assert.ok([400, 404].includes(response.statusCode), `${path}: ${response.statusCode} ${response.body}`);
  }
  assert.deepEqual(requests, []);
});

test("preserves encoded characters in proxied paths", async (context) => {
  const { app, requests, prometheus } = await createProxyApp(context, answerOk);
  const response = await app.inject({
    method: "GET",
    url: `/api/datasources/proxy/uid/${prometheus.uid}/api/v1/label/a%2Fb%20c/values?match=x%26y`,
    headers: { authorization },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(requests[0]?.url, "/gateway/api/v1/label/a%2Fb%20c/values?match=x%26y");
});

test("checks the proxy allow list against the path that is sent upstream", async (context) => {
  const { app, requests, limited } = await createProxyApp(context, answerOk);
  const request = (path: string) => app.inject({
    method: "POST",
    url: `/api/datasources/proxy/uid/${limited.uid}/${path}`,
    headers: { authorization },
  });
  assert.equal((await request("safe/lookup")).statusCode, 200);
  assert.equal((await request("s%61fe/lookup")).statusCode, 200);
  assert.equal((await request("admin")).statusCode, 403);
  assert.ok([400, 403].includes((await request("safe/%2e%2e/admin")).statusCode));
  assert.equal(requests.length, 2);
});

test("forwards request bodies byte for byte", async (context) => {
  const { app, requests, prometheus } = await createProxyApp(context, answerOk);
  const bodies = [
    ["application/x-www-form-urlencoded", Buffer.from("query=up&time=1")],
    ["application/x-ndjson", Buffer.from('{"index":"a"}\n{"size":1}\n')],
    ["application/json", Buffer.from('{ "value": 12345678901234567890 }')],
    ["application/octet-stream", Buffer.from([0, 255, 128, 10])],
  ] as const;
  for (const [contentType, body] of bodies) {
    const response = await app.inject({
      method: "POST",
      url: `/api/datasources/proxy/uid/${prometheus.uid}/api/v1/query`,
      headers: { authorization, "content-type": contentType },
      payload: body,
    });
    assert.equal(response.statusCode, 200, `${contentType}: ${response.body}`);
    assert.equal(requests.at(-1)?.contentType, contentType);
    assert.deepEqual(requests.at(-1)?.body, body);
  }
});

test("isolates data-source responses from Grafana's origin", async (context) => {
  const { app, prometheus } = await createProxyApp(context, (_request, response) => {
    response.setHeader("content-type", "text/html");
    response.setHeader("content-security-policy", "script-src *");
    response.setHeader("set-cookie", "grafana_session=stolen");
    response.end("<script>alert(1)</script>");
  });
  for (const url of [
    `/api/datasources/proxy/uid/${prometheus.uid}/page`,
    `/api/datasources/uid/${prometheus.uid}/resources/page`,
  ]) {
    const response = await app.inject({ method: "GET", url, headers: { authorization } });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.headers["content-security-policy"], "sandbox", url);
    assert.equal(response.headers["x-content-type-options"], "nosniff", url);
    assert.equal(response.headers["set-cookie"], undefined, url);
  }
});

test("cancels the upstream request when the client disconnects", async (context) => {
  let upstreamClosed = false;
  const { app, requests, prometheus } = await createProxyApp(context, (_request, response) => {
    response.on("close", () => { upstreamClosed = true; });
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const client = httpRequest({
    host: "127.0.0.1",
    port: (app.server.address() as AddressInfo).port,
    path: `/api/datasources/proxy/uid/${prometheus.uid}/slow`,
    headers: { authorization },
  });
  client.on("error", () => {});
  client.end();
  const deadline = Date.now() + 5_000;
  while (requests.length === 0) {
    assert.ok(Date.now() < deadline, "The request never reached the data source");
    await delay(5);
  }
  client.destroy();
  while (!upstreamClosed) {
    assert.ok(Date.now() < deadline, "The upstream request was not cancelled");
    await delay(5);
  }
});
