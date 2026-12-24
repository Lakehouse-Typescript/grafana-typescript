import assert from "node:assert/strict";
import test from "node:test";

import { SqliteDatabase } from "../src/database/sqlite-database.js";
import type { AuthenticatedIdentity } from "../src/identity/authentication.js";
import { createResourcePermissionResolver, effectiveResourcePermission } from "../src/resources/permissions.js";
import { ResourceStore, type ResourceDefinition } from "../src/resources/resource-store.js";
import { dashboardDefinition, folderDefinition } from "../src/resources/routes.js";
import { createResourceApp, dashboardResource, folderResource } from "./support/resource-app.js";

const folderPath = "/apis/folder.grafana.app/v1/namespaces/default/folders";
const dashboardPath = "/apis/dashboard.grafana.app/v2/namespaces/default/dashboards";
const libraryPanelPath = "/apis/dashboard.grafana.app/v1beta1/namespaces/default/librarypanels";

interface PermissionRow {
  role?: string;
  userId: number;
  permission: number;
  inherited: boolean;
}

type Grants = Parameters<ResourceStore["replaceAccessGrants"]>[4];

function setGrants(store: ResourceStore, definition: ResourceDefinition, name: string, grants: Grants): void {
  store.replaceAccessGrants(definition, "default", name, 1, grants);
}

test("adds up grants along the folder chain and lets grants at the top replace the role access", () => {
  const database = new SqliteDatabase(":memory:");
  try {
    const store = new ResourceStore(database);
    store.create(folderDefinition, "default", folderResource("top"));
    store.create(folderDefinition, "default", folderResource("nested", "top"));
    store.create(dashboardDefinition, "default", dashboardResource("deep", "nested"));
    store.create(dashboardDefinition, "default", dashboardResource("root"));

    const identity = (id: number, organizationRole: string) => ({
      method: "session",
      user: { id, organizationId: 1, organizationRole, serverAdmin: false },
    }) as unknown as AuthenticatedIdentity;
    const viewer = identity(10, "Viewer");
    const granted = identity(11, "Viewer");
    const editor = identity(12, "Editor");
    const administrator = identity(13, "Admin");
    const level = (as: AuthenticatedIdentity, name: string, definition = dashboardDefinition) => {
      const resource = store.get(definition, "default", name);
      assert.ok(resource);
      const single = effectiveResourcePermission(store, undefined, as, definition, folderDefinition, "default", name);
      const batched = createResourcePermissionResolver(store, undefined, as, folderDefinition, "default")(definition, resource);
      assert.equal(batched, single, `${name}: the batched resolver disagrees`);
      return single;
    };
    const levels = (name: string) => [viewer, granted, editor, administrator].map((as) => level(as, name));

    assert.deepEqual(levels("deep"), [1, 1, 2, 4], "role defaults");

    setGrants(store, dashboardDefinition, "deep", [{ subjectKind: "user", subjectId: 11, permission: 2 }]);
    assert.deepEqual(levels("deep"), [1, 2, 2, 4], "a grant on a dashboard in a folder only adds access");

    setGrants(store, folderDefinition, "nested", [{ subjectKind: "role", subjectId: "Viewer", permission: 2 }]);
    assert.deepEqual(levels("deep"), [2, 2, 2, 4], "a grant on a nested folder only adds access");
    setGrants(store, folderDefinition, "nested", []);

    setGrants(store, folderDefinition, "top", [{ subjectKind: "role", subjectId: "Editor", permission: 2 }]);
    assert.deepEqual(levels("deep"), [0, 2, 2, 4], "without Viewer at the top only the own grant is left");
    assert.equal(level(viewer, "nested", folderDefinition), 0);
    assert.equal(level(editor, "nested", folderDefinition), 2);

    setGrants(store, folderDefinition, "top", [{ subjectKind: "role", subjectId: "Editor", permission: 1 }]);
    assert.equal(level(editor, "deep"), 1, "a stored role grant can lower the role access");
    assert.deepEqual(levels("root"), [1, 1, 2, 4], "another folder does not matter");

    setGrants(store, dashboardDefinition, "root", [{ subjectKind: "user", subjectId: 11, permission: 1 }]);
    assert.deepEqual(levels("root"), [0, 1, 0, 4], "grants on a dashboard outside folders replace the role access");
    setGrants(store, dashboardDefinition, "root", []);
    setGrants(store, folderDefinition, "general", [{ subjectKind: "user", subjectId: 11, permission: 2 }]);
    assert.deepEqual(levels("root"), [0, 2, 0, 4], "grants on General do so too");
    setGrants(store, dashboardDefinition, "root", [{ subjectKind: "role", subjectId: "Viewer", permission: 1 }]);
    assert.deepEqual(levels("root"), [1, 2, 0, 4], "both add up");
  } finally {
    database.close();
  }
});

