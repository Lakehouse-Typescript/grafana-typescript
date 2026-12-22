import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { ServiceAccountStore } from "../src/identity/service-account-store.js";
import { UserStore } from "../src/identity/user-store.js";
import { TeamStore } from "../src/identity/team-store.js";
import { ResourceStore } from "../src/resources/resource-store.js";
import { dashboardDefinition, folderDefinition } from "../src/resources/routes.js";

function createConfig(allowOrganizationCreation = true): GrafanaConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "organization-test" },
    anonymous: { hideVersion: false },
    security: {
      disableInitialAdminCreation: false,
      allowOrganizationCreation,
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
}

function basic(login: string, password: string): string {
  return `Basic ${Buffer.from(`${login}:${password}`).toString("base64")}`;
}

async function createApp(
  context: { after(callback: () => void | Promise<void>): void },
  allowOrganizationCreation = true,
  withTeamStore = false,
  hiddenUsers?: string[],
) {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const serviceAccounts = new ServiceAccountStore(database);
  const resources = new ResourceStore(database);
  const teams = withTeamStore ? new TeamStore(database) : undefined;
  const config = createConfig(allowOrganizationCreation);
  if (hiddenUsers) {
    config.users = {
      allowSignUp: false,
      verifyEmailEnabled: false,
      autoAssignOrg: true,
      autoAssignOrgId: 1,
      hiddenUsers,
    };
  }
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({
    config,
    database,
    userStore: users,
    serviceAccountStore: serviceAccounts,
    resourceStore: resources,
    ...(teams ? { teamStore: teams } : {}),
  });
  context.after(() => app.close());
  return { app, database, users, serviceAccounts, resources, teams };
}

test("returns current organization details and protects its user list", async (context) => {
  const { app, users } = await createApp(context);
  const adminAuthorization = basic("admin", "admin");
  const admin = users.getProfileByLoginOrEmail("admin");
  assert.ok(admin);

  const organization = await app.inject({ method: "GET", url: "/api/org/", headers: { authorization: adminAuthorization } });
  assert.equal(organization.statusCode, 200);
  assert.deepEqual(organization.json(), {
    id: 1,
    name: "Main Org.",
    address: { address1: "", address2: "", city: "", zipCode: "", state: "", country: "" },
  });

  const organizations = await app.inject({ method: "GET", url: "/api/user/orgs", headers: { authorization: adminAuthorization } });
  assert.deepEqual(organizations.json(), [{ orgId: 1, name: "Main Org.", role: "Admin" }]);

  const members = await app.inject({ method: "GET", url: "/api/org/users", headers: { authorization: adminAuthorization } });
  assert.equal(members.statusCode, 200);
  assert.equal(members.json().length, 1);
  assert.equal(members.json()[0].userId, 1);
  assert.equal(members.json()[0].role, "Admin");
  assert.equal(members.json()[0].uid, admin.uid);
  assert.equal(members.json()[0].name, admin.name);
  assert.equal(typeof members.json()[0].created, "string");
  assert.deepEqual(members.json()[0].authLabels, []);
  assert.equal(members.json()[0].avatarUrl, "/avatar/46d229b033af06a191ff2267bca9ae56");

  const lookup = await app.inject({ method: "GET", url: "/api/org/users/lookup", headers: { authorization: adminAuthorization } });
  assert.deepEqual(lookup.json(), [{
    uid: admin.uid,
    userId: 1,
    login: "admin",
    avatarUrl: "/avatar/46d229b033af06a191ff2267bca9ae56",
  }]);

  const viewer = await users.createUser({
    login: "viewer",
    email: "viewer@example.test",
    password: "viewer-password",
    organizationId: 1,
    role: "Viewer",
  });
  const filteredMembers = await app.inject({
    method: "GET",
    url: "/api/org/users?query=VIEWER&limit=1",
    headers: { authorization: adminAuthorization },
  });
  assert.equal(filteredMembers.statusCode, 200, filteredMembers.body);
  assert.equal(filteredMembers.json().length, 1);
  assert.equal(filteredMembers.json()[0].userId, viewer.id);
  const byUserId = await app.inject({
    method: "GET",
    url: `/api/org/users?userId=${viewer.id}`,
    headers: { authorization: adminAuthorization },
  });
  assert.equal(byUserId.json().length, 1);
  assert.equal(byUserId.json()[0].uid, viewer.uid);
  const byUserUid = await app.inject({
    method: "GET",
    url: `/api/org/users?userUid=${viewer.uid}`,
    headers: { authorization: adminAuthorization },
  });
  assert.equal(byUserUid.json().length, 1);
  assert.equal(byUserUid.json()[0].userId, viewer.id);
  const conflictingUserFilters = await app.inject({
    method: "GET",
    url: `/api/org/users?userId=${viewer.id}&userUid=${viewer.uid}`,
    headers: { authorization: adminAuthorization },
  });
  assert.equal(conflictingUserFilters.statusCode, 400);

  const filteredLookup = await app.inject({
    method: "GET",
    url: "/api/org/users/lookup?query=VIEWER&limit=1",
    headers: { authorization: adminAuthorization },
  });
  assert.deepEqual(filteredLookup.json(), [{
    uid: viewer.uid,
    userId: viewer.id,
    login: viewer.login,
    avatarUrl: `/avatar/${createHash("md5").update(viewer.email).digest("hex")}`,
  }]);
  const denied = await app.inject({
    method: "GET",
    url: "/api/org/users",
    headers: { authorization: basic("viewer", "viewer-password") },
  });
  assert.equal(denied.statusCode, 403);

  const rename = await app.inject({
    method: "PUT",
    url: "/api/org",
    headers: { authorization: adminAuthorization },
    payload: { name: "Main Operations" },
  });
  assert.equal(rename.statusCode, 200);
  assert.deepEqual(rename.json(), { message: "Organization updated" });
  assert.equal((await app.inject({ method: "GET", url: "/api/org/", headers: { authorization: adminAuthorization } })).json().name, "Main Operations");

  const address = await app.inject({
    method: "PUT",
    url: "/api/org/address",
    headers: { authorization: adminAuthorization },
    payload: { address1: "1 Grafana Way", address2: "Suite 4", city: "Berlin", zipcode: "10115", state: "BE", country: "DE" },
  });
  assert.equal(address.statusCode, 200, address.body);
  assert.deepEqual(address.json(), { message: "Address updated" });
  assert.deepEqual((await app.inject({ method: "GET", url: "/api/org/", headers: { authorization: adminAuthorization } })).json().address, {
    address1: "1 Grafana Way",
    address2: "Suite 4",
    city: "Berlin",
    zipCode: "10115",
    state: "BE",
    country: "DE",
  });
});

