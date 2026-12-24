import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { createGrafanaApp } from "../src/app.js";
import type { GrafanaConfig } from "../src/config.js";
import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { OrganizationInviteStore, type OrganizationInviteEmailProvider } from "../src/identity/organization-invites.js";
import { ServiceAccountStore } from "../src/identity/service-account-store.js";
import type { PasswordResetEmailProvider } from "../src/identity/password-reset.js";
import type { SignupEmailProvider } from "../src/identity/signup-verification.js";
import type { UserEmailVerificationProvider } from "../src/identity/email-update-verification.js";
import { UserStore } from "../src/identity/user-store.js";

function createConfig(): GrafanaConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    database: { path: ":memory:" },
    build: { version: "13.4.0-pre", commit: "user-api-test" },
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

async function createApp(
  context: { after(callback: () => void | Promise<void>): void },
  userSettings?: Partial<NonNullable<GrafanaConfig["users"]>>,
  signupEmailProvider?: SignupEmailProvider,
  passwordResetEmailProvider?: PasswordResetEmailProvider,
  organizationInviteEmailProvider?: OrganizationInviteEmailProvider,
  userEmailVerificationProvider?: UserEmailVerificationProvider,
) {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  const serviceAccounts = new ServiceAccountStore(database);
  const organizationInvites = new OrganizationInviteStore(database);
  const config = createConfig();
  if (userSettings) {
    config.users = {
      allowSignUp: false,
      verifyEmailEnabled: false,
      autoAssignOrg: true,
      autoAssignOrgId: 1,
      ...userSettings,
    };
  }
  await users.ensureInitialAdmin(config.security);
  const app = createGrafanaApp({
    config,
    database,
    userStore: users,
    serviceAccountStore: serviceAccounts,
    ...(signupEmailProvider ? { signupEmailProvider } : {}),
    ...(passwordResetEmailProvider ? { passwordResetEmailProvider } : {}),
    ...(organizationInviteEmailProvider ? { organizationInviteEmailProvider } : {}),
    ...(userEmailVerificationProvider ? { userEmailVerificationProvider } : {}),
  });
  context.after(() => app.close());
  return { app, database, users, serviceAccounts, organizationInvites, config };
}

test("serves Grafana signup options with configurable verification and organization assignment", async (context) => {
  const defaults = await createApp(context);
  const defaultOptions = await defaults.app.inject({ method: "GET", url: "/api/user/signup/options" });
  assert.equal(defaultOptions.statusCode, 200);
  assert.deepEqual(defaultOptions.json(), { verifyEmailEnabled: false, autoAssignOrg: true });

  const configured = await createApp(context, { verifyEmailEnabled: true, autoAssignOrg: false });
  const configuredOptions = await configured.app.inject({ method: "GET", url: "/api/user/signup/options" });
  assert.equal(configuredOptions.statusCode, 200);
  assert.deepEqual(configuredOptions.json(), { verifyEmailEnabled: true, autoAssignOrg: false });
});

test("creates a signup account and browser session when automatic organization assignment is enabled", async (context) => {
  const { app, users } = await createApp(context, { allowSignUp: true });
  const started = await app.inject({
    method: "POST",
    url: "/api/user/signup",
    payload: { email: "  NEW.USER@EXAMPLE.TEST " },
  });
  assert.equal(started.statusCode, 200, started.body);
  assert.deepEqual(started.json(), { status: "SignUpCreated" });

  const completed = await app.inject({
    method: "POST",
    url: "/api/user/signup/step2",
    payload: { email: "new.user@example.test", username: "new-user", name: "New User", password: "password" },
  });
  assert.equal(completed.statusCode, 200, completed.body);
  assert.deepEqual(completed.json(), {
    message: "User sign up completed successfully",
    code: "redirect-to-landing-page",
  });
  const setCookie = completed.headers["set-cookie"];
  assert.equal(typeof setCookie, "string");
  const profile = await app.inject({
    method: "GET",
    url: "/api/user",
    headers: { cookie: (setCookie as string).split(";", 1)[0] ?? "" },
  });
  assert.equal(profile.statusCode, 200, profile.body);
  assert.equal(profile.json().login, "new-user");
  assert.equal(profile.json().orgId, 1);
  assert.ok(users.getProfileByLoginOrEmail("new.user@example.test"));

  const duplicate = await app.inject({
    method: "POST",
    url: "/api/user/signup/step2",
    payload: { email: "new.user@example.test", username: "another-login", password: "password" },
  });
  assert.equal(duplicate.statusCode, 401);
  assert.deepEqual(duplicate.json(), { message: "User with same email address already exists" });

  const oversized = await app.inject({
    method: "POST",
    url: "/api/user/signup",
    payload: { email: "x".repeat(100 * 1024) },
  });
  assert.equal(oversized.statusCode, 413);
});

test("requires a delivered email verification code and consumes it after signup", async (context) => {
  const messages: Array<{ email: string; code: string; verificationUrl: string; expiresAt: number }> = [];
  const provider: SignupEmailProvider = {
    async sendSignupVerification(input) {
      messages.push(input);
    },
  };
  const { app, users } = await createApp(context, { allowSignUp: true, verifyEmailEnabled: true }, provider);

  const missingProvider = await createApp(context, { allowSignUp: true, verifyEmailEnabled: true });
  const unavailable = await missingProvider.app.inject({
    method: "POST",
    url: "/api/user/signup",
    payload: { email: "no-provider@example.test" },
  });
  assert.equal(unavailable.statusCode, 503);

  const started = await app.inject({
    method: "POST",
    url: "/api/user/signup",
    payload: { email: "verify@example.test" },
  });
  assert.equal(started.statusCode, 200, started.body);
  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.email, "verify@example.test");
  assert.ok(messages[0]?.verificationUrl.includes(`/verify?code=${messages[0]?.code}`));
  assert.ok(messages[0]?.expiresAt > Date.now());

  const invalidCode = await app.inject({
    method: "POST",
    url: "/api/user/signup/step2",
    payload: {
      email: "verify@example.test",
      username: "verified-user",
      password: "password",
      code: "invalid-code",
    },
  });
  assert.equal(invalidCode.statusCode, 404);

  const completed = await app.inject({
    method: "POST",
    url: "/api/user/signup/step2",
    payload: {
      email: "verify@example.test",
      username: "verified-user",
      password: "password",
      code: messages[0]?.code,
    },
  });
  assert.equal(completed.statusCode, 200, completed.body);
  const createdUser = users.getProfileByLoginOrEmail("verified-user");
  assert.ok(createdUser);
  assert.equal(users.isEmailVerified(createdUser.id), true);

  const reusedCode = await app.inject({
    method: "POST",
    url: "/api/user/signup/step2",
    payload: {
      email: "verify@example.test",
      username: "another-user",
      password: "password",
      code: messages[0]?.code,
    },
  });
  assert.equal(reusedCode.statusCode, 404);
});

