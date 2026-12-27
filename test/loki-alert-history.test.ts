import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { ServiceAccountStore } from "../src/identity/service-account-store.js";
import { UserStore } from "../src/identity/user-store.js";
import { ResourceStore } from "../src/resources/resource-store.js";
import { queryLokiAlertHistory } from "../src/resources/loki-alert-history.js";

function createConfig(lokiUrl: string): GrafanaConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "loki-alert-history-test" },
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
    alerting: {
      stateHistoryLoki: {
        remoteReadUrl: lokiUrl,
        tenantId: "tenant-a",
        basicAuthUsername: "history-reader",
        basicAuthPassword: "history-secret",
        maxQuerySize: 65_536,
      },
    },
    healthCacheMs: 5_000,
  };
}

function basic(): string {
  return `Basic ${Buffer.from("admin:admin").toString("base64")}`;
}

function dashboard(uid: string) {
  return {
    apiVersion: "dashboard.grafana.app/v2",
    kind: "Dashboard",
    metadata: { name: uid },
    spec: {
      title: "Alert history dashboard",
      annotations: [],
      cursorSync: "Off",
      elements: {},
      layout: { kind: "GridLayout", spec: { items: [] } },
      links: [],
      preload: false,
      tags: [],
      timeSettings: { from: "now-6h", to: "now" },
      variables: [],
    },
  };
}

function lokiEntry(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    previous: "Normal",
    current: "Alerting",
    values: { A: 0.9 },
    dashboardUID: "history-dashboard",
    panelID: 7,
    fingerprint: "fingerprint-a",
    ruleTitle: "High CPU",
    ruleID: 18,
    ruleUID: "rule-a",
    labels: { team: "blue" },
    ...overrides,
  };
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("The mock Loki server did not bind a TCP port");
  }
  return address.port;
}

test("a failed Loki query discards the response and keeps the query error", async (context) => {
  let canceled = false;
  const body = new ReadableStream({
    cancel() { canceled = true; throw new Error("cleanup failed"); },
  });
  context.mock.method(globalThis, "fetch", async () => new Response(body, { status: 503 }));
  const config = createConfig("http://localhost").alerting!.stateHistoryLoki!;
  await assert.rejects(queryLokiAlertHistory(config, 1, { limit: 10 }), /Failed to get alert history/);
  assert.equal(canceled, true);
});

