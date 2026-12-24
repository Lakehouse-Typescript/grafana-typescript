import assert from "node:assert/strict";
import test from "node:test";

import type { ResourceWatchEvent } from "../src/resources/resource-store.js";
import { dashboardDefinition } from "../src/resources/routes.js";
import { createResourceApp, dashboardResource, folderResource } from "./support/resource-app.js";

const folderPath = "/apis/folder.grafana.app/v1/namespaces/default/folders";
const dashboardPath = "/apis/dashboard.grafana.app/v2/namespaces/default/dashboards";
const annotationPath = "/apis/annotation.grafana.app/v0alpha1/namespaces/default/annotations";

test("keeps labels, annotations and owner references when the legacy API saves a dashboard", async (context) => {
  const { call, resources } = await createResourceApp(context);
  await call("admin", "POST", folderPath, folderResource("team"));
  const resource = dashboardResource("kept", "team");
  const ownerReferences = [{ apiVersion: "folder.grafana.app/v1", kind: "Folder", name: "team", uid: "team-uid" }];
  const created = await call("admin", "POST", dashboardPath, {
    ...resource,
    metadata: {
      ...resource.metadata,
      labels: { team: "infra" },
      annotations: { ...resource.metadata.annotations, "example.test/owner": "infra", "grafana.app/message": "first" },
      ownerReferences,
    },
  });
  assert.equal(created.statusCode, 201, created.body);

  const metadata = () => {
    const stored = resources.get(dashboardDefinition, "default", "kept");
    assert.ok(stored);
    const { labels, annotations, ownerReferences: owners } = stored.metadata;
    return {
      labels,
      owner: annotations["example.test/owner"],
      folder: annotations["grafana.app/folder"],
      message: annotations["grafana.app/message"],
      owners,
    };
  };
  const classic = await call("admin", "POST", "/api/dashboards/db", {
    dashboard: { uid: "kept", title: "Classic", panels: [], schemaVersion: 42 }, folderUid: "team", overwrite: true,
  });
  assert.equal(classic.statusCode, 200, classic.body);
  assert.deepEqual(metadata(), {
    labels: { team: "infra" }, owner: "infra", folder: "team", message: undefined, owners: ownerReferences,
  });

  const envelope = await call("admin", "POST", "/api/dashboards/db", {
    dashboard: { ...resource, metadata: { name: "kept" } }, folderUid: "", message: "moved", overwrite: true,
  });
  assert.equal(envelope.statusCode, 200, envelope.body);
  assert.deepEqual(metadata(), {
    labels: { team: "infra" }, owner: "infra", folder: undefined, message: "moved", owners: ownerReferences,
  });
});

test("answers a PATCH with a stale resourceVersion with 409", async (context) => {
  const { call } = await createResourceApp(context);
  const created = await call("admin", "POST", dashboardPath, dashboardResource("patched"));
  const { resourceVersion } = created.json().metadata;
  const patch = (title: string, version?: string) => call("admin", "PATCH", `${dashboardPath}/patched`, {
    ...(version ? { metadata: { resourceVersion: version } } : {}), spec: { title },
  });
  assert.equal((await patch("current", resourceVersion)).statusCode, 200);
  const stale = await patch("stale", resourceVersion);
  assert.equal(stale.statusCode, 409, stale.body);
  assert.equal((await patch("without a version")).statusCode, 200);

  const annotation = await call("admin", "POST", annotationPath, {
    apiVersion: "annotation.grafana.app/v0alpha1",
    kind: "Annotation",
    metadata: { name: "note" },
    spec: { text: "note", time: 1_000 },
  });
  assert.equal(annotation.statusCode, 201, annotation.body);
  const patchAnnotation = (text: string) => call("admin", "PATCH", `${annotationPath}/note`, {
    metadata: { resourceVersion: annotation.json().metadata.resourceVersion }, spec: { text },
  });
  assert.equal((await patchAnnotation("current")).statusCode, 200);
  assert.equal((await patchAnnotation("stale")).statusCode, 409);
});