test("creates a new organization for signup when automatic organization assignment is off", async (context) => {
  const { app, users } = await createApp(context, { allowSignUp: true, autoAssignOrg: false });
  const completed = await app.inject({
    method: "POST",
    url: "/api/user/signup/step2",
    payload: {
      email: "organization-owner@example.test",
      username: "organization-owner",
      password: "password",
      orgName: "New Signup Organization",
    },
  });
  assert.equal(completed.statusCode, 200, completed.body);
  const user = users.getProfileByLoginOrEmail("organization-owner@example.test");
  assert.ok(user);
  const organizations = users.getOrganizationsForUser(user.id);
  assert.equal(organizations.length, 1);
  assert.equal(organizations[0]?.name, "New Signup Organization");
  assert.equal(organizations[0]?.role, "Admin");
});

test("creates, lists, emails, looks up, and revokes organization invitations", async (context) => {
  const delivered: Array<{
    email: string;
    name: string;
    organizationName: string;
    invitedBy: string;
    role: "Admin" | "Editor" | "Viewer";
    code: string;
    inviteUrl: string;
  }> = [];
  const provider: OrganizationInviteEmailProvider = {
    async sendOrganizationInvite(input) {
      delivered.push(input);
    },
    async sendExistingUserInvitation() {},
  };
  const { app, organizationInvites, users } = await createApp(context, undefined, undefined, undefined, provider);
  const created = await app.inject({
    method: "POST",
    url: "/api/org/invites",
    headers: { authorization: basic("admin", "admin") },
    payload: {
      loginOrEmail: "invited@example.test",
      name: "Invited User",
      role: "Editor",
      sendEmail: true,
    },
  });
  assert.equal(created.statusCode, 200, created.body);
  assert.deepEqual(created.json(), { message: "Sent invite to invited@example.test" });
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0]?.email, "invited@example.test");
  assert.equal(delivered[0]?.role, "Editor");
  assert.ok(delivered[0]?.inviteUrl.includes(`/invite/${delivered[0]?.code}`));

  const listing = await app.inject({
    method: "GET",
    url: "/api/org/invites",
    headers: { authorization: basic("admin", "admin") },
  });
  assert.equal(listing.statusCode, 200, listing.body);
  const listedInvite = listing.json()[0];
  assert.equal(listedInvite.code, delivered[0]?.code);
  assert.equal(listedInvite.role, "Editor");
  assert.equal(listedInvite.emailSent, true);
  assert.equal(listedInvite.invitedByLogin, "admin");

  const info = await app.inject({ method: "GET", url: `/api/user/invite/${delivered[0]?.code}` });
  assert.equal(info.statusCode, 200, info.body);
  assert.deepEqual(info.json(), {
    email: "invited@example.test",
    name: "Invited User",
    username: "invited@example.test",
    invitedBy: "admin",
    orgName: users.getOrganization(1)?.name,
  });

  const revoked = await app.inject({
    method: "PATCH",
    url: `/api/org/invites/${delivered[0]?.code}/revoke`,
    headers: { authorization: basic("admin", "admin") },
  });
  assert.equal(revoked.statusCode, 200, revoked.body);
  assert.deepEqual(revoked.json(), { message: "Invite revoked" });
  assert.equal(organizationInvites.getByCode(delivered[0]?.code ?? "")?.status, "Revoked");
  assert.equal((await app.inject({ method: "GET", url: `/api/user/invite/${delivered[0]?.code}` })).statusCode, 404);

  const deleteAliasInvite = organizationInvites.create({
    organizationId: 1,
    email: "delete-alias@example.test",
    name: "Delete Alias",
    role: "Viewer",
    invitedByUserId: 1,
  }, 60 * 60 * 1_000);
  const deleteAlias = await app.inject({
    method: "DELETE",
    url: `/api/org/invites/${deleteAliasInvite.code}/revoke`,
    headers: { authorization: basic("admin", "admin") },
  });
  assert.equal(deleteAlias.statusCode, 200, deleteAlias.body);
  assert.equal(organizationInvites.getByCode(deleteAliasInvite.code)?.status, "Revoked");

  const withoutProvider = await createApp(context);
  const missingSmtp = await withoutProvider.app.inject({
    method: "POST",
    url: "/api/org/invites",
    headers: { authorization: basic("admin", "admin") },
    payload: { loginOrEmail: "queued@example.test", role: "Viewer", sendEmail: true },
  });
  assert.equal(missingSmtp.statusCode, 412);
  assert.equal(withoutProvider.organizationInvites.listPending(1).length, 1);

  const failingProvider: OrganizationInviteEmailProvider = {
    async sendOrganizationInvite() {
      throw new Error("delivery failed");
    },
    async sendExistingUserInvitation() {},
  };
  const withFailure = await createApp(context, undefined, undefined, undefined, failingProvider);
  const failedEmail = await withFailure.app.inject({
    method: "POST",
    url: "/api/org/invites",
    headers: { authorization: basic("admin", "admin") },
    payload: { loginOrEmail: "delivery-failed@example.test", role: "Viewer", sendEmail: true },
  });
  assert.equal(failedEmail.statusCode, 500);
  assert.deepEqual(failedEmail.json(), { message: "Failed to send email invite" });
  assert.equal(withFailure.organizationInvites.listPending(1).length, 1);
});

