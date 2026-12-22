import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { ServiceAccountStore } from "../src/identity/service-account-store.js";
import { TeamStore } from "../src/identity/team-store.js";
import { UserStore } from "../src/identity/user-store.js";

function createConfig(): GrafanaConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "team-api-test" },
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
}

function basic(login: string, password: string): string {
  return `Basic ${Buffer.from(`${login}:${password}`).toString("base64")}`;
}

const iamTeams = "/apis/iam.grafana.app/v0alpha1/namespaces/default/teams";

async function createApp(context: { after(callback: () => void | Promise<void>): void }) {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const serviceAccounts = new ServiceAccountStore(database);
  const teams = new TeamStore(database);
  const config = createConfig();
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({ config, database, userStore: users, serviceAccountStore: serviceAccounts, teamStore: teams });
  context.after(() => app.close());
  return { app, database, users, serviceAccounts, teams };
}

test("keeps legacy and IAM team routes on shared membership state", async (context) => {
  const { app, users } = await createApp(context);
  const adminAuthorization = basic("admin", "admin");
  const viewer = await users.createUser({
    login: "viewer",
    email: "viewer@example.test",
    password: "viewer-password",
    organizationId: 1,
    role: "Viewer",
  });
  const editor = await users.createUser({
    login: "editor",
    email: "editor@example.test",
    password: "editor-password",
    organizationId: 1,
    role: "Editor",
  });

  const created = await app.inject({
    method: "POST",
    url: "/api/teams",
    headers: { authorization: adminAuthorization },
    payload: { name: "Platform", email: "platform@example.test" },
  });
  assert.equal(created.statusCode, 200);
  const { teamId, uid } = created.json() as { teamId: number; uid: string };
  assert.equal(typeof uid, "string");

  const duplicate = await app.inject({
    method: "POST",
    url: "/api/teams",
    headers: { authorization: adminAuthorization },
    payload: { name: "platform" },
  });
  assert.equal(duplicate.statusCode, 409);

  const memberAdded = await app.inject({
    method: "POST",
    url: `/api/teams/${teamId}/members`,
    headers: { authorization: adminAuthorization },
    payload: { userId: viewer.id },
  });
  assert.equal(memberAdded.statusCode, 200);

  const iamTeam = await app.inject({
    method: "GET",
    url: `${iamTeams}/${uid}`,
    headers: { authorization: adminAuthorization },
  });
  assert.equal(iamTeam.statusCode, 200);
  assert.equal(iamTeam.json().spec.title, "Platform");
  assert.deepEqual(iamTeam.json().spec.members.map((member: { name: string; permission: string }) => ({
    name: member.name,
    permission: member.permission,
  })), [{ name: viewer.uid, permission: "member" }]);

  const viewerTeam = await app.inject({
    method: "GET",
    url: `${iamTeams}/${uid}`,
    headers: { authorization: basic("viewer", "viewer-password") },
  });
  assert.equal(viewerTeam.statusCode, 200);
  const viewerMembers = await app.inject({
    method: "GET",
    url: `/api/teams/${teamId}/members`,
    headers: { authorization: basic("viewer", "viewer-password") },
  });
  assert.equal(viewerMembers.statusCode, 200);
  assert.equal(viewerMembers.json()[0].userId, viewer.id);

  const editorDenied = await app.inject({
    method: "GET",
    url: `/api/teams/${teamId}`,
    headers: { authorization: basic("editor", "editor-password") },
  });
  assert.equal(editorDenied.statusCode, 403);
  const editorSearch = await app.inject({
    method: "GET",
    url: "/api/teams/search",
    headers: { authorization: basic("editor", "editor-password") },
  });
  assert.equal(editorSearch.json().totalCount, 0);

  const bulkMembers = await app.inject({
    method: "PUT",
    url: `/api/teams/${teamId}/members`,
    headers: { authorization: adminAuthorization },
    payload: { members: [editor.email], admins: [viewer.email] },
  });
  assert.equal(bulkMembers.statusCode, 200);
  const iamMembers = await app.inject({
    method: "GET",
    url: `${iamTeams}/${uid}/members`,
    headers: { authorization: adminAuthorization },
  });
  assert.equal(iamMembers.statusCode, 200);
  assert.deepEqual(iamMembers.json().items.map((member: { identity: { name: string }; permission: string }) => ({
    uid: member.identity.name,
    permission: member.permission,
  })), [
    { uid: editor.uid, permission: "member" },
    { uid: viewer.uid, permission: "admin" },
  ]);

  const userTeams = await app.inject({
    method: "GET",
    url: `/apis/iam.grafana.app/v0alpha1/namespaces/default/users/${viewer.uid}/teams`,
    headers: { authorization: basic("viewer", "viewer-password") },
  });
  assert.equal(userTeams.statusCode, 200);
  assert.equal(userTeams.json().items[0].team, uid);
  assert.equal(userTeams.json().items[0].permission, "admin");

  const nonAdminDenied = await app.inject({
    method: "POST",
    url: `${iamTeams}/${uid}/removemember`,
    headers: { authorization: basic("viewer", "viewer-password") },
    payload: { user: viewer.uid },
  });
  assert.equal(nonAdminDenied.statusCode, 403);

  const removed = await app.inject({
    method: "POST",
    url: `${iamTeams}/${uid}/removemember`,
    headers: { authorization: adminAuthorization },
    payload: { user: viewer.uid },
  });
  assert.equal(removed.statusCode, 200);
  const noLongerVisible = await app.inject({
    method: "GET",
    url: `${iamTeams}/${uid}`,
    headers: { authorization: basic("viewer", "viewer-password") },
  });
  assert.equal(noLongerVisible.statusCode, 403);
});