test("gives a deleted resource its own revision", async (context) => {
  const { call, resources } = await createResourceApp(context);
  await call("admin", "POST", dashboardPath, dashboardResource("first"));
  await call("admin", "POST", dashboardPath, dashboardResource("second"));
  const before = Number((await call("admin", "GET", dashboardPath)).json().metadata.resourceVersion);
  const events: ResourceWatchEvent[] = [];
  const stop = resources.watch(dashboardDefinition, "default", (event) => events.push(event));
  context.after(stop);

  assert.equal((await call("admin", "DELETE", `${dashboardPath}/first`)).statusCode, 200);
  const after = Number((await call("admin", "GET", dashboardPath)).json().metadata.resourceVersion);
  assert.ok(after > before);
  assert.deepEqual(events.map((event) => [event.type, event.object.metadata.name, Number(event.object.metadata.resourceVersion)]), [
    ["DELETED", "first", after],
  ]);
});

test("reads null in a legacy request like an absent field", async (context) => {
  const { call } = await createResourceApp(context);
  const folder = await call("admin", "POST", "/api/folders", { uid: null, title: "Nulls", parentUid: null, description: null });
  assert.equal(folder.statusCode, 200, folder.body);
  const { uid } = folder.json();
  assert.ok(uid);
  const renamed = await call("admin", "PUT", `/api/folders/${uid}`, {
    title: "Renamed", description: null, version: null, overwrite: true,
  });
  assert.equal(renamed.statusCode, 200, renamed.body);

  const classic = await call("admin", "POST", "/api/dashboards/db", {
    dashboard: { id: null, uid: null, version: null, apiVersion: null, kind: null, title: "Classic", panels: [], schemaVersion: 42 },
    folderUid: null,
    message: null,
    overwrite: null,
  });
  assert.equal(classic.statusCode, 200, classic.body);
  const { apiVersion, kind, spec } = dashboardResource("");
  const envelope = await call("admin", "POST", "/api/dashboards/db", {
    dashboard: { apiVersion, kind, metadata: { name: null }, spec: { ...spec, title: "Envelope", id: null, uid: null, version: null } },
    folderUid: null,
  });
  assert.equal(envelope.statusCode, 200, envelope.body);
});

test("limits and parses label selectors once", async (context) => {
  const { call } = await createResourceApp(context);
  for (const [name, labels] of [["both", { team: "infra", tier: "web" }], ["one", { team: "data" }], ["none", {}]] as const) {
    const resource = dashboardResource(name);
    assert.equal((await call("admin", "POST", dashboardPath, { ...resource, metadata: { name, labels } })).statusCode, 201);
  }
  const list = (selector: string) => call("admin", "GET", `${dashboardPath}?labelSelector=${encodeURIComponent(selector)}`);
  const names = async (selector: string) => {
    const response = await list(selector);
    assert.equal(response.statusCode, 200, `${selector}: ${response.body}`);
    return response.json().items.map((item: { metadata: { name: string } }) => item.metadata.name).sort();
  };
  assert.deepEqual(await names("team in (infra, data),tier"), ["both"]);
  assert.deepEqual(await names("team notin (infra)"), ["none", "one"]);
  assert.deepEqual(await names("team!=infra , !tier"), ["none", "one"]);
  assert.deepEqual(await names("team=infra"), ["both"]);

  const started = performance.now();
  assert.equal((await list(`team in (${" ".repeat(8_000)}`)).statusCode, 400);
  assert.equal((await list(`team${" ".repeat(8_000)}x`)).statusCode, 400);
  assert.ok(performance.now() - started < 1_000);
  const tooLong = await list(`team=${"x".repeat(8_192)}`);
  assert.equal(tooLong.statusCode, 400);
  assert.match(tooLong.json().message, /exceeds 8192 characters/);
});