test("keeps service-account inviters separate from users with matching IDs", async (context) => {
  const { app, serviceAccounts, organizationInvites } = await createApp(context);
  const serviceAccount = serviceAccounts.create(1, "service-inviter", "Admin");
  assert.equal(serviceAccount.id, 1);
  const token = serviceAccounts.createToken(serviceAccount.id, 1, "invite-user").key;

  const created = await app.inject({
    method: "POST",
    url: "/api/org/invites",
    headers: { authorization: `Bearer ${token}` },
    payload: { loginOrEmail: "new-member@example.test", name: "New Member", role: "Viewer" },
  });
  assert.equal(created.statusCode, 200, created.body);
  const invite = organizationInvites.listPending(1)[0];
  assert.ok(invite);
  assert.equal(invite.invitedByType, "service-account");
  assert.equal(invite.invitedByUserId, 0);
  assert.equal(invite.invitedByLogin, serviceAccount.login);
  assert.equal(invite.invitedByName, serviceAccount.name);

  const listing = await app.inject({
    method: "GET",
    url: "/api/org/invites",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(listing.statusCode, 200, listing.body);
  assert.equal(listing.json()[0].invitedByLogin, serviceAccount.login);
  assert.equal(listing.json()[0].invitedByName, serviceAccount.name);

  const inviteInfo = await app.inject({ method: "GET", url: `/api/user/invite/${invite.code}` });
  assert.equal(inviteInfo.statusCode, 200, inviteInfo.body);
  assert.equal(inviteInfo.json().invitedBy, serviceAccount.name);
});

test("adds typed inviter columns to existing organization invitation tables", () => {
  const database = new SqliteDatabase(":memory:");
  database.exec(`
    CREATE TABLE grafana_organization_invite (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      organization_id INTEGER NOT NULL,
      email TEXT NOT NULL COLLATE NOCASE,
      name TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL,
      invited_by_user_id INTEGER NOT NULL,
      status TEXT NOT NULL,
      email_sent_at INTEGER,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
  `);

  new OrganizationInviteStore(database);
  const columns = new Set(database.all<{ name: string }>("PRAGMA table_info(grafana_organization_invite)").map((column) => column.name));
  assert.ok(columns.has("invited_by_type"));
  assert.ok(columns.has("invited_by_name"));
  assert.ok(columns.has("invited_by_login"));
  assert.ok(columns.has("invited_by_email"));
  database.close();
});

test("filters expired organization invitations from lookup and pending lists", async (context) => {
  const { organizationInvites } = await createApp(context);
  const expired = organizationInvites.create({
    organizationId: 1,
    email: "expired@example.test",
    name: "Expired Invite",
    role: "Viewer",
    invitedByUserId: 1,
  }, 1_000, Date.now() - 2_000);
  assert.equal(organizationInvites.getByCode(expired.code), null);
  assert.deepEqual(organizationInvites.listPending(1), []);
});

test("uses the configured organization invitation lifetime", async (context) => {
  const lifetimeMs = 45 * 60 * 1_000;
  const { app, organizationInvites } = await createApp(context, { inviteMaxLifetimeMs: lifetimeMs });
  const created = await app.inject({
    method: "POST",
    url: "/api/org/invites",
    headers: { authorization: basic("admin", "admin") },
    payload: { loginOrEmail: "timed-invite@example.test", role: "Viewer" },
  });
  assert.equal(created.statusCode, 200, created.body);
  const invite = organizationInvites.listPending(1)[0];
  assert.ok(invite);
  assert.equal(invite.expiresAt - invite.createdAt, lifetimeMs);
});

test("completes organization invitations with the invited email and organization role", async (context) => {
  const { app, organizationInvites, users } = await createApp(context);
  const created = await app.inject({
    method: "POST",
    url: "/api/org/invites",
    headers: { authorization: basic("admin", "admin") },
    payload: { loginOrEmail: "joiner@example.test", name: "Joining User", role: "Editor" },
  });
  assert.equal(created.statusCode, 200, created.body);
  const invite = organizationInvites.listPending(1)[0];
  assert.ok(invite);

  const wrongEmail = await app.inject({
    method: "POST",
    url: "/api/user/invite/complete",
    payload: {
      inviteCode: invite.code,
      email: "different@example.test",
      username: "joiner",
      name: "Joining User",
      password: "password",
      confirmPassword: "different confirmation text",
    },
  });
  assert.equal(wrongEmail.statusCode, 400);
  assert.equal(users.getProfileByLoginOrEmail("joiner@example.test"), null);

  const accepted = await app.inject({
    method: "POST",
    url: "/api/user/invite/complete",
    payload: {
      inviteCode: invite.code,
      email: "JOINER@example.test",
      username: "joiner",
      name: "Joining User",
      password: "password",
      confirmPassword: "different confirmation text",
    },
  });
  assert.equal(accepted.statusCode, 200, accepted.body);
  const profile = users.getProfileByLoginOrEmail("joiner@example.test");
  assert.ok(profile);
  assert.deepEqual(accepted.json(), { message: "User created and logged in", id: profile.id });
  assert.equal(typeof accepted.headers["set-cookie"], "string");
  assert.deepEqual(users.getOrganizationsForUser(profile.id), [{ orgId: 1, name: users.getOrganization(1)?.name, role: "Editor" }]);
  assert.equal(organizationInvites.getByCode(invite.code)?.status, "Completed");

  const reused = await app.inject({
    method: "POST",
    url: "/api/user/invite/complete",
    payload: {
      inviteCode: invite.code,
      email: "joiner@example.test",
      username: "joiner-again",
      password: "password",
      confirmPassword: "password",
    },
  });
  assert.equal(reused.statusCode, 412);
});

test("adds existing organization users immediately and can send their invitation email", async (context) => {
  const delivered: Array<{ email: string; name: string; organizationName: string; invitedBy: string }> = [];
  const provider: OrganizationInviteEmailProvider = {
    async sendOrganizationInvite() {},
    async sendExistingUserInvitation(input) {
      delivered.push(input);
    },
  };
  const { app, users } = await createApp(context, undefined, undefined, undefined, provider);
  const otherOrganization = users.createOrganization("Existing Org", 1);
  const existing = await users.createUser({
    login: "existing-user",
    email: "existing@example.test",
    password: "password",
    organizationId: otherOrganization.id,
    role: "Viewer",
  });
  const added = await app.inject({
    method: "POST",
    url: "/api/org/invites",
    headers: { authorization: basic("admin", "admin") },
    payload: { loginOrEmail: "existing@example.test", role: "Editor", sendEmail: true },
  });
  assert.equal(added.statusCode, 200, added.body);
  assert.deepEqual(added.json(), {
    message: `Existing Grafana user existing-user added to org ${users.getOrganization(1)?.name}`,
    userId: existing.id,
  });
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0]?.email, "existing@example.test");
  assert.equal(users.getOrganizationsForUser(existing.id).find(({ orgId }) => orgId === 1)?.role, "Editor");

  const duplicate = await app.inject({
    method: "POST",
    url: "/api/org/invites",
    headers: { authorization: basic("admin", "admin") },
    payload: { loginOrEmail: "existing-user", role: "Viewer" },
  });
  assert.equal(duplicate.statusCode, 412);
});