test("allows team, folder, and dashboard administrators to use organization-user lookup", async (context) => {
  const { app, users, resources, teams } = await createApp(context, true, true);
  assert.ok(teams);
  const teamAdmin = await users.createUser({
    login: "lookup-team-admin",
    email: "lookup-team-admin@example.test",
    password: "lookup-team-admin-password",
    organizationId: 1,
    role: "Viewer",
  });
  const folderAdmin = await users.createUser({
    login: "lookup-folder-admin",
    email: "lookup-folder-admin@example.test",
    password: "lookup-folder-admin-password",
    organizationId: 1,
    role: "Viewer",
  });
  const dashboardAdmin = await users.createUser({
    login: "lookup-dashboard-admin",
    email: "lookup-dashboard-admin@example.test",
    password: "lookup-dashboard-admin-password",
    organizationId: 1,
    role: "Viewer",
  });
  const generalFolderAdmin = await users.createUser({
    login: "lookup-general-folder-admin",
    email: "lookup-general-folder-admin@example.test",
    password: "lookup-general-folder-admin-password",
    organizationId: 1,
    role: "Viewer",
  });
  const viewer = await users.createUser({
    login: "lookup-plain-viewer",
    email: "lookup-plain-viewer@example.test",
    password: "lookup-plain-viewer-password",
    organizationId: 1,
    role: "Viewer",
  });

  const team = teams.createTeam(1, { title: "Lookup Team" });
  teams.addMember(1, team.uid, teamAdmin.id, "admin");
  resources.create(folderDefinition, "default", {
    apiVersion: "folder.grafana.app/v1",
    kind: "Folder",
    metadata: { name: "lookup-folder" },
    spec: { title: "Lookup Folder" },
  });
  resources.create(dashboardDefinition, "default", {
    apiVersion: "dashboard.grafana.app/v2",
    kind: "Dashboard",
    metadata: { name: "lookup-dashboard" },
    spec: { title: "Lookup Dashboard" },
  });
  resources.replaceAccessGrants(folderDefinition, "default", "lookup-folder", 1, [
    { subjectKind: "user", subjectId: folderAdmin.id, permission: 4 },
  ]);
  resources.replaceAccessGrants(dashboardDefinition, "default", "lookup-dashboard", 1, [
    { subjectKind: "user", subjectId: dashboardAdmin.id, permission: 4 },
  ]);
  resources.replaceAccessGrants(folderDefinition, "default", "general", 1, [
    { subjectKind: "user", subjectId: generalFolderAdmin.id, permission: 4 },
  ]);

  for (const [user, password] of [
    [teamAdmin, "lookup-team-admin-password"],
    [folderAdmin, "lookup-folder-admin-password"],
    [dashboardAdmin, "lookup-dashboard-admin-password"],
    [generalFolderAdmin, "lookup-general-folder-admin-password"],
  ] as const) {
    const lookup = await app.inject({
      method: "GET",
      url: `/api/org/users/lookup?query=${encodeURIComponent(user.login)}&limit=1`,
      headers: { authorization: basic(user.login, password) },
    });
    assert.equal(lookup.statusCode, 200, lookup.body);
    assert.deepEqual(lookup.json(), [{
      uid: user.uid,
      userId: user.id,
      login: user.login,
      avatarUrl: `/avatar/${createHash("md5").update(user.email).digest("hex")}`,
    }]);
  }

  const viewerLookup = await app.inject({
    method: "GET",
    url: "/api/org/users/lookup",
    headers: { authorization: basic(viewer.login, "lookup-plain-viewer-password") },
  });
  assert.equal(viewerLookup.statusCode, 403);
});