test("reads the first value of a repeated query parameter", async (context) => {
  const { call } = await createResourceApp(context);
  const resource = dashboardResource("labelled");
  await call("admin", "POST", dashboardPath, { ...resource, metadata: { name: "labelled", labels: { team: "infra" } } });
  await call("admin", "POST", dashboardPath, dashboardResource("plain"));
  const response = await call("admin", "GET", `${dashboardPath}?labelSelector=team%3Dinfra&labelSelector=team%3Dnone&limit=5&limit=x`);
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json().items.map((item: { metadata: { name: string } }) => item.metadata.name), ["labelled"]);
  assert.equal((await call("admin", "GET", "/api/folders?permission=Edit&permission=View&parentUid=&parentUid=x")).statusCode, 200);
  assert.equal((await call("admin", "GET", "/api/search?query=plain&query=x&type=dash-db&type=x")).json().length, 1);
});

test("refuses deeply nested JSON with a client error", async (context) => {
  const { call } = await createResourceApp(context);
  const nested = (levels: number) => `${"[".repeat(levels)}${"]".repeat(levels)}`;
  const save = (levels: number) => call(
    "admin",
    "POST",
    "/api/dashboards/db",
    `{"dashboard":{"uid":"deep","title":"Deep","schemaVersion":42,"panels":[{"id":1,"type":"text","options":{"value":${nested(levels)}}}]}}`,
    { "content-type": "application/json" },
  );
  const refused = await save(20_000);
  assert.equal(refused.statusCode, 400, refused.body.slice(0, 200));
  assert.equal(refused.json().reason, "BadRequest");
  const accepted = await save(100);
  assert.equal(accepted.statusCode, 200, accepted.body);
});

test("reports an unusable X-Grafana-Org-Id in the error format of each route group", async (context) => {
  const { addUser, call, users } = await createResourceApp(context);
  await addUser("viewer", "Viewer");
  const other = users.createOrganization("Other organization", 1);
  const get = (login: string, url: string, organization: string) =>
    call(login, "GET", url, undefined, { "x-grafana-org-id": organization });

  for (const [login, organization, statusCode, reason] of [
    ["viewer", "abc", 400, "BadRequest"],
    ["viewer", String(other.id), 403, "Forbidden"],
    ["admin", "9999", 404, "NotFound"],
  ] as const) {
    const resource = await get(login, dashboardPath, organization);
    const legacy = await get(login, "/api/library-elements", organization);
    const user = await get(login, "/api/user", organization);
    assert.equal(resource.statusCode, user.statusCode, resource.body);
    assert.equal(resource.statusCode, statusCode, resource.body);
    assert.deepEqual([resource.json().kind, resource.json().reason, resource.json().code], ["Status", reason, statusCode]);
    assert.equal(legacy.statusCode, statusCode, legacy.body);
    assert.equal(typeof legacy.json().message, "string");
    assert.equal(legacy.json().kind, undefined);
  }

  const otherPath = `/apis/dashboard.grafana.app/v2/namespaces/org-${other.id}/dashboards`;
  assert.equal((await get("admin", otherPath, String(other.id))).statusCode, 200);
  const aliasPath = "/apis/dashboard.grafana.app/v2beta1/namespaces/default/dashboards";
  assert.equal((await call("viewer", "GET", aliasPath)).statusCode, 200);
  assert.equal((await get("viewer", aliasPath, String(other.id))).statusCode, 403, "another served version checks it too");
});

test("logs an unexpected error and keeps its text from the client", async (context) => {
  const lines: string[] = [];
  const { call, resources } = await createResourceApp(context, {
    logger: { level: "error", stream: { write: (line: string) => lines.push(line) } },
  });
  context.mock.method(resources, "list", () => {
    throw new Error("SQLITE_ERROR: no such column: secret_column");
  });
  const response = await call("admin", "GET", "/apis/playlist.grafana.app/v1/namespaces/default/playlists");
  assert.equal(response.statusCode, 500, response.body);
  assert.equal(response.json().reason, "InternalError");
  assert.doesNotMatch(response.body, /secret_column|SQLITE/);
  assert.equal(lines.filter((line) => line.includes("secret_column")).length, 1);
});