test("applies pending organization invitations after verified signup", async (context) => {
  const verificationMessages: Array<{ code: string; email: string }> = [];
  const signupProvider: SignupEmailProvider = {
    async sendSignupVerification(input) {
      verificationMessages.push({ code: input.code, email: input.email });
    },
  };
  const { app, organizationInvites, users } = await createApp(
    context,
    { allowSignUp: true, verifyEmailEnabled: true, autoAssignOrg: false },
    signupProvider,
  );
  const invitation = await app.inject({
    method: "POST",
    url: "/api/org/invites",
    headers: { authorization: basic("admin", "admin") },
    payload: { loginOrEmail: "multi-org@example.test", role: "Editor" },
  });
  assert.equal(invitation.statusCode, 200, invitation.body);
  const pendingInvite = organizationInvites.listPending(1)[0];
  assert.ok(pendingInvite);

  const started = await app.inject({
    method: "POST",
    url: "/api/user/signup",
    payload: { email: "multi-org@example.test" },
  });
  assert.equal(started.statusCode, 200, started.body);
  const completed = await app.inject({
    method: "POST",
    url: "/api/user/signup/step2",
    payload: {
      email: "multi-org@example.test",
      username: "multi-org-user",
      name: "Multi Org User",
      orgName: "Personal Org",
      password: "password",
      code: verificationMessages[0]?.code,
    },
  });
  assert.equal(completed.statusCode, 200, completed.body);
  assert.equal(completed.json().code, "redirect-to-select-org");
  const profile = users.getProfileByLoginOrEmail("multi-org@example.test");
  assert.ok(profile);
  assert.equal(organizationInvites.getByCode(pendingInvite.code)?.status, "Completed");
  assert.deepEqual(
    users.getOrganizationsForUser(profile.id).map(({ orgId, role }) => ({ orgId, role })).sort((left, right) => left.orgId - right.orgId),
    [{ orgId: 1, role: "Editor" }, { orgId: profile.organizationId, role: "Admin" }],
  );
});

test("honors login-disable settings for sign-in, password recovery, and external invitations", async (context) => {
  const { app, config, users } = await createApp(context);
  config.auth.disableLogin = true;
  config.auth.disableLoginForm = true;

  const disabledLogin = await app.inject({
    method: "POST",
    url: "/login",
    payload: { user: "admin", password: "admin" },
  });
  assert.equal(disabledLogin.statusCode, 401);
  assert.deepEqual(disabledLogin.json(), { message: "Login is disabled" });

  const disabledReset = await app.inject({
    method: "POST",
    url: "/api/user/password/send-reset-email",
    payload: { userOrEmail: "admin" },
  });
  assert.equal(disabledReset.statusCode, 401);
  assert.deepEqual(disabledReset.json(), {
    message: "Not allowed to reset password when login form is disabled",
  });

  const blockedInvite = await app.inject({
    method: "POST",
    url: "/api/org/invites",
    headers: { authorization: basic("admin", "admin") },
    payload: { loginOrEmail: "external@example.test", role: "Viewer" },
  });
  assert.equal(blockedInvite.statusCode, 400);
  assert.deepEqual(blockedInvite.json(), { message: "Cannot invite external user when login is disabled." });

  config.auth.disableLogin = false;
  const hiddenFormLogin = await app.inject({
    method: "POST",
    url: "/login",
    payload: { user: "admin", password: "admin" },
  });
  assert.equal(hiddenFormLogin.statusCode, 401);

  config.auth.disableLoginForm = false;
  const visibleLogin = await app.inject({
    method: "POST",
    url: "/login",
    payload: { user: "admin", password: "admin" },
  });
  assert.equal(visibleLogin.statusCode, 200, visibleLogin.body);

  const otherOrganization = users.createOrganization("Login Settings Test", 1);
  const existing = await users.createUser({
    login: "existing-during-disabled-form",
    email: "existing-during-disabled-form@example.test",
    password: "password",
    organizationId: otherOrganization.id,
  });
  const existingInvite = await app.inject({
    method: "POST",
    url: "/api/org/invites",
    headers: { authorization: basic("admin", "admin") },
    payload: { loginOrEmail: existing.login, role: "Viewer" },
  });
  assert.equal(existingInvite.statusCode, 200, existingInvite.body);
  assert.equal(users.hasUserInOrganization(existing.id, 1), true);
});

test("sends password resets through the email provider and revokes existing sessions", async (context) => {
  const messages: Array<{ email: string; login: string; code: string; resetUrl: string; expiresAt: number }> = [];
  const provider: PasswordResetEmailProvider = {
    async sendPasswordReset(input) {
      messages.push(input);
    },
  };
  const { app, users, database } = await createApp(context, undefined, undefined, provider);
  const user = await users.createUser({
    login: "reset-user",
    email: "reset-user@example.test",
    password: "old-password",
    organizationId: 1,
  });
  const existingSession = users.createSession(user.id, 60_000);

  const unknown = await app.inject({
    method: "POST",
    url: "/api/user/password/send-reset-email",
    payload: { userOrEmail: "unknown@example.test" },
  });
  assert.equal(unknown.statusCode, 200);
  assert.deepEqual(unknown.json(), { message: "Email sent" });
  assert.equal(messages.length, 0);

  const sent = await app.inject({
    method: "POST",
    url: "/api/user/password/send-reset-email",
    headers: { host: "attacker.example" },
    payload: { userOrEmail: "reset-user@example.test" },
  });
  assert.equal(sent.statusCode, 200, sent.body);
  assert.deepEqual(sent.json(), { message: "Email sent" });
  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.email, "reset-user@example.test");
  assert.equal(messages[0]?.login, "reset-user");
  // The link carries a one-use code, so it must not point at a host taken from the request.
  const resetUrl = new URL(messages[0]?.resetUrl ?? "");
  assert.equal(resetUrl.hostname, "localhost");
  assert.equal(`${resetUrl.pathname}${resetUrl.search}`, `/user/password/reset?code=${messages[0]?.code}`);
  assert.ok(messages[0]?.expiresAt > Date.now());
  const storedCode = database.get<{ count: number }>(
    "SELECT COUNT(*) AS count FROM grafana_password_reset_code WHERE code_hash = ?",
    createHash("sha256").update(messages[0]?.code ?? "").digest("hex"),
  );
  assert.equal(storedCode?.count, 1);

  const mismatch = await app.inject({
    method: "POST",
    url: "/api/user/password/reset",
    payload: { code: messages[0]?.code, newPassword: "new-password", confirmPassword: "different" },
  });
  assert.equal(mismatch.statusCode, 400);
  assert.deepEqual(mismatch.json(), { message: "Passwords do not match" });

  const reset = await app.inject({
    method: "POST",
    url: "/api/user/password/reset",
    payload: { code: messages[0]?.code, newPassword: "new-password", confirmPassword: "new-password" },
  });
  assert.equal(reset.statusCode, 200, reset.body);
  assert.deepEqual(reset.json(), { message: "User password changed" });
  assert.equal(await users.authenticate("reset-user", "old-password"), null);
  assert.ok(await users.authenticate("reset-user", "new-password"));
  assert.equal(users.getSessionUser(existingSession, 60_000), null);

  const reused = await app.inject({
    method: "POST",
    url: "/api/user/password/reset",
    payload: { code: messages[0]?.code, newPassword: "third-password", confirmPassword: "third-password" },
  });
  assert.equal(reused.statusCode, 400);
});