test("keeps configured hidden users out of lookup results except for server admins and themselves", async (context) => {
  const { app, users } = await createApp(context, true, false, ["lookup-hidden-target", "lookup-hidden-self"]);
  const organizationAdmin = await users.createUser({
    login: "lookup-hidden-self",
    email: "lookup-hidden-self@example.test",
    password: "lookup-hidden-self-password",
    organizationId: 1,
    role: "Admin",
  });
  const hiddenTarget = await users.createUser({
    login: "lookup-hidden-target",
    email: "lookup-hidden-target@example.test",
    password: "lookup-hidden-target-password",
    organizationId: 1,
    role: "Viewer",
  });

  const hiddenTargetLookup = await app.inject({
    method: "GET",
    url: "/api/org/users/lookup?query=lookup-hidden-target&limit=1",
    headers: { authorization: basic(organizationAdmin.login, "lookup-hidden-self-password") },
  });
  assert.equal(hiddenTargetLookup.statusCode, 200);
  assert.deepEqual(hiddenTargetLookup.json(), []);

  const selfLookup = await app.inject({
    method: "GET",
    url: "/api/org/users/lookup?query=lookup-hidden-self&limit=1",
    headers: { authorization: basic(organizationAdmin.login, "lookup-hidden-self-password") },
  });
  assert.deepEqual(selfLookup.json(), [{
    uid: organizationAdmin.uid,
    userId: organizationAdmin.id,
    login: organizationAdmin.login,
    avatarUrl: `/avatar/${createHash("md5").update(organizationAdmin.email).digest("hex")}`,
  }]);

  const serverAdminLookup = await app.inject({
    method: "GET",
    url: "/api/org/users/lookup?query=lookup-hidden-target&limit=1",
    headers: { authorization: basic("admin", "admin") },
  });
  assert.deepEqual(serverAdminLookup.json(), [{
    uid: hiddenTarget.uid,
    userId: hiddenTarget.id,
    login: hiddenTarget.login,
    avatarUrl: `/avatar/${createHash("md5").update(hiddenTarget.email).digest("hex")}`,
  }]);

  const organizationUsers = await app.inject({
    method: "GET",
    url: "/api/org/users",
    headers: { authorization: basic(organizationAdmin.login, "lookup-hidden-self-password") },
  });
  assert.deepEqual(organizationUsers.json().map((user: { userId: number }) => user.userId), [1, organizationAdmin.id]);

  const organizationUserSearch = await app.inject({
    method: "GET",
    url: "/api/org/users/search?query=lookup-hidden&perpage=1&page=1&sort=name-asc",
    headers: { authorization: basic(organizationAdmin.login, "lookup-hidden-self-password") },
  });
  assert.equal(organizationUserSearch.json().totalCount, 1);
  assert.deepEqual(organizationUserSearch.json().orgUsers.map((user: { userId: number }) => user.userId), [organizationAdmin.id]);
});