test("treats a folder annotation that names General like none at all", () => {
  for (const topLevel of [undefined, "", "general"]) {
    const database = new SqliteDatabase(":memory:");
    try {
      const store = new ResourceStore(database);
      const place = <Resource extends { metadata: { annotations: object } }>(resource: Resource) => ({
        ...resource,
        metadata: { ...resource.metadata, annotations: topLevel === undefined ? {} : { "grafana.app/folder": topLevel } },
      });
      // The annotation can only name General when somebody has created a folder with that name.
      store.create(folderDefinition, "default", folderResource("general"));
      store.create(folderDefinition, "default", place(folderResource("top")));
      store.create(folderDefinition, "default", folderResource("nested", "top"));
      store.create(dashboardDefinition, "default", dashboardResource("deep", "nested"));
      store.create(dashboardDefinition, "default", place(dashboardResource("root")));
      const viewer = {
        method: "session",
        user: { id: 10, organizationId: 1, organizationRole: "Viewer", serverAdmin: false },
      } as unknown as AuthenticatedIdentity;
      const levels = () => ([
        [folderDefinition, "top"], [folderDefinition, "nested"], [dashboardDefinition, "deep"], [dashboardDefinition, "root"],
      ] as const).map(([definition, name]) => {
        const resource = store.get(definition, "default", name);
        assert.ok(resource);
        const single = effectiveResourcePermission(store, undefined, viewer, definition, folderDefinition, "default", name);
        assert.equal(createResourcePermissionResolver(store, undefined, viewer, folderDefinition, "default")(definition, resource), single);
        return single;
      });
      const spelling = `folder annotation ${topLevel}`;
      assert.deepEqual(levels(), [1, 1, 1, 1], spelling);
      setGrants(store, folderDefinition, "general", [{ subjectKind: "role", subjectId: "Viewer", permission: 2 }]);
      assert.deepEqual(levels(), [1, 1, 1, 2], `${spelling}: only dashboards share the top with General`);
      setGrants(store, folderDefinition, "top", [{ subjectKind: "role", subjectId: "Editor", permission: 2 }]);
      assert.deepEqual(levels(), [0, 0, 0, 2], `${spelling}: grants on the top folder replace the role access`);
    } finally {
      database.close();
    }
  }
});

test("hides a restricted folder and everything below it from lists and searches", async (context) => {
  const { addUser, call } = await createResourceApp(context);
  await addUser("viewer", "Viewer");
  await addUser("editor", "Editor");
  for (const folder of [folderResource("top"), folderResource("nested", "top"), folderResource("open")]) {
    assert.equal((await call("admin", "POST", folderPath, folder)).statusCode, 201);
  }
  for (const dashboard of [dashboardResource("secret", "nested"), dashboardResource("public", "open")]) {
    assert.equal((await call("admin", "POST", dashboardPath, dashboard)).statusCode, 201);
  }
  const restricted = await call("admin", "POST", "/api/folders/top/permissions", { items: [{ role: "Editor", permission: 1 }] });
  assert.equal(restricted.statusCode, 200, restricted.body);

  const names = async (login: string, url: string) => (await call(login, "GET", url)).json().items
    .map((item: { metadata: { name: string } }) => item.metadata.name).sort();
  assert.deepEqual(await names("viewer", dashboardPath), ["public"]);
  assert.deepEqual(await names("viewer", folderPath), ["open"]);
  assert.deepEqual(await names("editor", dashboardPath), ["public", "secret"]);
  const legacyUids = async (login: string, url: string) =>
    (await call(login, "GET", url)).json().map((item: { uid: string }) => item.uid).sort();
  assert.deepEqual(await legacyUids("viewer", "/api/search"), ["open", "public"]);
  assert.deepEqual(await legacyUids("viewer", "/api/folders"), ["open"]);
  assert.deepEqual((await call("viewer", "GET", "/api/dashboards/tags")).json(), [{ term: "operational", count: 1 }]);

  assert.equal((await call("viewer", "GET", `${dashboardPath}/secret`)).statusCode, 403);
  assert.equal((await call("viewer", "GET", "/api/dashboards/uid/secret")).statusCode, 403);
});