test("keeps password reset responses safe for disabled accounts and provider failures", async (context) => {
  const failingProvider: PasswordResetEmailProvider = {
    async sendPasswordReset() {
      throw new Error("delivery failed");
    },
  };
  const { app, users, database } = await createApp(context, undefined, undefined, failingProvider);
  const user = await users.createUser({
    login: "disabled-reset-user",
    email: "disabled-reset-user@example.test",
    password: "password",
    organizationId: 1,
  });
  users.setUserDisabled(user.id, true);

  const disabled = await app.inject({
    method: "POST",
    url: "/api/user/password/send-reset-email",
    payload: { userOrEmail: "disabled-reset-user@example.test" },
  });
  assert.equal(disabled.statusCode, 200);
  assert.deepEqual(disabled.json(), { message: "Email sent" });

  users.setUserDisabled(user.id, false);
  const failed = await app.inject({
    method: "POST",
    url: "/api/user/password/send-reset-email",
    payload: { userOrEmail: "disabled-reset-user@example.test" },
  });
  assert.equal(failed.statusCode, 500);
  assert.deepEqual(failed.json(), { message: "Failed to send email" });
  assert.equal(database.get<{ count: number }>("SELECT COUNT(*) AS count FROM grafana_password_reset_code")?.count, 0);

  const unavailable = await createApp(context);
  const unknownWithoutProvider = await unavailable.app.inject({
    method: "POST",
    url: "/api/user/password/send-reset-email",
    payload: { userOrEmail: "unknown@example.test" },
  });
  assert.equal(unknownWithoutProvider.statusCode, 200);
  assert.deepEqual(unknownWithoutProvider.json(), { message: "Email sent" });
  await unavailable.users.createUser({
    login: "known-without-provider",
    email: "known-without-provider@example.test",
    password: "password",
    organizationId: 1,
  });
  const providerMissing = await unavailable.app.inject({
    method: "POST",
    url: "/api/user/password/send-reset-email",
    payload: { userOrEmail: "known-without-provider@example.test" },
  });
  assert.equal(providerMissing.statusCode, 503);
});

test("searches users and manages profiles with server-admin authentication", async (context) => {
  const { app, users } = await createApp(context);
  const adminAuthorization = basic("admin", "admin");
  const editor = await users.createUser({
    login: "editor",
    email: "editor@example.test",
    password: "editor-password",
    organizationId: 1,
    name: "Research Editor",
    role: "Editor",
  });

  const anonymous = await app.inject({ method: "GET", url: "/api/users" });
  assert.equal(anonymous.statusCode, 401);
  const editorDenied = await app.inject({
    method: "GET",
    url: "/api/users",
    headers: { authorization: basic("editor", "editor-password") },
  });
  assert.equal(editorDenied.statusCode, 403);

  const editorLogin = await app.inject({
    method: "POST",
    url: "/login",
    payload: { user: "editor", password: "editor-password" },
  });
  const editorCookie = (editorLogin.headers["set-cookie"] as string).split(";", 1)[0] ?? "";
  const editorSessionDenied = await app.inject({
    method: "GET",
    url: "/api/users",
    headers: { cookie: editorCookie },
  });
  assert.equal(editorSessionDenied.statusCode, 403);

  const list = await app.inject({ method: "GET", url: "/api/users", headers: { authorization: adminAuthorization } });
  assert.equal(list.statusCode, 200);
  assert.deepEqual(list.json().map((user: { login: string }) => user.login), ["admin", "editor"]);

  const adminLogin = await app.inject({
    method: "POST",
    url: "/login",
    payload: { user: "admin", password: "admin" },
  });
  const adminCookie = (adminLogin.headers["set-cookie"] as string).split(";", 1)[0] ?? "";
  const sessionList = await app.inject({ method: "GET", url: "/api/users", headers: { cookie: adminCookie } });
  assert.equal(sessionList.statusCode, 200);
  const sessionOrganizations = await app.inject({ method: "GET", url: "/api/orgs", headers: { cookie: adminCookie } });
  assert.equal(sessionOrganizations.statusCode, 200);

  const search = await app.inject({
    method: "GET",
    url: "/api/users/search?query=Research&perpage=10&page=1&sort=name-desc",
    headers: { authorization: adminAuthorization },
  });
  assert.equal(search.statusCode, 200);
  assert.equal(search.json().totalCount, 1);
  assert.equal(search.json().users[0].id, editor.id);
  assert.equal(search.json().users[0].isAdmin, false);
  assert.equal(typeof search.json().users[0].lastSeenAt, "string");

  const pagedSearch = await app.inject({
    method: "GET",
    url: "/api/users/search?perpage=1&page=2",
    headers: { authorization: adminAuthorization },
  });
  assert.equal(pagedSearch.json().totalCount, 2);
  assert.equal(pagedSearch.json().users[0].login, "editor");

  const byUid = await app.inject({
    method: "GET",
    url: `/api/users/${editor.uid}`,
    headers: { authorization: adminAuthorization },
  });
  assert.equal(byUid.statusCode, 200);
  assert.equal(byUid.json().id, String(editor.id));
  assert.equal(byUid.json().orgId, 1);
  assert.equal(byUid.json().theme, "light");

  const lookup = await app.inject({
    method: "GET",
    url: "/api/users/lookup?loginOrEmail=EDITOR%40example.test",
    headers: { authorization: adminAuthorization },
  });
  assert.equal(lookup.statusCode, 200);
  assert.equal(lookup.json().id, editor.id);
  assert.equal(lookup.json().login, "editor");

  const updated = await app.inject({
    method: "PUT",
    url: `/api/users/${editor.id}`,
    headers: { authorization: adminAuthorization },
    payload: { login: "editor2", email: "editor2@example.test", name: "Updated Editor", theme: "dark" },
  });
  assert.deepEqual(updated.json(), { message: "User updated" });
  assert.equal(users.getProfile(editor.id)?.theme, "dark");
  assert.equal(users.getProfile(editor.id)?.login, "editor2");

  const duplicate = await app.inject({
    method: "PUT",
    url: `/api/users/${editor.id}`,
    headers: { authorization: adminAuthorization },
    payload: { login: "editor2", email: "admin@localhost", name: "Updated Editor" },
  });
  assert.equal(duplicate.statusCode, 409);

  const invalidSort = await app.inject({
    method: "GET",
    url: "/api/users/search?sort=createdAt-desc",
    headers: { authorization: adminAuthorization },
  });
  assert.equal(invalidSort.statusCode, 400);
});