test("searches current organization users with Grafana pagination and response fields", async (context) => {
  const { app, database, users } = await createApp(context);
  const adminAuthorization = basic("admin", "admin");
  const analyst = await users.createUser({
    login: "research-analyst",
    email: "analyst@example.test",
    password: "analyst-password",
    organizationId: 1,
    name: "Research Analyst",
    role: "Editor",
  });
  const reader = await users.createUser({
    login: "research-reader",
    email: "reader@example.test",
    password: "reader-password",
    organizationId: 1,
    name: "Research Reader",
    role: "Viewer",
  });

  const firstPage = await app.inject({
    method: "GET",
    url: "/api/org/users/search?query=research&perpage=1&page=1&sort=name-asc",
    headers: { authorization: adminAuthorization },
  });
  assert.equal(firstPage.statusCode, 200, firstPage.body);
  assert.equal(firstPage.json().totalCount, 2);
  assert.equal(firstPage.json().page, 1);
  assert.equal(firstPage.json().perPage, 1);
  assert.equal(firstPage.json().orgUsers.length, 1);
  assert.deepEqual(firstPage.json().orgUsers[0], {
    orgId: 1,
    userId: 2,
    email: "analyst@example.test",
    avatarUrl: `/avatar/${createHash("md5").update("analyst@example.test").digest("hex")}`,
    login: "research-analyst",
    role: "Editor",
    lastSeenAt: null,
    uid: analyst.uid,
    name: "Research Analyst",
    created: analyst.createdAt,
    lastSeenAtAge: null,
    isDisabled: false,
    authLabels: [],
    isExternallySynced: false,
    isProvisioned: false,
  });

  const secondPage = await app.inject({
    method: "GET",
    url: "/api/org/users/search?query=RESEARCH&perpage=1&page=2&sort=name-asc",
    headers: { authorization: adminAuthorization },
  });
  assert.equal(secondPage.statusCode, 200, secondPage.body);
  assert.equal(secondPage.json().totalCount, 2);
  assert.equal(secondPage.json().page, 2);
  assert.equal(secondPage.json().orgUsers[0].login, "research-reader");

  const zeroPerPage = await app.inject({
    method: "GET",
    url: "/api/org/users/search?query=research&perpage=0",
    headers: { authorization: adminAuthorization },
  });
  assert.equal(zeroPerPage.json().perPage, 1_000);
  assert.equal(zeroPerPage.json().orgUsers.length, 2);

  database.run("UPDATE grafana_user SET last_seen_at = ? WHERE id = ?", Date.parse("2025-01-01T00:00:00.000Z"), analyst.id);
  database.run("UPDATE grafana_user SET last_seen_at = ? WHERE id = ?", Date.parse("2025-06-01T00:00:00.000Z"), reader.id);
  const recentFirst = await app.inject({
    method: "GET",
    url: "/api/org/users/search?query=research&perpage=1&sort=lastSeenAtAge-asc",
    headers: { authorization: adminAuthorization },
  });
  assert.equal(recentFirst.json().orgUsers[0].login, "research-reader");
  const olderFirst = await app.inject({
    method: "GET",
    url: "/api/org/users/search?query=research&perpage=1&sort=lastSeenAtAge-desc",
    headers: { authorization: adminAuthorization },
  });
  assert.equal(olderFirst.json().orgUsers[0].login, "research-analyst");

  const invalidSort = await app.inject({
    method: "GET",
    url: "/api/org/users/search?sort=createdAt-desc",
    headers: { authorization: adminAuthorization },
  });
  assert.equal(invalidSort.statusCode, 400);
});