test("reads and formats Loki alert history through the legacy annotations API", async (context) => {
  const eventTime = Date.parse("2026-12-20T10:30:00Z");
  const requests: Array<{ url: URL; authorization: string | undefined; tenant: string | string[] | undefined }> = [];
  const server = createServer((request, reply) => {
    requests.push({
      url: new URL(request.url ?? "/", "http://loki.local"),
      authorization: request.headers.authorization,
      tenant: request.headers["x-scope-orgid"],
    });
    reply.writeHead(200, { "content-type": "application/json" });
    reply.end(JSON.stringify({
      status: "success",
      data: {
        resultType: "streams",
        result: [{
          stream: { from: "state-history", orgID: "1" },
          values: [
            ["-500000", JSON.stringify(lokiEntry({ values: { A: 0.9 } }))],
            [String(BigInt(eventTime) * 1_000_000n), JSON.stringify(lokiEntry({
              values: { A: 0.0078125, Z: 1e21 },
            }))],
            [String(BigInt(eventTime - 1_000) * 1_000_000n), JSON.stringify(lokiEntry({
              dashboardUID: "private-dashboard",
            }))],
            [String(BigInt(eventTime - 2_000) * 1_000_000n), JSON.stringify(lokiEntry({
              current: "Normal (KeepLast)",
            }))],
            [String(BigInt(eventTime - 3_000) * 1_000_000n), JSON.stringify(lokiEntry({
              current: "Normal",
              previous: "Normal",
            }))],
            [String(BigInt(eventTime - 4_000) * 1_000_000n), JSON.stringify(lokiEntry({
              current: "Normal (MissingSeries)",
              previous: "Normal",
            }))],
            [String(BigInt(eventTime - 5_000) * 1_000_000n), JSON.stringify(lokiEntry({
              current: "Normal",
              previous: "Normal (Paused)",
            }))],
            [String(BigInt(eventTime - 6_000) * 1_000_000n), JSON.stringify(lokiEntry({
              current: "Error (Error)",
              previous: "Alerting",
              values: {},
              ruleTitle: "Database query",
            }))],
            [String(BigInt(eventTime - 7_000) * 1_000_000n), JSON.stringify(lokiEntry({
              current: "NoData",
              previous: "Normal",
              values: {},
              ruleTitle: "Missing metrics",
            }))],
            [String(BigInt(eventTime - 8_000) * 1_000_000n), JSON.stringify(lokiEntry({
              current: "Unknown",
              previous: "Normal",
            }))],
          ],
        }],
      },
    }));
  });
  const port = await listen(server);
  context.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));

  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const serviceAccounts = new ServiceAccountStore(database);
  const resources = new ResourceStore(database);
  const config = createConfig(`http://127.0.0.1:${port}/gateway`);
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({
    config,
    database,
    userStore: users,
    serviceAccountStore: serviceAccounts,
    resourceStore: resources,
  });
  context.after(() => app.close());

  const headers = { authorization: basic() };
  const dashboardResponse = await app.inject({
    method: "POST",
    url: "/apis/dashboard.grafana.app/v2/namespaces/default/dashboards",
    headers,
    payload: dashboard("history-dashboard"),
  });
  assert.equal(dashboardResponse.statusCode, 201, dashboardResponse.body);

  const from = Date.parse("2026-12-20T10:00:00Z");
  const to = Date.parse("2026-12-20T11:00:00Z");
  const history = await app.inject({
    method: "GET",
    url: `/api/annotations?type=alert&alertUID=rule-a&dashboardUID=history-dashboard&panelId=7&from=${from}&to=${to}&limit=20`,
    headers,
  });
  assert.equal(history.statusCode, 200, history.body);
  assert.deepEqual(history.json(), [
    {
      alertId: 18,
      alertUID: "rule-a",
      dashboardUID: "history-dashboard",
      panelId: 7,
      newState: "Alerting",
      prevState: "Normal",
      time: eventTime,
      text: "High CPU {team=blue} - A=0.007812, Z=1000000000000000000000.000000",
      data: { values: { A: 0.0078125, Z: 1e21 } },
    },
    {
      alertId: 18,
      alertUID: "rule-a",
      dashboardUID: "history-dashboard",
      panelId: 7,
      newState: "Error (Error)",
      prevState: "Alerting",
      time: eventTime - 6_000,
      text: "Database query {team=blue} - Error",
      data: { error: null },
    },
    {
      alertId: 18,
      alertUID: "rule-a",
      dashboardUID: "history-dashboard",
      panelId: 7,
      newState: "NoData",
      prevState: "Normal",
      time: eventTime - 7_000,
      text: "Missing metrics {team=blue} - No data",
      data: { noData: true },
    },
  ]);

  const sentRequest = requests[0];
  assert.ok(sentRequest);
  assert.equal(sentRequest.url.pathname, "/gateway/loki/api/v1/query_range");
  assert.equal(sentRequest.url.searchParams.get("query"),
    "{orgID=\"1\",from=\"state-history\"} |= \"rule-a\" |= \"history-dashboard\" | json | ruleUID=\"rule-a\" | dashboardUID=\"history-dashboard\" | panelID=7");
  assert.equal(sentRequest.url.searchParams.get("start"), String(BigInt(from) * 1_000_000n));
  assert.equal(sentRequest.url.searchParams.get("end"), String(BigInt(to) * 1_000_000n));
  assert.equal(sentRequest.url.searchParams.get("limit"), "20");
  assert.equal(sentRequest.url.searchParams.get("direction"), "backward");
  assert.equal(sentRequest.authorization, `Basic ${Buffer.from("history-reader:history-secret").toString("base64")}`);
  assert.equal(sentRequest.tenant, "tenant-a");

  const annotationOnly = await app.inject({
    method: "GET",
    url: "/api/annotations?type=annotation",
    headers,
  });
  assert.equal(annotationOnly.statusCode, 200, annotationOnly.body);
  assert.deepEqual(annotationOnly.json(), []);
  assert.equal(requests.length, 1);

  const outsideHistory = await app.inject({
    method: "GET",
    url: "/api/annotations?type=alert&alertId=17",
    headers,
  });
  assert.equal(outsideHistory.statusCode, 200, outsideHistory.body);
  assert.deepEqual(outsideHistory.json(), []);
  const alertIdRequest = requests[1];
  assert.ok(alertIdRequest);
  assert.equal(alertIdRequest.url.searchParams.get("query"),
    "{orgID=\"1\",from=\"state-history\"} | json | ruleID=\"17\"");
  const defaultStart = Number(BigInt(alertIdRequest.url.searchParams.get("start") ?? "0") / 1_000_000n);
  const defaultEnd = Number(BigInt(alertIdRequest.url.searchParams.get("end") ?? "0") / 1_000_000n);
  assert.equal(defaultEnd - defaultStart, 6 * 60 * 60 * 1_000);
  assert.ok(Math.abs(Date.now() - defaultEnd) < 5_000);

  const negativeTimestampHistory = await app.inject({
    method: "GET",
    url: "/api/annotations?type=alert&alertUID=rule-a&dashboardUID=history-dashboard&from=-1&to=1",
    headers,
  });
  assert.equal(negativeTimestampHistory.statusCode, 200, negativeTimestampHistory.body);
  assert.ok(negativeTimestampHistory.json().some((annotation: { alertUID?: string; time?: number }) =>
    annotation.alertUID === "rule-a" && annotation.time === -1));

  const tagOnly = await app.inject({
    method: "GET",
    url: "/api/annotations?tags=production",
    headers,
  });
  assert.equal(tagOnly.statusCode, 200, tagOnly.body);
  assert.deepEqual(tagOnly.json(), []);
  assert.equal(requests.length, 3);
});