test("creates, secures, disables, enables, logs out, and deletes users", async (context) => {
  const { app, users } = await createApp(context);
  const adminAuthorization = basic("admin", "admin");

  const lastAdminDemotion = await app.inject({
    method: "PUT",
    url: "/api/admin/users/1/permissions",
    headers: { authorization: adminAuthorization },
    payload: { isGrafanaAdmin: false },
  });
  assert.equal(lastAdminDemotion.statusCode, 400);
  const lastAdminDeletion = await app.inject({
    method: "DELETE",
    url: "/api/admin/users/1",
    headers: { authorization: adminAuthorization },
  });
  assert.equal(lastAdminDeletion.statusCode, 400);

  const created = await app.inject({
    method: "POST",
    url: "/api/admin/users",
    headers: { authorization: adminAuthorization },
    payload: {
      login: "new-user",
      email: "new-user@example.test",
      name: "New User",
      password: "initial-password",
      OrgId: 1,
    },
  });
  assert.equal(created.statusCode, 200);
  assert.equal(created.json().message, "User created");
  const userId = created.json().id as number;
  const userUid = created.json().uid as string;

  const duplicate = await app.inject({
    method: "POST",
    url: "/api/admin/users",
    headers: { authorization: adminAuthorization },
    payload: { login: "new-user", email: "another@example.test", password: "another-password" },
  });
  assert.equal(duplicate.statusCode, 412);

  const passwordUpdate = await app.inject({
    method: "PUT",
    url: `/api/admin/users/${userUid}/password`,
    headers: { authorization: adminAuthorization },
    payload: { password: "updated-password" },
  });
  assert.deepEqual(passwordUpdate.json(), { message: "User password updated" });
  assert.equal(await users.authenticate("new-user", "initial-password"), null);
  assert.ok(await users.authenticate("new-user", "updated-password"));

  const permissionUpdate = await app.inject({
    method: "PUT",
    url: `/api/admin/users/${userId}/permissions`,
    headers: { authorization: adminAuthorization },
    payload: { isGrafanaAdmin: true },
  });
  assert.equal(permissionUpdate.statusCode, 200);
  assert.equal(users.getById(userId)?.serverAdmin, true);
  const secondaryAdminAuthorization = basic("new-user", "updated-password");
  const adminDemotion = await app.inject({
    method: "PUT",
    url: "/api/admin/users/1/permissions",
    headers: { authorization: secondaryAdminAuthorization },
    payload: { isGrafanaAdmin: false },
  });
  assert.equal(adminDemotion.statusCode, 200);
  const adminPromotion = await app.inject({
    method: "PUT",
    url: "/api/admin/users/1/permissions",
    headers: { authorization: secondaryAdminAuthorization },
    payload: { isGrafanaAdmin: true },
  });
  assert.equal(adminPromotion.statusCode, 200);

  const login = await app.inject({
    method: "POST",
    url: "/login",
    headers: { "user-agent": "Mozilla/5.0 (X11; Linux x86_64) Chrome/132.0.1.2 Safari/537.36" },
    payload: { user: "new-user", password: "updated-password" },
  });
  const cookie = (login.headers["set-cookie"] as string).split(";", 1)[0];

  const ownTokens = await app.inject({
    method: "GET",
    url: "/api/user/auth-tokens",
    headers: { cookie },
  });
  assert.equal(ownTokens.statusCode, 200);
  assert.equal(ownTokens.json().length, 1);
  assert.equal(ownTokens.json()[0].isActive, true);
  assert.equal(ownTokens.json()[0].browser, "Chrome");
  assert.equal(ownTokens.json()[0].os, "Linux");

  const adminTokens = await app.inject({
    method: "GET",
    url: `/api/admin/users/${userId}/auth-tokens`,
    headers: { authorization: adminAuthorization },
  });
  assert.equal(adminTokens.statusCode, 200);
  assert.equal(adminTokens.json()[0].isActive, false);

  const selfRevoke = await app.inject({
    method: "POST",
    url: "/api/user/revoke-auth-token",
    headers: { cookie },
    payload: { authTokenId: ownTokens.json()[0].id },
  });
  assert.deepEqual(selfRevoke.json(), { message: "User auth token revoked" });
  assert.equal((await app.inject({ method: "GET", url: "/api/login/ping", headers: { cookie } })).statusCode, 401);

  const secondLogin = await app.inject({
    method: "POST",
    url: "/login",
    payload: { user: "new-user", password: "updated-password" },
  });
  const secondCookie = (secondLogin.headers["set-cookie"] as string).split(";", 1)[0];
  const secondTokens = await app.inject({
    method: "GET",
    url: `/api/admin/users/${userId}/auth-tokens`,
    headers: { authorization: adminAuthorization },
  });
  const adminRevoke = await app.inject({
    method: "POST",
    url: `/api/admin/users/${userId}/revoke-auth-token`,
    headers: { authorization: adminAuthorization },
    payload: { authTokenId: secondTokens.json()[0].id },
  });
  assert.deepEqual(adminRevoke.json(), { message: "User auth token revoked" });
  assert.equal((await app.inject({ method: "GET", url: "/api/login/ping", headers: { cookie: secondCookie } })).statusCode, 401);

  const thirdLogin = await app.inject({
    method: "POST",
    url: "/login",
    payload: { user: "new-user", password: "updated-password" },
  });
  const thirdCookie = (thirdLogin.headers["set-cookie"] as string).split(";", 1)[0];

  const logout = await app.inject({
    method: "POST",
    url: `/api/admin/users/${userId}/logout`,
    headers: { authorization: adminAuthorization },
  });
  assert.deepEqual(logout.json(), { message: "User auth token revoked" });
  const loggedOut = await app.inject({ method: "GET", url: "/api/login/ping", headers: { cookie: thirdCookie } });
  assert.equal(loggedOut.statusCode, 401);

  const disable = await app.inject({
    method: "POST",
    url: `/api/admin/users/${userId}/disable`,
    headers: { authorization: adminAuthorization },
  });
  assert.deepEqual(disable.json(), { message: "User disabled" });
  assert.equal(await users.authenticate("new-user", "updated-password"), null);

  const enable = await app.inject({
    method: "POST",
    url: `/api/admin/users/${userUid}/enable`,
    headers: { authorization: adminAuthorization },
  });
  assert.deepEqual(enable.json(), { message: "User enabled" });
  assert.ok(await users.authenticate("new-user", "updated-password"));

  const deleted = await app.inject({
    method: "DELETE",
    url: `/api/admin/users/${userUid}`,
    headers: { authorization: adminAuthorization },
  });
  assert.deepEqual(deleted.json(), { message: "User deleted" });
  assert.equal(users.getProfile(userId), null);
});

