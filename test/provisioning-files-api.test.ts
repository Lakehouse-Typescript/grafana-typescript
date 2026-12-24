import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { playlistDefinition } from "../src/resources/playlists.js";
import { createResourceApp, dashboardResource, folderResource } from "./support/resource-app.js";

const folderPath = "/apis/folder.grafana.app/v1/namespaces/default/folders";
const dashboardPath = "/apis/dashboard.grafana.app/v2/namespaces/default/dashboards";
const repositoryPath = "/apis/provisioning.grafana.app/v1beta1/namespaces/default/repositories";

async function createRepository(context: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "grafana-provisioning-files-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "dashboards");
  await mkdir(directory);
  const server = await createResourceApp(context, { localRepositoryPaths: [root] });
  const created = await server.call("admin", "POST", repositoryPath, {
    apiVersion: "provisioning.grafana.app/v1beta1",
    kind: "Repository",
    metadata: { name: "files" },
    spec: {
      title: "Files",
      type: "local",
      local: { path: "dashboards" },
      workflows: ["write"],
      sync: { enabled: true, target: "folder" },
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  await server.addUser("viewer", "Viewer");
  await server.addUser("editor", "Editor");
  return { ...server, directory, fileUrl: (path: string) => `${repositoryPath}/files/files/${path}` };
}

function playlist(title: string, interval: unknown = "5m") {
  return { apiVersion: "playlist.grafana.app/v1", kind: "Playlist", metadata: { name: "rotation" }, spec: { title, interval, items: [] } };
}

test("refuses repository files of kinds that belong to users or to the server", async (context) => {
  const { call, directory, fileUrl } = await createRepository(context);
  const resources: Array<[string, string, string, object]> = [
    ["preferences.grafana.app/v1", "Preferences", "namespace", { theme: "light" }],
    ["userstorage.grafana.app/v0alpha1", "UserStorage", "service:user", { data: { key: "planted" } }],
    ["provisioning.grafana.app/v1beta1", "Repository", "other", { title: "Other", type: "local", local: { path: "dashboards" } }],
  ];
  for (const [apiVersion, kind, name, spec] of resources) {
    const response = await call("editor", "POST", fileUrl(`${kind}.json`), { apiVersion, kind, metadata: { name }, spec });
    assert.equal(response.statusCode, 400, `${kind}: ${response.body}`);
  }
  const plugin = {
    apiVersion: "plugins.grafana.app/v0alpha1",
    kind: "Plugin",
    metadata: { name: "example-app" },
    spec: { id: "example-app", version: "1.0.0" },
  };
  assert.equal((await call("editor", "POST", fileUrl("plugin.json"), plugin)).statusCode, 403);
  assert.deepEqual(await readdir(directory), []);
  const installed = await call("admin", "POST", fileUrl("plugin.json"), plugin);
  assert.equal(installed.statusCode, 200, installed.body);
});

test("checks the stored location and the dashboard of a resource in a repository file", async (context) => {
  const { call, fileUrl } = await createRepository(context);
  await call("admin", "POST", folderPath, folderResource("secret"));
  await call("admin", "POST", dashboardPath, dashboardResource("guarded", "secret"));
  await call("admin", "POST", "/api/folders/secret/permissions", { items: [{ role: "Viewer", permission: 1 }] });

  for (const path of ["guarded.json", "team/guarded.json"]) {
    const replaced = await call("editor", "POST", fileUrl(path), dashboardResource("guarded", undefined, "Taken over"));
    assert.equal(replaced.statusCode, 403, replaced.body);
  }
  assert.equal((await call("admin", "GET", `${dashboardPath}/guarded`)).json().spec.title, "guarded");

  const annotation = await call("editor", "POST", fileUrl("note.json"), {
    apiVersion: "annotation.grafana.app/v0alpha1",
    kind: "Annotation",
    metadata: { name: "note" },
    spec: { text: "note", time: 1_000, dashboardUID: "guarded" },
  });
  assert.equal(annotation.statusCode, 403, annotation.body);
});

test("keeps a repository file and its resource in step when writes overlap", async (context) => {
  const { call, directory, fileUrl, resources } = await createRepository(context);
  assert.equal((await call("editor", "POST", fileUrl("rotation.json"), playlist("start"))).statusCode, 200);
  const file = join(directory, "rotation.json");
  const inode = (await stat(file)).ino;
  assert.equal((await call("viewer", "PUT", fileUrl("rotation.json"), playlist("viewer"))).statusCode, 403);
  assert.equal((await call("editor", "PUT", fileUrl("rotation.json"), playlist("invalid", 5))).statusCode, 422);
  assert.equal((await stat(file)).ino, inode, "a refused write leaves the file alone");

  for (let round = 0; round < 10; round += 1) {
    const responses = await Promise.all([
      call("editor", "PUT", fileUrl("rotation.json"), playlist(`round ${round} a`)),
      call("editor", "PUT", fileUrl("rotation.json"), playlist("invalid", 5)),
      call("editor", "PUT", fileUrl("rotation.json"), playlist(`round ${round} b`)),
    ]);
    assert.deepEqual(responses.map((response) => response.statusCode), [200, 422, 200]);
    const onDisk = JSON.parse(await readFile(file, "utf8")).spec.title;
    assert.equal(onDisk, resources.get(playlistDefinition, "default", "rotation")?.spec.title);
    assert.match(onDisk, new RegExp(`^round ${round} `));
  }
});

test("answers unusable repository file names and contents with a client error", async (context) => {
  const { call, fileUrl } = await createRepository(context);
  const longName = fileUrl(`${"a".repeat(300)}.json`);
  for (const response of [
    await call("editor", "GET", longName),
    await call("editor", "POST", longName, playlist("long")),
    await call("editor", "POST", fileUrl("deep.json"), JSON.stringify(playlist("deep"))
      .replace('"items":[]', `"items":${"[".repeat(20_000)}${"]".repeat(20_000)}`), { "content-type": "application/json" }),
  ]) {
    assert.equal(response.statusCode, 400, response.body.slice(0, 200));
    assert.equal(response.json().reason, "BadRequest");
  }
});