test("serves user team lookups with organization-scoped read access", async (context) => {
  const { app, users, teams } = await createApp(context);
  const organizationAdmin = await users.createUser({
    login: "teams-organization-admin",
    email: "teams-organization-admin@example.test",
    password: "organization-admin-password",
    organizationId: 1,
    role: "Admin",
  });
  const member = await users.createUser({
    login: "teams-member",
    email: "teams-member@example.test",
    password: "teams-member-password",
    organizationId: 1,
    role: "Viewer",
  });
  const team = teams.createTeam(1, { title: "Platform" });
  teams.addMember(1, team.uid, member.id);

  const unauthenticated = await app.inject({ method: "GET", url: `/api/users/${member.id}/teams` });
  assert.equal(unauthenticated.statusCode, 401);

  const organizationAdminLookup = await app.inject({
    method: "GET",
    url: `/api/users/${member.uid}/teams`,
    headers: { authorization: basic(organizationAdmin.login, "organization-admin-password") },
  });
  assert.equal(organizationAdminLookup.statusCode, 200);
  assert.deepEqual(organizationAdminLookup.json(), [{
    id: team.id,
    orgId: 1,
    name: "Platform",
    email: "",
    uid: team.uid,
    avatarUrl: `/avatar/${createHash("md5").update("platform").digest("hex")}`,
  }]);

  const viewerLookup = await app.inject({
    method: "GET",
    url: `/api/users/${member.id}/teams`,
    headers: { authorization: basic(member.login, "teams-member-password") },
  });
  assert.equal(viewerLookup.statusCode, 403);

  const adminLookup = await app.inject({
    method: "GET",
    url: `/api/users/${member.id}/teams`,
    headers: { authorization: basic("admin", "admin") },
  });
  assert.equal(adminLookup.statusCode, 200);

  const missingUserLookup = await app.inject({
    method: "GET",
    url: "/api/users/missing-user/teams",
    headers: { authorization: basic(organizationAdmin.login, "organization-admin-password") },
  });
  assert.equal(missingUserLookup.statusCode, 404);
});