test("updates the signed-in profile, password, and active organization", async (context) => {
  const { app, users } = await createApp(context);
  const admin = users.getByLogin("admin");
  assert.ok(admin);
  const organization = users.createOrganization("Research", admin.id);

  const organizations = await app.inject({
    method: "GET",
    url: "/api/users/1/orgs",
    headers: { authorization: basic("admin", "admin") },
  });
  assert.deepEqual(organizations.json(), [
    { orgId: 1, name: "Main Org.", role: "Admin" },
    { orgId: organization.id, name: "Research", role: "Admin" },
  ]);

  const switchOrganization = await app.inject({
    method: "POST",
    url: `/api/user/using/${organization.id}`,
    headers: { authorization: basic("admin", "admin") },
  });
  assert.deepEqual(switchOrganization.json(), { message: "Active organization changed" });
  const currentOrganization = await app.inject({
    method: "GET",
    url: "/api/org/",
    headers: { authorization: basic("admin", "admin") },
  });
  assert.deepEqual(currentOrganization.json(), {
    id: organization.id,
    name: "Research",
    address: { address1: "", address2: "", city: "", zipCode: "", state: "", country: "" },
  });

  const selfUpdate = await app.inject({
    method: "PUT",
    url: "/api/user/",
    headers: { authorization: basic("admin", "admin") },
    payload: { login: "admin2", email: "admin2@localhost", name: "Main Admin", theme: "system" },
  });
  assert.deepEqual(selfUpdate.json(), { message: "User updated" });

  const passwordUpdate = await app.inject({
    method: "PUT",
    url: "/api/user/password",
    headers: { authorization: basic("admin2", "admin") },
    payload: { oldPassword: "admin", newPassword: "admin-new-password" },
  });
  assert.deepEqual(passwordUpdate.json(), { message: "User password changed" });
  const oldPassword = await app.inject({
    method: "GET",
    url: "/api/user",
    headers: { authorization: basic("admin2", "admin") },
  });
  assert.equal(oldPassword.statusCode, 401);

  const updatedCurrentUser = await app.inject({
    method: "GET",
    url: "/api/user",
    headers: { authorization: basic("admin2", "admin-new-password") },
  });
  assert.equal(updatedCurrentUser.statusCode, 200);
  assert.equal(updatedCurrentUser.json().email, "admin2@localhost");
  assert.equal(updatedCurrentUser.json().theme, "system");
  assert.equal(updatedCurrentUser.json().orgId, organization.id);

  const returnOrganization = await app.inject({
    method: "POST",
    url: "/api/user/using/1",
    headers: { authorization: basic("admin2", "admin-new-password") },
  });
  assert.deepEqual(returnOrganization.json(), { message: "Active organization changed" });
  assert.equal(users.getByLogin("admin2")?.organizationId, 1);
});

test("verifies profile email changes before applying them and marks the address verified", async (context) => {
  const messages: Array<Parameters<UserEmailVerificationProvider["sendEmailVerification"]>[0]> = [];
  const provider: UserEmailVerificationProvider = {
    async sendEmailVerification(input) {
      messages.push(input);
    },
  };
  const { app, users } = await createApp(
    context,
    { verifyEmailEnabled: true },
    undefined,
    undefined,
    undefined,
    provider,
  );
  const authorization = { authorization: basic("admin", "admin") };
  const original = users.getProfile(1);
  assert.ok(original);
  assert.equal(original.email, "admin@localhost");
  await users.createUser({
    login: "existing-user",
    email: "existing@localhost",
    password: "password",
    organizationId: 1,
  });
  const emailConflict = await app.inject({
    method: "PUT",
    url: "/api/users/1",
    headers: authorization,
    payload: { email: "existing@localhost" },
  });
  assert.equal(emailConflict.statusCode, 409);
  assert.equal(messages.length, 0);

  const startVerification = await app.inject({
    method: "POST",
    url: "/api/user/email/start-verify",
    headers: authorization,
  });
  assert.equal(startVerification.statusCode, 200, startVerification.body);
  assert.deepEqual(startVerification.json(), { message: "Email sent for verification" });
  assert.equal(messages[0]?.action, "email-update");
  assert.equal(messages[0]?.email, "admin@localhost");

  const update = await app.inject({
    method: "PUT",
    url: "/api/users/1",
    headers: authorization,
    payload: { email: "new-address@localhost", name: "Ignored until verified", theme: "dark" },
  });
  assert.equal(update.statusCode, 200, update.body);
  assert.deepEqual(update.json(), { message: "Email sent for verification" });
  assert.equal(messages.length, 2);
  assert.equal(messages[1]?.action, "email-update");
  assert.match(messages[1]?.verificationUrl ?? "", /\/user\/email\/update\?code=/);
  assert.equal(users.getProfile(1)?.email, "admin@localhost");
  assert.equal(users.getProfile(1)?.name, original.name);
  assert.equal(users.getProfile(1)?.theme, original.theme);
  assert.equal(users.isEmailVerified(1), false);

  const replacedCode = await app.inject({
    method: "GET",
    url: new URL(messages[0]!.verificationUrl).pathname + new URL(messages[0]!.verificationUrl).search,
    headers: authorization,
  });
  assert.equal(replacedCode.statusCode, 302);
  assert.equal(users.getProfile(1)?.email, "admin@localhost");

  const complete = await app.inject({
    method: "GET",
    url: new URL(messages[1]!.verificationUrl).pathname + new URL(messages[1]!.verificationUrl).search,
    headers: authorization,
  });
  assert.equal(complete.statusCode, 302);
  assert.equal(complete.headers.location, "/profile");
  assert.equal(users.getProfile(1)?.email, "new-address@localhost");
  assert.equal(users.getProfile(1)?.login, "admin");
  assert.equal(users.getProfile(1)?.name, original.name);
  assert.equal(users.getProfile(1)?.theme, original.theme);
  assert.equal(users.isEmailVerified(1), true);

  const alreadyVerified = await app.inject({
    method: "POST",
    url: "/api/user/email/start-verify",
    headers: authorization,
  });
  assert.equal(alreadyVerified.statusCode, 304);
  assert.equal(messages.length, 2);
});