test("reports own, inherited and default entries on the legacy permission routes", async (context) => {
  const { addUser, call } = await createResourceApp(context);
  const viewer = await addUser("viewer", "Viewer");
  await call("admin", "POST", folderPath, folderResource("top"));
  await call("admin", "POST", folderPath, folderResource("nested", "top"));
  await call("admin", "POST", dashboardPath, dashboardResource("deep", "nested"));
  await call("admin", "POST", dashboardPath, dashboardResource("root"));
  await call("admin", "POST", folderPath, folderResource("general"));
  await call("admin", "POST", dashboardPath, dashboardResource("general-root", "general"));

  const rows = async (url: string) => {
    const response = await call("admin", "GET", `${url}/permissions`);
    assert.equal(response.statusCode, 200, response.body);
    return (response.json() as PermissionRow[]).map(({ role, userId, permission, inherited }) =>
      [role ?? userId, permission, inherited]);
  };
  assert.deepEqual(await rows("/api/folders/top"), [["Editor", 2, false], ["Viewer", 1, false]]);
  assert.deepEqual(await rows("/api/dashboards/uid/root"), [["Editor", 2, false], ["Viewer", 1, false]]);
  assert.deepEqual(await rows("/api/dashboards/uid/general-root"), [["Editor", 2, false], ["Viewer", 1, false]]);
  assert.deepEqual(await rows("/api/dashboards/uid/deep"), [["Editor", 2, true], ["Viewer", 1, true]]);

  await call("admin", "POST", "/api/dashboards/uid/deep/permissions", { items: [{ userId: viewer.id, permission: 2 }] });
  assert.deepEqual(await rows("/api/dashboards/uid/deep"), [[viewer.id, 2, false], ["Editor", 2, true], ["Viewer", 1, true]]);

  await call("admin", "POST", "/api/folders/top/permissions", { items: [{ role: "Editor", permission: 1 }] });
  assert.deepEqual(await rows("/api/dashboards/uid/deep"), [[viewer.id, 2, false], ["Editor", 1, true]]);
  assert.deepEqual(await rows("/api/folders/top"), [["Editor", 1, false]]);

  await call("admin", "POST", "/api/dashboards/uid/root/permissions", { items: [{ role: "Editor", permission: 2 }] });
  assert.deepEqual(await rows("/api/dashboards/uid/root"), [["Editor", 2, false]]);
});

test("keeps the role access of existing grants when a database is upgraded", () => {
  const database = new SqliteDatabase(":memory:");
  try {
    const store = new ResourceStore(database);
    store.create(folderDefinition, "default", folderResource("top"));
    store.create(dashboardDefinition, "default", dashboardResource("deep", "top"));
    store.create(folderDefinition, "default", folderResource("general"));
    store.create(folderDefinition, "default", folderResource("general-folder", "general"));
    store.create(dashboardDefinition, "default", dashboardResource("general-dashboard", "general"));
    setGrants(store, folderDefinition, "general-folder", [{ subjectKind: "user", subjectId: 11, permission: 2 }]);
    setGrants(store, dashboardDefinition, "general-dashboard", [{ subjectKind: "user", subjectId: 11, permission: 2 }]);
    setGrants(store, folderDefinition, "top", [
      { subjectKind: "user", subjectId: 11, permission: 2 },
      { subjectKind: "role", subjectId: "Viewer", permission: 2 },
    ]);
    setGrants(store, folderDefinition, "general", [{ subjectKind: "user", subjectId: 11, permission: 4 }]);
    setGrants(store, dashboardDefinition, "deep", [{ subjectKind: "user", subjectId: 11, permission: 4 }]);
    database.exec("DELETE FROM grafana_resource_schema_migration WHERE version = 12;");

    let upgraded = new ResourceStore(database);
    const grants = (definition: ResourceDefinition, name: string) => upgraded.listAccessGrants(definition, "default", name, 1)
      .map(({ subjectId, permission }) => `${subjectId}:${permission}`).sort();
    assert.deepEqual(grants(folderDefinition, "top"), ["11:2", "Editor:2", "Viewer:2"]);
    assert.deepEqual(grants(folderDefinition, "general"), ["11:4", "Editor:2", "Viewer:1"]);
    assert.deepEqual(grants(folderDefinition, "general-folder"), ["11:2", "Editor:2", "Viewer:1"]);
    assert.deepEqual(grants(dashboardDefinition, "general-dashboard"), ["11:2", "Editor:2", "Viewer:1"]);
    assert.deepEqual(grants(dashboardDefinition, "deep"), ["11:4"], "grants inside a folder still only add access");

    const level = (organizationRole: string, definition: ResourceDefinition, name: string) => effectiveResourcePermission(
      upgraded,
      undefined,
      { method: "session", user: { id: 12, organizationId: 1, organizationRole, serverAdmin: false } } as unknown as AuthenticatedIdentity,
      definition,
      folderDefinition,
      "default",
      name,
    );
    for (const [definition, name] of [
      [folderDefinition, "general-folder"], [dashboardDefinition, "general-dashboard"], [dashboardDefinition, "deep"],
    ] as const) {
      assert.deepEqual([level("Editor", definition, name) >= 2, level("Viewer", definition, name) >= 1], [true, true], name);
    }

    setGrants(upgraded, folderDefinition, "top", [{ subjectKind: "user", subjectId: 11, permission: 2 }]);
    upgraded = new ResourceStore(database);
    assert.deepEqual(grants(folderDefinition, "top"), ["11:2"], "a later start adds nothing");
  } finally {
    database.close();
  }
});