test("searches users in an authorized organization with pagination and hidden-user filtering", async (context) => {
  const { app, users, serviceAccounts } = await createApp(context, true, false, ["research-hidden"]);
  const research = users.createOrganization("Research", 1);
  const researchAdmin = await users.createUser({
    login: "research-admin",
    email: "research-admin@example.test",
    password: "research-admin-password",
    organizationId: research.id,
    name: "Research Administrator",
    role: "Admin",
  });
  const researchReader = await users.createUser({
    login: "research-reader",
    email: "research-reader@example.test",
    password: "research-reader-password",
    organizationId: research.id,
    name: "Research Reader",
    role: "Viewer",
  });
  await users.createUser({
    login: "research-hidden",
    email: "research-hidden@example.test",
    password: "research-hidden-password",
    organizationId: research.id,
    name: "Research Hidden",
    role: "Viewer",
  });
  await users.createUser({
    login: "other-org-admin",
    email: "other-org-admin@example.test",
    password: "other-org-admin-password",
    organizationId: 1,
    role: "Admin",
  });

  const firstPage = await app.inject({
    method: "GET",
    url: `/api/orgs/${research.id}/users/search?query=research&perpage=1&page=1&sort=name-asc`,
    headers: { authorization: basic("research-admin", "research-admin-password") },
  });
  assert.equal(firstPage.statusCode, 200, firstPage.body);
  assert.equal(firstPage.json().totalCount, 2);
  assert.equal(firstPage.json().page, 1);
  assert.equal(firstPage.json().perPage, 1);
  const { lastSeenAt, lastSeenAtAge, ...firstPageUser } = firstPage.json().orgUsers[0];
  assert.deepEqual(firstPageUser, {
    orgId: research.id,
    userId: researchAdmin.id,
    email: researchAdmin.email,
    avatarUrl: `/avatar/${createHash("md5").update(researchAdmin.email).digest("hex")}`,
    login: researchAdmin.login,
    role: "Admin",
    uid: researchAdmin.uid,
    name: "Research Administrator",
    created: researchAdmin.createdAt,
    isDisabled: false,
    authLabels: [],
    isExternallySynced: false,
    isProvisioned: false,
  });
  assert.equal(typeof lastSeenAt, "string");
  assert.equal(typeof lastSeenAtAge, "string");

  const secondPage = await app.inject({
    method: "GET",
    url: `/api/orgs/${research.id}/users/search?query=RESEARCH&perpage=1&page=2&sort=name-asc`,
    headers: { authorization: basic("research-admin", "research-admin-password") },
  });
  assert.equal(secondPage.statusCode, 200, secondPage.body);
  assert.equal(secondPage.json().totalCount, 2);
  assert.equal(secondPage.json().orgUsers[0].userId, researchReader.id);

  const otherOrganizationAdmin = await app.inject({
    method: "GET",
    url: `/api/orgs/${research.id}/users/search`,
    headers: { authorization: basic("other-org-admin", "other-org-admin-password") },
  });
  assert.equal(otherOrganizationAdmin.statusCode, 403);

  const organizationViewer = await users.createUser({
    login: "research-viewer",
    email: "research-viewer@example.test",
    password: "research-viewer-password",
    organizationId: research.id,
    role: "Viewer",
  });
  const viewerAccess = await app.inject({
    method: "GET",
    url: `/api/orgs/${research.id}/users/search`,
    headers: { authorization: basic(organizationViewer.login, "research-viewer-password") },
  });
  assert.equal(viewerAccess.statusCode, 403);

  const serverAdminAccess = await app.inject({
    method: "GET",
    url: `/api/orgs/${research.id}/users/search?query=research`,
    headers: { authorization: basic("admin", "admin") },
  });
  assert.equal(serverAdminAccess.statusCode, 200, serverAdminAccess.body);
  assert.equal(serverAdminAccess.json().totalCount, 4);

  const collidingServiceAccount = serviceAccounts.create(1, "organization-viewer", "Viewer");
  const collidingToken = serviceAccounts.createToken(collidingServiceAccount.id, 1, "address-update").key;
  const collidingAddressUpdate = await app.inject({
    method: "PUT",
    url: "/api/orgs/1/address",
    headers: { authorization: `Bearer ${collidingToken}` },
    payload: { city: "Unauthorized" },
  });
  assert.equal(collidingServiceAccount.id, 1);
  assert.equal(collidingAddressUpdate.statusCode, 403);

  const serviceAccount = serviceAccounts.create(research.id, "research-service-admin", "Admin");
  const serviceAccountToken = serviceAccounts.createToken(serviceAccount.id, research.id, "member-search").key;
  const serviceAccountAccess = await app.inject({
    method: "GET",
    url: `/api/orgs/${research.id}/users/search?query=research`,
    headers: { authorization: `Bearer ${serviceAccountToken}` },
  });
  assert.equal(serviceAccountAccess.statusCode, 200, serviceAccountAccess.body);
  assert.equal(serviceAccountAccess.json().totalCount, 3);
});