test("verifies email-like login changes and immediately applies non-email logins", async (context) => {
  const messages: Array<Parameters<UserEmailVerificationProvider["sendEmailVerification"]>[0]> = [];
  const provider: UserEmailVerificationProvider = {
    async sendEmailVerification(input) {
      messages.push(input);
    },
  };
  const { app, users } = await createApp(
    context,
    { verifyEmailEnabled: true },
    undefined,
    undefined,
    undefined,
    provider,
  );
  const authorization = { authorization: basic("admin", "admin") };

  const update = await app.inject({
    method: "PUT",
    url: "/api/user",
    headers: authorization,
    payload: { login: "New.Login@localhost", name: "Ignored until verified" },
  });
  assert.equal(update.statusCode, 200, update.body);
  assert.equal(messages[0]?.action, "login-update");
  assert.equal(users.getProfile(1)?.email, "admin@localhost");
  assert.equal(users.getProfile(1)?.login, "admin");

  const complete = await app.inject({
    method: "GET",
    url: new URL(messages[0]!.verificationUrl).pathname + new URL(messages[0]!.verificationUrl).search,
    headers: authorization,
  });
  assert.equal(complete.statusCode, 302);
  assert.equal(users.getProfile(1)?.email, "new.login@localhost");
  assert.equal(users.getProfile(1)?.login, "new.login@localhost");
  assert.equal(users.getProfile(1)?.name, "");

  const nonEmailLogin = await app.inject({
    method: "PUT",
    url: "/api/user",
    headers: { authorization: basic("new.login@localhost", "admin") },
    payload: { login: "custom-login" },
  });
  assert.equal(nonEmailLogin.statusCode, 200, nonEmailLogin.body);
  assert.deepEqual(nonEmailLogin.json(), { message: "User updated" });
  assert.equal(users.getProfile(1)?.login, "custom-login");
  assert.equal(users.getProfile(1)?.email, "new.login@localhost");
  assert.equal(messages.length, 1);
});

test("keeps profile updates immediate when email verification has no mail provider", async (context) => {
  const { app, users } = await createApp(context, { verifyEmailEnabled: true });
  const authorization = { authorization: basic("admin", "admin") };
  const missingRoute = await app.inject({
    method: "POST",
    url: "/api/user/email/start-verify",
    headers: authorization,
  });
  assert.equal(missingRoute.statusCode, 404);

  const update = await app.inject({
    method: "PUT",
    url: "/api/user",
    headers: authorization,
    payload: { email: "immediate@localhost", name: "Immediate" },
  });
  assert.equal(update.statusCode, 200, update.body);
  assert.deepEqual(update.json(), { message: "User updated" });
  assert.equal(users.getProfile(1)?.email, "immediate@localhost");
  assert.equal(users.getProfile(1)?.login, "immediate@localhost");
  assert.equal(users.getProfile(1)?.name, "Immediate");
  assert.equal(users.isEmailVerified(1), false);
});

test("expires user email verification codes at the configured lifetime", async (context) => {
  const messages: Array<Parameters<UserEmailVerificationProvider["sendEmailVerification"]>[0]> = [];
  const provider: UserEmailVerificationProvider = {
    async sendEmailVerification(input) {
      messages.push(input);
    },
  };
  const { app, users } = await createApp(
    context,
    { verifyEmailEnabled: true, verificationEmailMaxLifetimeMs: 0 },
    undefined,
    undefined,
    undefined,
    provider,
  );
  const authorization = { authorization: basic("admin", "admin") };
  const update = await app.inject({
    method: "PUT",
    url: "/api/user",
    headers: authorization,
    payload: { email: "expired@localhost" },
  });
  assert.equal(update.statusCode, 200, update.body);
  const complete = await app.inject({
    method: "GET",
    url: new URL(messages[0]!.verificationUrl).pathname + new URL(messages[0]!.verificationUrl).search,
    headers: authorization,
  });
  assert.equal(complete.statusCode, 302);
  assert.match(complete.headers.location ?? "", /emailUpdateError=1/);
  assert.equal(users.getProfile(1)?.email, "admin@localhost");
});

test("removes verification codes when the email provider fails", async (context) => {
  let attemptedCode = "";
  const provider: UserEmailVerificationProvider = {
    async sendEmailVerification(input) {
      attemptedCode = input.code;
      throw new Error("delivery failed");
    },
  };
  const { app, users } = await createApp(
    context,
    { verifyEmailEnabled: true },
    undefined,
    undefined,
    undefined,
    provider,
  );
  const authorization = { authorization: basic("admin", "admin") };
  const update = await app.inject({
    method: "PUT",
    url: "/api/user",
    headers: authorization,
    payload: { email: "not-delivered@localhost" },
  });
  assert.equal(update.statusCode, 500);
  assert.equal(users.getProfile(1)?.email, "admin@localhost");

  const attemptedCompletion = await app.inject({
    method: "GET",
    url: `/user/email/update?code=${encodeURIComponent(attemptedCode)}`,
    headers: authorization,
  });
  assert.equal(attemptedCompletion.statusCode, 302);
  assert.match(attemptedCompletion.headers.location ?? "", /emailUpdateError=1/);
  assert.equal(users.getProfile(1)?.email, "admin@localhost");
});
