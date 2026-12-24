import assert from "node:assert/strict";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { DataSourceResourceRegistry, type DataSourceResourceRequestContext } from "../src/datasources/plugin-resources.js";
import { DataSourceStore } from "../src/datasources/store.js";
import { TeamStore } from "../src/identity/team-store.js";
import { UserStore } from "../src/identity/user-store.js";
import { ResourceStore } from "../src/resources/resource-store.js";

const headers = { authorization: `Basic ${Buffer.from("admin:admin").toString("base64")}` };
const playlists = "/apis/playlist.grafana.app/v1/namespaces/default/playlists";

async function createApp(context: { after(callback: () => void | Promise<void>): void }) {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const dataSources = new DataSourceStore(database);
  const config = loadConfig({ GRAFANA_TYPESCRIPT_DATABASE_PATH: ":memory:" });
  const resourceCalls: DataSourceResourceRequestContext[] = [];
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({
    config,
    database,
    userStore: users,
    teamStore: new TeamStore(database),
    resourceStore: new ResourceStore(database),
    dataSourceStore: dataSources,
    dataSourceResourceRegistry: new DataSourceResourceRegistry().register("custom", {
      call(request) {
        resourceCalls.push(request);
        return { body: {} };
      },
    }),
  });
  context.after(() => app.close());
  const adminUid = users.getProfileByLoginOrEmail("admin")!.uid;
  return { app, dataSources, resourceCalls, adminUid };
}

test("treats a path with a trailing slash as the same route", async (context) => {
  const { app } = await createApp(context);
  for (const path of ["/api/org", "/api/health", "/api/user/preferences", "/api/folders", "/api/search", "/apis/playlist.grafana.app/v1"]) {
    const plain = await app.inject({ method: "GET", url: path, headers });
    const slash = await app.inject({ method: "GET", url: `${path}/`, headers });
    assert.equal(plain.statusCode, 200, `${path}: ${plain.body}`);
    assert.equal(slash.statusCode, 200, `${path}/: ${slash.body}`);
    assert.deepEqual(slash.json(), plain.json());
  }
});

test("uses the first value of a repeated query parameter", async (context) => {
  const { app } = await createApp(context);
  for (const url of [
    "/api/users/lookup?loginOrEmail=admin&loginOrEmail=other",
    "/api/teams/search?query=a&query=b",
    "/api/org/users?query=admin&query=other",
    "/api/folders?permission=Edit&permission=View",
    `${playlists}?labelSelector=a%3Db&labelSelector=c%3Dd`,
  ]) {
    const response = await app.inject({ method: "GET", url, headers });
    assert.equal(response.statusCode, 200, `${url}: ${response.body}`);
  }
  assert.equal((await app.inject({ method: "GET", url: "/api/org/users?query=other&query=admin", headers })).json().length, 0);
});

test("passes plugin resource paths and queries on unchanged", async (context) => {
  const { app, dataSources, resourceCalls } = await createApp(context);
  const source = dataSources.create(1, { name: "Custom", type: "custom" });
  const base = `/api/datasources/uid/${source.uid}/resources`;
  for (const path of ["/items/?match=a&match=b", "/items"]) {
    const response = await app.inject({ method: "GET", url: base + path, headers });
    assert.equal(response.statusCode, 200, response.body);
  }
  assert.deepEqual(resourceCalls.map((call) => call.path), ["items/", "items"]);
  assert.deepEqual({ ...resourceCalls[0]?.query }, { match: ["a", "b"] });
});

test("reads a resource whose name is longer than 100 characters", async (context) => {
  const { app, adminUid } = await createApp(context);
  const collection = "/apis/userstorage.grafana.app/v0alpha1/namespaces/default/user-storage";
  const name = `${"service".repeat(20)}:${adminUid}`;
  const created = await app.inject({
    method: "POST",
    url: collection,
    headers,
    payload: {
      apiVersion: "userstorage.grafana.app/v0alpha1",
      kind: "UserStorage",
      metadata: { name },
      spec: { data: { theme: "dark" } },
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  const read = await app.inject({ method: "GET", url: `${collection}/${name}`, headers });
  assert.equal(read.statusCode, 200, read.body);
});