test("organization administrators manage members through organization-scoped routes", async (context) => {
  const { app, users, serviceAccounts } = await createApp(context);
  const research = users.createOrganization("Research", 1);
  const researchAdmin = await users.createUser({
    login: "membership-research-admin",
    email: "membership-research-admin@example.test",
    password: "membership-research-admin-password",
    organizationId: research.id,
    role: "Admin",
  });
  const researchMember = await users.createUser({
    login: "membership-research-member",
    email: "membership-research-member@example.test",
    password: "membership-research-member-password",
    organizationId: research.id,
    role: "Viewer",
  });
  const defaultOrganizationMember = await users.createUser({
    login: "membership-default-member",
    email: "membership-default-member@example.test",
    password: "membership-default-member-password",
    organizationId: 1,
    role: "Viewer",
  });
  const otherOrganizationAdmin = await users.createUser({
    login: "membership-other-admin",
    email: "membership-other-admin@example.test",
    password: "membership-other-admin-password",
    organizationId: 1,
    role: "Admin",
  });
  const researchAdminAuthorization = basic(researchAdmin.login, "membership-research-admin-password");
  const otherAdminAuthorization = basic(otherOrganizationAdmin.login, "membership-other-admin-password");

  const listed = await app.inject({
    method: "GET",
    url: `/api/orgs/${research.id}/users`,
    headers: { authorization: researchAdminAuthorization },
  });
  assert.equal(listed.statusCode, 200, listed.body);
  assert.deepEqual(listed.json().map((user: { userId: number }) => user.userId), [1, researchAdmin.id, researchMember.id]);

  const added = await app.inject({
    method: "POST",
    url: `/api/orgs/${research.id}/users`,
    headers: { authorization: researchAdminAuthorization },
    payload: { loginOrEmail: defaultOrganizationMember.login, role: "Viewer" },
  });
  assert.equal(added.statusCode, 200, added.body);
  assert.deepEqual(added.json(), { message: "User added to organization", userId: defaultOrganizationMember.id });

  const updated = await app.inject({
    method: "PATCH",
    url: `/api/orgs/${research.id}/users/${researchMember.uid}`,
    headers: { authorization: researchAdminAuthorization },
    payload: { role: "Editor" },
  });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.deepEqual(updated.json(), { message: "Organization user updated" });

  const removed = await app.inject({
    method: "DELETE",
    url: `/api/orgs/${research.id}/users/${defaultOrganizationMember.uid}`,
    headers: { authorization: researchAdminAuthorization },
  });
  assert.equal(removed.statusCode, 200, removed.body);
  assert.deepEqual(removed.json(), { message: "User removed from organization" });

  const serviceAccount = serviceAccounts.create(research.id, "membership-service-admin", "Admin");
  const serviceAccountToken = serviceAccounts.createToken(serviceAccount.id, research.id, "org-members").key;
  const serviceAccountList = await app.inject({
    method: "GET",
    url: `/api/orgs/${research.id}/users`,
    headers: { authorization: `Bearer ${serviceAccountToken}` },
  });
  assert.equal(serviceAccountList.statusCode, 200, serviceAccountList.body);

  const otherAdminRequests = await Promise.all([
    app.inject({ method: "GET", url: `/api/orgs/${research.id}/users`, headers: { authorization: otherAdminAuthorization } }),
    app.inject({
      method: "POST",
      url: `/api/orgs/${research.id}/users`,
      headers: { authorization: otherAdminAuthorization },
      payload: { loginOrEmail: defaultOrganizationMember.login, role: "Viewer" },
    }),
    app.inject({
      method: "PATCH",
      url: `/api/orgs/${research.id}/users/${researchMember.id}`,
      headers: { authorization: otherAdminAuthorization },
      payload: { role: "Viewer" },
    }),
    app.inject({
      method: "DELETE",
      url: `/api/orgs/${research.id}/users/${researchMember.id}`,
      headers: { authorization: otherAdminAuthorization },
    }),
  ]);
  assert.deepEqual(otherAdminRequests.map((response) => response.statusCode), [403, 403, 403, 403]);

  const viewer = await users.createUser({
    login: "membership-research-viewer",
    email: "membership-research-viewer@example.test",
    password: "membership-research-viewer-password",
    organizationId: research.id,
    role: "Viewer",
  });
  const viewerAccess = await app.inject({
    method: "POST",
    url: `/api/orgs/${research.id}/users`,
    headers: { authorization: basic(viewer.login, "membership-research-viewer-password") },
    payload: { loginOrEmail: defaultOrganizationMember.login, role: "Viewer" },
  });
  assert.equal(viewerAccess.statusCode, 403);
});