test("supports legacy team group synchronization and search", async (context) => {
  const { app, users, serviceAccounts } = await createApp(context);
  const adminAuthorization = { authorization: basic("admin", "admin") };
  const viewer = await users.createUser({
    login: "group-viewer",
    email: "group-viewer@example.test",
    password: "group-viewer-password",
    organizationId: 1,
    role: "Viewer",
  });
  const created = await app.inject({
    method: "POST",
    url: "/api/teams",
    headers: adminAuthorization,
    payload: { name: "Group Sync" },
  });
  assert.equal(created.statusCode, 200);
  const teamId = created.json().teamId as number;
  const teamUid = created.json().uid as string;
  await app.inject({
    method: "POST",
    url: `/api/teams/${teamId}/members`,
    headers: adminAuthorization,
    payload: { userId: viewer.id },
  });

  const emptyGroups = await app.inject({
    method: "GET",
    url: `/api/teams/${teamId}/groups`,
    headers: adminAuthorization,
  });
  assert.equal(emptyGroups.statusCode, 200);
  assert.deepEqual(emptyGroups.json(), []);

  const addBlue = await app.inject({
    method: "POST",
    url: `/api/teams/${teamId}/groups`,
    headers: adminAuthorization,
    payload: { groupId: " Team-Blue " },
  });
  assert.equal(addBlue.statusCode, 200);
  assert.deepEqual(addBlue.json(), { message: "Group added to Team" });
  const addRed = await app.inject({
    method: "POST",
    url: `/api/teams/${teamId}/groups`,
    headers: adminAuthorization,
    payload: { groupId: "team-red" },
  });
  assert.equal(addRed.statusCode, 200);
  const syncServiceAccount = serviceAccounts.create(1, "team-sync", "Admin");
  const syncToken = serviceAccounts.createToken(syncServiceAccount.id, 1, "group-sync").key;
  const addGreen = await app.inject({
    method: "POST",
    url: `/api/teams/${teamId}/groups`,
    headers: { authorization: `Bearer ${syncToken}` },
    payload: { groupId: "team-green" },
  });
  assert.equal(addGreen.statusCode, 200);
  const duplicate = await app.inject({
    method: "POST",
    url: `/api/teams/${teamId}/groups`,
    headers: adminAuthorization,
    payload: { groupId: "TEAM-BLUE" },
  });
  assert.equal(duplicate.statusCode, 400);

  const groups = await app.inject({
    method: "GET",
    url: `/api/teams/${teamId}/groups`,
    headers: { authorization: basic("group-viewer", "group-viewer-password") },
  });
  assert.equal(groups.statusCode, 200);
  assert.deepEqual(groups.json(), [
    { orgId: 1, teamId, groupId: "team-blue" },
    { orgId: 1, teamId, groupId: "team-green" },
    { orgId: 1, teamId, groupId: "team-red" },
  ]);
  const iamGroups = await app.inject({
    method: "GET",
    url: `${iamTeams}/${teamUid}/groups`,
    headers: adminAuthorization,
  });
  assert.equal(iamGroups.statusCode, 200);
  assert.deepEqual(iamGroups.json().externalGroups, ["team-blue", "team-green", "team-red"]);
  const deniedWrite = await app.inject({
    method: "POST",
    url: `/api/teams/${teamId}/groups`,
    headers: { authorization: basic("group-viewer", "group-viewer-password") },
    payload: { groupId: "team-green" },
  });
  assert.equal(deniedWrite.statusCode, 403);

  const filtered = await app.inject({
    method: "GET",
    url: `/api/teams/${teamId}/groups/search?name=team-red&query=red&page=1&perpage=10`,
    headers: adminAuthorization,
  });
  assert.equal(filtered.statusCode, 200);
  assert.deepEqual(filtered.json(), [{
    totalCount: 1,
    teamGroups: [{ orgId: 1, teamId, groupId: "team-red" }],
    page: 1,
    perPage: 10,
  }]);
  const exactNameFilter = await app.inject({
    method: "GET",
    url: `/api/teams/${teamId}/groups/search?name=team`,
    headers: adminAuthorization,
  });
  assert.equal(exactNameFilter.json()[0].totalCount, 0);
  const secondPage = await app.inject({
    method: "GET",
    url: `/api/teams/${teamId}/groups/search?page=2&perpage=1`,
    headers: adminAuthorization,
  });
  assert.deepEqual(secondPage.json()[0].teamGroups, [{ orgId: 1, teamId, groupId: "team-green" }]);

  const missingGroup = await app.inject({
    method: "DELETE",
    url: `/api/teams/${teamId}/groups?groupId=unknown`,
    headers: adminAuthorization,
  });
  assert.equal(missingGroup.statusCode, 404);
  const removed = await app.inject({
    method: "DELETE",
    url: `/api/teams/${teamId}/groups?groupId=team-blue`,
    headers: adminAuthorization,
  });
  assert.equal(removed.statusCode, 200);
  assert.deepEqual(removed.json(), { message: "Team Group removed" });
  const remaining = await app.inject({
    method: "GET",
    url: `/api/teams/${teamId}/groups`,
    headers: adminAuthorization,
  });
  assert.deepEqual(remaining.json(), [
    { orgId: 1, teamId, groupId: "team-green" },
    { orgId: 1, teamId, groupId: "team-red" },
  ]);

  const invalidTeamId = await app.inject({
    method: "GET",
    url: "/api/teams/0/groups/search",
    headers: adminAuthorization,
  });
  assert.equal(invalidTeamId.statusCode, 400);
});