test("applies folder permissions to library panels on both APIs", async (context) => {
  const { addUser, call } = await createResourceApp(context);
  const viewer = await addUser("viewer", "Viewer");
  await addUser("outsider", "Viewer");
  await addUser("editor", "Editor");
  await call("admin", "POST", folderPath, folderResource("private"));
  await call("admin", "POST", folderPath, folderResource("open"));
  const panel = (uid: string, folderUid?: string) => ({
    uid, name: `Panel ${uid}`, kind: 1, model: { type: "text", title: uid }, ...(folderUid ? { folderUid } : {}),
  });
  assert.equal((await call("admin", "POST", "/api/library-elements", panel("hidden", "private"))).statusCode, 200);
  assert.equal((await call("admin", "POST", "/api/library-elements", panel("shared", "open"))).statusCode, 200);
  await call("admin", "POST", "/api/folders/private/permissions", { items: [{ userId: viewer.id, permission: 2 }] });

  const uids = async (login: string) => (await call(login, "GET", "/api/library-elements")).json().result.elements
    .map((element: { uid: string }) => element.uid).sort();
  assert.deepEqual(await uids("outsider"), ["shared"]);
  assert.deepEqual(await uids("viewer"), ["hidden", "shared"]);

  for (const url of [
    "/api/library-elements/hidden",
    "/api/library-elements/hidden/connections",
    `${libraryPanelPath}/hidden`,
    `${libraryPanelPath}/hidden/status`,
  ]) {
    assert.equal((await call("editor", "GET", url)).statusCode, 403, url);
    assert.equal((await call("viewer", "GET", url)).statusCode, 200, url);
  }
  assert.equal((await call("outsider", "GET", "/api/library-elements/name/Panel%20hidden")).json().result?.length ?? 0, 0);

  const status = { status: {} };
  assert.equal((await call("editor", "PATCH", `${libraryPanelPath}/hidden/status`, status)).statusCode, 403);
  const current = (await call("admin", "GET", `${libraryPanelPath}/hidden`)).json();
  assert.equal((await call("editor", "PUT", `${libraryPanelPath}/hidden/status`, { ...current, ...status })).statusCode, 403);
  assert.equal((await call("editor", "PATCH", `${libraryPanelPath}/shared/status`, status)).statusCode, 200);

  const deletedCollection = await call("editor", "DELETE", libraryPanelPath);
  assert.equal(deletedCollection.statusCode, 403, deletedCollection.body);
  assert.deepEqual(await uids("admin"), ["hidden", "shared"], "a refused collection delete removes nothing");

  const rename = { name: "Renamed", kind: 1, version: 1 };
  assert.equal((await call("editor", "PATCH", "/api/library-elements/hidden", rename)).statusCode, 403);
  assert.equal((await call("editor", "DELETE", "/api/library-elements/hidden")).statusCode, 403);
  assert.equal((await call("editor", "POST", "/api/library-elements", panel("intruder", "private"))).statusCode, 403);
  assert.equal((await call("editor", "PATCH", "/api/library-elements/shared", { ...rename, folderUid: "private" })).statusCode, 403);
  assert.equal((await call("viewer", "POST", "/api/library-elements", panel("top-level"))).statusCode, 403);
  const renamed = await call("viewer", "PATCH", "/api/library-elements/hidden", rename);
  assert.equal(renamed.statusCode, 200, renamed.body);
  assert.equal((await call("viewer", "DELETE", "/api/library-elements/hidden")).statusCode, 200);
});

test("lets only editors move a folder to the top level", async (context) => {
  const { addUser, call } = await createResourceApp(context);
  const viewer = await addUser("viewer", "Viewer");
  await addUser("editor", "Editor");
  await call("admin", "POST", folderPath, folderResource("top"));
  await call("admin", "POST", folderPath, folderResource("nested", "top"));
  await call("admin", "POST", "/api/folders/nested/permissions", { items: [{ userId: viewer.id, permission: 2 }] });

  assert.equal((await call("viewer", "POST", "/api/folders/nested/move", { parentUid: "" })).statusCode, 403);
  assert.equal((await call("viewer", "PATCH", `${folderPath}/nested`, {
    metadata: { annotations: { "grafana.app/folder": null } },
  })).statusCode, 403);
  const missing = await call("editor", "POST", "/api/folders/nested/move", {});
  assert.equal(missing.statusCode, 400, missing.body);
  const moved = await call("editor", "POST", "/api/folders/nested/move", { parentUID: null });
  assert.equal(moved.statusCode, 200, moved.body);
  assert.equal((await call("admin", "GET", `${folderPath}/nested`)).json().metadata.annotations["grafana.app/folder"], undefined);
});