test("does not read the database once per resource for lists and searches", async (context) => {
  const { addUser, call, database } = await createResourceApp(context);
  await addUser("viewer", "Viewer");
  await call("admin", "POST", folderPath, folderResource("parent"));
  await call("admin", "POST", folderPath, folderResource("child", "parent"));
  await call("admin", "POST", "/api/library-elements", { uid: "shared", name: "Shared", kind: 1, model: { type: "text" } });
  for (let index = 0; index < 60; index += 1) {
    const saved = await call("admin", "POST", "/api/dashboards/db", {
      dashboard: { uid: `dashboard-${index}`, title: `Dashboard ${index}`, panels: [], schemaVersion: 42 }, folderUid: "child",
    });
    assert.equal(saved.statusCode, 200, saved.body);
  }
  const reads = [context.mock.method(database, "get"), context.mock.method(database, "all")];
  for (const url of [
    `${dashboardPath}?limit=10`,
    "/api/search?limit=60",
    "/api/dashboards/tags",
    "/api/folders",
    "/api/library-elements",
    "/api/library-elements/shared/connections",
  ]) {
    reads.forEach((read) => read.mock.resetCalls());
    const response = await call("viewer", "GET", url);
    assert.equal(response.statusCode, 200, response.body);
    const count = reads.reduce((total, read) => total + read.mock.callCount(), 0);
    assert.ok(count <= 25, `${url} used ${count} queries`);
  }
});

test("pages through a filtered list without gaps or repeats", async (context) => {
  const { addUser, call } = await createResourceApp(context);
  await addUser("viewer", "Viewer");
  await call("admin", "POST", folderPath, folderResource("secret"));
  await call("admin", "POST", "/api/folders/secret/permissions", { items: [{ role: "Editor", permission: 2 }] });
  for (let index = 0; index < 9; index += 1) {
    await call("admin", "POST", dashboardPath, dashboardResource(`page-${index}`, index % 3 === 1 ? "secret" : undefined));
  }
  const pages = async (login: string) => {
    const names: string[][] = [];
    let next = "";
    do {
      const response = await call(login, "GET", `${dashboardPath}?limit=4${next ? `&continue=${encodeURIComponent(next)}` : ""}`);
      assert.equal(response.statusCode, 200, response.body);
      const page = response.json();
      names.push(page.items.map((item: { metadata: { name: string } }) => item.metadata.name));
      next = page.metadata.continue ?? "";
    } while (next);
    return names;
  };
  assert.deepEqual(await pages("admin"), [
    ["page-0", "page-1", "page-2", "page-3"], ["page-4", "page-5", "page-6", "page-7"], ["page-8"],
  ]);
  assert.deepEqual(await pages("viewer"), [["page-0", "page-2", "page-3", "page-5"], ["page-6", "page-8"]]);
});

test("limits the work of a regular expression in a search", async (context) => {
  const { call } = await createResourceApp(context);
  const playlistPath = "/apis/playlist.grafana.app/v1/namespaces/default/playlists";
  for (const name of ["node-cpu-usage", "a".repeat(40)]) {
    const created = await call("admin", "POST", playlistPath, {
      apiVersion: "playlist.grafana.app/v1", kind: "Playlist", metadata: { name }, spec: { title: name, interval: "5m", items: [] },
    });
    assert.equal(created.statusCode, 201, created.body);
  }
  const search = (pattern: string) =>
    call("admin", "POST", `${playlistPath}/search`, { where: { regex: { field: "name", pattern } } });
  for (const pattern of [".*cpu.*", "(node|disk)-.*", "node-[a-z]+-[a-z]+", ".*(cpu|memory).*(usage|load)?"]) {
    const response = await search(pattern);
    assert.equal(response.statusCode, 200, `${pattern}: ${response.body}`);
    assert.equal(response.json().items.length, 1, pattern);
  }
  const started = performance.now();
  for (const pattern of [`${".*".repeat(7)}!`, "(a+)+!", "(a|aa)+!", `${"a?".repeat(30)}!`, "[a-z]*a*[a-z]*a*[a-z]*!"]) {
    const response = await search(pattern);
    assert.equal(response.statusCode, 422, `${pattern}: ${response.body}`);
  }
  assert.ok(performance.now() - started < 1_000);
});