test("does not treat a service-account ID as a team member user ID", async (context) => {
  const { app, users, serviceAccounts, teams } = await createApp(context);
  const adminId = users.getProfileByLoginOrEmail("admin")?.id;
  assert.ok(adminId);
  const team = teams.createTeam(1, { title: "Admin Members" });
  teams.addMember(1, team.uid, adminId);

  const account = serviceAccounts.create(1, "read-only-worker", "Viewer");
  assert.equal(account.id, adminId);
  const token = serviceAccounts.createToken(account.id, 1, "read-only").key;
  const headers = { authorization: `Bearer ${token}` };

  const userTeams = await app.inject({ method: "GET", url: "/api/user/teams", headers });
  assert.equal(userTeams.statusCode, 304);

  const legacyTeam = await app.inject({
    method: "GET",
    url: `/api/teams/${team.id}`,
    headers,
  });
  assert.equal(legacyTeam.statusCode, 403);
  const iamTeam = await app.inject({
    method: "GET",
    url: `${iamTeams}/${team.uid}`,
    headers,
  });
  assert.equal(iamTeam.statusCode, 403);
});

test("supports IAM team resources, selectors, pagination, groups, and concurrency", async (context) => {
  const { app } = await createApp(context);
  const authorization = { authorization: basic("admin", "admin") };
  const discovery = await app.inject({
    method: "GET",
    url: "/apis/iam.grafana.app/v0alpha1/",
    headers: authorization,
  });
  assert.equal(discovery.statusCode, 200);
  assert.deepEqual(discovery.json().resources.map((resource: { name: string }) => resource.name), ["serviceaccounts", "teams"]);
  const create = async (name: string, title: string, labels: Record<string, string> = {}) => app.inject({
    method: "POST",
    url: iamTeams,
    headers: authorization,
    payload: {
      apiVersion: "iam.grafana.app/v0alpha1",
      kind: "Team",
      metadata: { name, labels },
      spec: {
        title,
        email: "",
        provisioned: false,
        externalUID: "",
        members: [],
        externalGroups: [],
      },
    },
  });

  const first = await create("team_platform", "Platform", { tier: "core" });
  const second = await create("team_research", "Research");
  assert.equal(first.statusCode, 201);
  assert.equal(second.statusCode, 201);

  const paged = await app.inject({ method: "GET", url: `${iamTeams}?limit=1`, headers: authorization });
  assert.equal(paged.statusCode, 200);
  assert.equal(paged.json().items.length, 1);
  assert.ok(paged.json().metadata.continue);
  const nextPage = await app.inject({
    method: "GET",
    url: `${iamTeams}?limit=1&continue=${encodeURIComponent(paged.json().metadata.continue)}`,
    headers: authorization,
  });
  assert.equal(nextPage.statusCode, 200);
  assert.equal(nextPage.json().items.length, 1);
  assert.notEqual(nextPage.json().items[0].metadata.name, paged.json().items[0].metadata.name);
  const changedLimit = await app.inject({
    method: "GET",
    url: `${iamTeams}?limit=2&continue=${encodeURIComponent(paged.json().metadata.continue)}`,
    headers: authorization,
  });
  assert.equal(changedLimit.statusCode, 400);

  const filtered = await app.inject({
    method: "GET",
    url: `${iamTeams}?labelSelector=tier%3Dcore&fieldSelector=spec.title%3DPlatform`,
    headers: authorization,
  });
  assert.equal(filtered.statusCode, 200);
  assert.deepEqual(filtered.json().items.map((team: { spec: { title: string } }) => team.spec.title), ["Platform"]);

  const stalePage = await app.inject({
    method: "GET",
    url: `${iamTeams}?limit=1&continue=${encodeURIComponent(paged.json().metadata.continue)}`,
    headers: authorization,
  });
  assert.equal(stalePage.statusCode, 200);

  const team = first.json();
  const updated = await app.inject({
    method: "PATCH",
    url: `${iamTeams}/team_platform`,
    headers: authorization,
    payload: {
      metadata: { resourceVersion: team.metadata.resourceVersion, labels: { tier: "core", owner: "platform" } },
      spec: { title: "Platform Engineering", externalGroups: [" Team-Blue ", "team-red", "team-blue"] },
    },
  });
  assert.equal(updated.statusCode, 200);
  assert.deepEqual(updated.json().spec.externalGroups, ["team-blue", "team-red"]);
  assert.equal(updated.json().metadata.generation, team.metadata.generation + 1);
  assert.deepEqual(updated.json().metadata.labels, { tier: "core", owner: "platform" });

  const groups = await app.inject({
    method: "GET",
    url: `${iamTeams}/team_platform/groups`,
    headers: authorization,
  });
  assert.deepEqual(groups.json().externalGroups, ["team-blue", "team-red"]);

  const expiredPage = await app.inject({
    method: "GET",
    url: `${iamTeams}?limit=1&continue=${encodeURIComponent(paged.json().metadata.continue)}`,
    headers: authorization,
  });
  assert.equal(expiredPage.statusCode, 410);

  const staleUpdate = await app.inject({
    method: "PUT",
    url: `${iamTeams}/team_platform`,
    headers: authorization,
    payload: {
      metadata: { name: "team_platform", resourceVersion: team.metadata.resourceVersion },
      spec: { title: "Stale write", email: "", provisioned: false, externalUID: "", members: [], externalGroups: [] },
    },
  });
  assert.equal(staleUpdate.statusCode, 409);

  const search = await app.inject({
    method: "GET",
    url: "/apis/iam.grafana.app/v0alpha1/namespaces/default/searchTeams?query=Platform&membercount=true",
    headers: authorization,
  });
  assert.equal(search.statusCode, 200);
  assert.equal(search.json().hits[0].title, "Platform Engineering");
  assert.equal(search.json().hits[0].memberCount, 0);

  const apiSearch = await app.inject({
    method: "POST",
    url: `${iamTeams}/search`,
    headers: authorization,
    payload: {
      apiVersion: "search.grafana.app/v0alpha1",
      kind: "SearchQuery",
      where: { text: { value: "Platform" } },
      limit: 1,
      fields: ["title", "memberCount"],
    },
  });
  assert.equal(apiSearch.statusCode, 200);
  assert.equal(apiSearch.json().metadata.totalHits, 1);
  assert.equal(apiSearch.json().items[0].fields.title, "Platform Engineering");
  assert.equal(apiSearch.json().items[0].resource.name, "team_platform");

  const firstSearchPage = await app.inject({
    method: "POST",
    url: `${iamTeams}/search`,
    headers: authorization,
    payload: { limit: 1, fields: ["title"] },
  });
  assert.equal(firstSearchPage.statusCode, 200);
  assert.equal(firstSearchPage.json().metadata.totalHits, 2);
  assert.ok(firstSearchPage.json().metadata.continue);
  const secondSearchPage = await app.inject({
    method: "POST",
    url: `${iamTeams}/search`,
    headers: authorization,
    payload: { limit: 1, fields: ["title"], continue: firstSearchPage.json().metadata.continue },
  });
  assert.equal(secondSearchPage.statusCode, 200);
  assert.notEqual(secondSearchPage.json().items[0].resource.name, firstSearchPage.json().items[0].resource.name);

  const deleted = await app.inject({
    method: "DELETE",
    url: `${iamTeams}/team_research`,
    headers: authorization,
  });
  assert.equal(deleted.statusCode, 200);
  assert.equal(deleted.json().reason, "Deleted");
  const expiredSearch = await app.inject({
    method: "POST",
    url: `${iamTeams}/search`,
    headers: authorization,
    payload: {
      limit: 1,
      fields: ["title"],
      continue: firstSearchPage.json().metadata.continue,
    },
  });
  assert.equal(expiredSearch.statusCode, 410);
});

test("cleans team memberships when users leave an organization", async (context) => {
  const { app, users, teams } = await createApp(context);
  const admin = basic("admin", "admin");
  const member = await users.createUser({
    login: "org-member",
    email: "org-member@example.test",
    password: "org-member-password",
    organizationId: 1,
    role: "Viewer",
  });
  const team = teams.createTeam(1, { title: "Operations" });
  teams.addMember(1, team.uid, member.id);
  const originalResourceVersion = teams.getTeamByUid(1, team.uid)?.resourceVersion;

  users.removeUserFromOrganization(member.id, 1);
  assert.equal(teams.getTeamByUid(1, team.uid)?.members.length, 0);
  assert.notEqual(teams.getTeamByUid(1, team.uid)?.resourceVersion, originalResourceVersion);
  const members = await app.inject({
    method: "GET",
    url: `/api/teams/${team.id}/members`,
    headers: { authorization: admin },
  });
  assert.equal(members.statusCode, 200);
  assert.deepEqual(members.json(), []);
});