test("membership changes preserve an organization administrator", async (context) => {
  const { app, users } = await createApp(context);
  const research = users.createOrganization("Single Admin Research", 1);
  const adminAuthorization = { authorization: basic("admin", "admin") };

  const demoted = await app.inject({
    method: "PATCH",
    url: `/api/orgs/${research.id}/users/1`,
    headers: adminAuthorization,
    payload: { role: "Viewer" },
  });
  assert.equal(demoted.statusCode, 400);
  assert.equal(demoted.json().message, "Cannot change role so that there is no organization admin left");

  const removed = await app.inject({
    method: "DELETE",
    url: `/api/orgs/${research.id}/users/1`,
    headers: adminAuthorization,
  });
  assert.equal(removed.statusCode, 400);
  assert.equal(removed.json().message, "Cannot remove last organization admin");
  assert.deepEqual(users.getOrganizationsForUser(1).find((organization) => organization.orgId === research.id), {
    orgId: research.id,
    name: research.name,
    role: "Admin",
  });
});

test("does not treat a service-account ID as a user when filtering hidden users", async (context) => {
  const { app, users, serviceAccounts } = await createApp(context, true, false, ["hidden-member"]);
  const hiddenMember = await users.createUser({
    login: "hidden-member",
    email: "hidden-member@example.test",
    password: "hidden-member-password",
    organizationId: 1,
    role: "Viewer",
  });
  serviceAccounts.create(1, "first-service-account", "Viewer");
  const serviceAccount = serviceAccounts.create(1, "lookup-admin", "Admin");
  assert.equal(serviceAccount.id, hiddenMember.id);
  const token = serviceAccounts.createToken(serviceAccount.id, 1, "lookup").key;

  const lookup = await app.inject({
    method: "GET",
    url: "/api/org/users/lookup?query=hidden-member",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(lookup.statusCode, 200, lookup.body);
  assert.deepEqual(lookup.json(), []);
});

test("adds, updates, and removes organization membership", async (context) => {
  const { app, database, users } = await createApp(context);
  const now = new Date().toISOString();
  database.run("INSERT INTO grafana_org (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)", 2, "Research", now, now);
  const member = await users.createUser({
    login: "researcher",
    email: "researcher@example.test",
    password: "researcher-password",
    organizationId: 2,
    role: "Viewer",
  });
  const adminAuthorization = basic("admin", "admin");

  const added = await app.inject({
    method: "POST",
    url: "/api/org/users",
    headers: { authorization: adminAuthorization },
    payload: { loginOrEmail: member.email, role: "Editor" },
  });
  assert.equal(added.statusCode, 200);
  assert.deepEqual(added.json(), { message: "User added to organization", userId: member.id });

  const duplicate = await app.inject({
    method: "POST",
    url: "/api/org/users",
    headers: { authorization: adminAuthorization },
    payload: { loginOrEmail: member.login, role: "Viewer" },
  });
  assert.equal(duplicate.statusCode, 409);

  const updated = await app.inject({
    method: "PATCH",
    url: `/api/org/users/${member.id}`,
    headers: { authorization: adminAuthorization },
    payload: { role: "Admin" },
  });
  assert.deepEqual(updated.json(), { message: "Organization user updated" });
  const members = await app.inject({ method: "GET", url: "/api/org/users", headers: { authorization: adminAuthorization } });
  assert.equal(members.json().find((user: { userId: number }) => user.userId === member.id).role, "Admin");

  const organizations = await app.inject({
    method: "GET",
    url: "/api/user/orgs",
    headers: { authorization: basic(member.login, "researcher-password") },
  });
  assert.deepEqual(organizations.json(), [
    { orgId: 1, name: "Main Org.", role: "Admin" },
    { orgId: 2, name: "Research", role: "Viewer" },
  ]);

  const removed = await app.inject({
    method: "DELETE",
    url: `/api/org/users/${member.id}`,
    headers: { authorization: adminAuthorization },
  });
  assert.deepEqual(removed.json(), { message: "User removed from organization" });
  const remainingOrganizations = await app.inject({
    method: "GET",
    url: "/api/user/orgs",
    headers: { authorization: basic(member.login, "researcher-password") },
  });
  assert.deepEqual(remainingOrganizations.json(), [{ orgId: 2, name: "Research", role: "Viewer" }]);
});

test("manages organizations with server-admin Basic Auth and removes their resources", async (context) => {
  const { app, users, resources } = await createApp(context);
  const adminAuthorization = basic("admin", "admin");

  const created = await app.inject({
    method: "POST",
    url: "/api/orgs",
    headers: { authorization: adminAuthorization },
    payload: { name: "Research" },
  });
  assert.equal(created.statusCode, 200);
  assert.deepEqual(created.json(), { orgId: 2, message: "Organization created" });

  const search = await app.inject({ method: "GET", url: "/api/orgs?perpage=1&page=0&query=Res", headers: { authorization: adminAuthorization } });
  assert.deepEqual(search.json(), [{ id: 2, name: "Research" }]);
  const largerPage = await app.inject({ method: "GET", url: "/api/orgs?perpage=1001&page=0", headers: { authorization: adminAuthorization } });
  assert.equal(largerPage.json().length, 2);
  const defaultPage = await app.inject({ method: "GET", url: "/api/orgs?perpage=0&page=0", headers: { authorization: adminAuthorization } });
  assert.equal(defaultPage.json().length, 2);
  const byId = await app.inject({ method: "GET", url: "/api/orgs/2", headers: { authorization: adminAuthorization } });
  assert.deepEqual(byId.json(), {
    id: 2,
    name: "Research",
    address: { address1: "", address2: "", city: "", zipCode: "", state: "", country: "" },
  });
  const byName = await app.inject({ method: "GET", url: "/api/orgs/name/Research", headers: { authorization: adminAuthorization } });
  assert.equal(byName.json().id, 2);

  const addressUpdated = await app.inject({
    method: "PUT",
    url: "/api/orgs/2/address",
    headers: { authorization: adminAuthorization },
    payload: { address1: "2 Grafana Way", city: "Hamburg", zipCode: "20095", country: "DE" },
  });
  assert.equal(addressUpdated.statusCode, 200, addressUpdated.body);
  assert.deepEqual((await app.inject({ method: "GET", url: "/api/orgs/2", headers: { authorization: adminAuthorization } })).json().address, {
    address1: "2 Grafana Way",
    address2: "",
    city: "Hamburg",
    zipCode: "20095",
    state: "",
    country: "DE",
  });
  assert.deepEqual((await app.inject({ method: "GET", url: "/api/orgs/name/Research", headers: { authorization: adminAuthorization } })).json().address, {
    address1: "2 Grafana Way",
    address2: "",
    city: "Hamburg",
    zipCode: "20095",
    state: "",
    country: "DE",
  });

  const member = await users.createUser({
    login: "research-member",
    email: "research-member@example.test",
    password: "research-password",
    organizationId: 1,
    role: "Viewer",
  });
  const added = await app.inject({
    method: "POST",
    url: "/api/orgs/2/users",
    headers: { authorization: adminAuthorization },
    payload: { loginOrEmail: member.login, role: "Editor" },
  });
  assert.deepEqual(added.json(), { message: "User added to organization", userId: member.id });
  const updated = await app.inject({
    method: "PATCH",
    url: `/api/orgs/2/users/${member.id}`,
    headers: { authorization: adminAuthorization },
    payload: { role: "Admin" },
  });
  assert.deepEqual(updated.json(), { message: "Organization user updated" });
  const organizationUsers = await app.inject({ method: "GET", url: "/api/orgs/2/users", headers: { authorization: adminAuthorization } });
  assert.equal(organizationUsers.json().length, 2);
  assert.equal(organizationUsers.json().find((user: { userId: number }) => user.userId === member.id).role, "Admin");

  const folder = await app.inject({
    method: "POST",
    url: "/apis/folder.grafana.app/v1/namespaces/org-2/folders",
    headers: { authorization: adminAuthorization },
    payload: { metadata: { name: "to-delete" }, spec: { title: "To delete" } },
  });
  assert.equal(folder.statusCode, 201);

  const deleted = await app.inject({ method: "DELETE", url: "/api/orgs/2", headers: { authorization: adminAuthorization } });
  assert.deepEqual(deleted.json(), { message: "Organization deleted" });
  assert.equal(users.hasOrganization(2), false);
  assert.deepEqual(resources.list(folderDefinition, "org-2").items, []);

  const deleteActive = await app.inject({ method: "DELETE", url: "/api/orgs/1", headers: { authorization: adminAuthorization } });
  assert.equal(deleteActive.statusCode, 400);
});

test("honors organization-creation settings and requires a server administrator", async (context) => {
  const { app, users } = await createApp(context, false);
  const adminDeniedByConfig = await app.inject({
    method: "POST",
    url: "/api/orgs",
    headers: { authorization: basic("admin", "admin") },
    payload: { name: "Disabled creation" },
  });
  assert.equal(adminDeniedByConfig.statusCode, 403);

  await users.createUser({
    login: "regular-user",
    email: "regular-user@example.test",
    password: "regular-password",
    organizationId: 1,
    role: "Admin",
  });
  const regularUserDenied = await app.inject({
    method: "GET",
    url: "/api/orgs",
    headers: { authorization: basic("regular-user", "regular-password") },
  });
  assert.equal(regularUserDenied.statusCode, 403);
});
