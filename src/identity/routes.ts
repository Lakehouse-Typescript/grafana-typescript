import { createHash } from "node:crypto";

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import type { GrafanaConfig } from "../config.js";
import type { DataSourceStore } from "../datasources/store.js";
import { buildFrontendSettings } from "./frontend-settings.js";
import type { ResourceStore } from "../resources/resource-store.js";
import { dashboardPreferencesDefinition } from "../resources/dashboard-preferences.js";
import type { LegacyQuotaService } from "./quota-service.js";
import type { SignupEmailProvider, SignupVerificationStore } from "./signup-verification.js";
import type { PasswordResetEmailProvider, PasswordResetStore } from "./password-reset.js";
import type { OrganizationInvite, OrganizationInviteEmailProvider, OrganizationInviteStore } from "./organization-invites.js";
import {
  type EmailUpdateAction,
  type EmailUpdateVerificationStore,
  type UserEmailVerificationProvider,
} from "./email-update-verification.js";
import { AuthenticationService, type AuthenticatedIdentity } from "./authentication.js";
import type { TeamStore } from "./team-store.js";
import { registerServiceAccountResourceRoutes } from "./service-account-resource-routes.js";
import { pluginDefinition } from "../resources/plugins.js";
import {
  ServiceAccountStore,
  ServiceAccountStoreError,
  type ServiceAccountRecord,
} from "./service-account-store.js";
import {
  UserStoreError,
  type OrganizationAddress,
  type OrganizationRole,
  type OrganizationUser,
  type UserIdentity,
  type UserProfile,
  type UserSession,
  type UserStore,
} from "./user-store.js";

interface LoginBody {
  user?: unknown;
  username?: unknown;
  password?: unknown;
}

const MAX_PRE_AUTH_FORM_BODY_SIZE = 100 * 1024;

function loginCredentials(body: unknown): { login: string; password: string } | null {
  if (!body || typeof body !== "object") {
    return null;
  }

  const candidate = body as LoginBody;
  const login = typeof candidate.user === "string" ? candidate.user : candidate.username;
  if (typeof login !== "string" || typeof candidate.password !== "string") {
    return null;
  }

  return { login, password: candidate.password };
}

function sessionToken(request: FastifyRequest, config: GrafanaConfig): string | undefined {
  const token = request.cookies?.[config.auth.loginCookieName];
  return token || undefined;
}

function unauthorized(reply: FastifyReply, basicAuthEnabled: boolean) {
  if (basicAuthEnabled) {
    reply.header("WWW-Authenticate", 'Basic realm="Grafana"');
  }
  return reply.code(401).send({ message: "Unauthorized" });
}

function setSessionCookie(reply: FastifyReply, config: GrafanaConfig, token: string, maximumAgeMs: number): void {
  reply.setCookie(config.auth.loginCookieName, token, {
    httpOnly: true,
    path: "/",
    sameSite: "lax",
    secure: config.auth.secureCookie,
    maxAge: Math.max(0, Math.floor(maximumAgeMs / 1_000)),
  });
}

function clearSessionCookie(reply: FastifyReply, config: GrafanaConfig): void {
  reply.clearCookie(config.auth.loginCookieName, {
    httpOnly: true,
    path: "/",
    sameSite: "lax",
    secure: config.auth.secureCookie,
  });
}

function safeRotationRedirect(value: unknown): string {
  if (typeof value !== "string" || !value) {
    return "/";
  }

  const path = value.split(/[?#]/, 1)[0] ?? "";
  if (
    !path.startsWith("/") ||
    path.startsWith("//") ||
    !/^\/[a-zA-Z0-9._/-]*$/.test(path) ||
    /\/\/|\.\./.test(path)
  ) {
    return "/";
  }

  try {
    const destination = new URL(value, "http://grafana.local");
    if (destination.origin !== "http://grafana.local" || /\/\/|\.\./.test(destination.hash)) {
      return "/";
    }
    return `${destination.pathname}${destination.search}${destination.hash}`;
  } catch {
    return "/";
  }
}

function signupEmail(value: unknown): string {
  if (typeof value !== "string") {
    throw new TypeError("email is required");
  }
  const email = value.trim().toLowerCase();
  if (!looksLikeEmail(email)) {
    throw new TypeError("Invalid email address");
  }
  return email;
}

function signupVerificationUrl(request: FastifyRequest, config: GrafanaConfig, code: string): string {
  const configuredRoot = config.rootUrl;
  const root = configuredRoot
    ? new URL(configuredRoot)
    : new URL(`${request.protocol}://${request.hostname}/`);
  if (!root.pathname.endsWith("/")) {
    root.pathname += "/";
  }
  return new URL(`verify?code=${encodeURIComponent(code)}`, root).toString();
}

function organizationInviteUrl(request: FastifyRequest, config: GrafanaConfig, code: string): string {
  const root = config.rootUrl
    ? new URL(config.rootUrl)
    : new URL(`${request.protocol}://${request.hostname}/`);
  if (!root.pathname.endsWith("/")) {
    root.pathname += "/";
  }
  return new URL(`invite/${encodeURIComponent(code)}`, root).toString();
}

function looksLikeEmail(value: string): boolean {
  return value.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(value);
}

function normalizeEmailAddress(value: string): string {
  const email = value.trim().toLowerCase();
  if (!looksLikeEmail(email)) {
    throw new TypeError("Invalid email address");
  }
  return email;
}

function frontendAssetHash(values: readonly string[]): string {
  const hash = createHash("sha256");
  for (const value of [...values].sort()) {
    hash.update(value);
  }
  return hash.digest("hex");
}

function userEmailVerificationUrl(request: FastifyRequest, config: GrafanaConfig, code: string): string {
  const root = config.rootUrl
    ? new URL(config.rootUrl)
    : new URL(`${request.protocol}://${request.hostname}/`);
  if (!root.pathname.endsWith("/")) {
    root.pathname += "/";
  }
  return new URL(`user/email/update?code=${encodeURIComponent(code)}`, root).toString();
}

function userProfileUrl(config: GrafanaConfig): string {
  const root = config.rootUrl ? new URL(config.rootUrl) : new URL("http://grafana.local/");
  if (!root.pathname.endsWith("/")) {
    root.pathname += "/";
  }
  return new URL("profile", root).pathname;
}

async function sendUserEmailVerification(
  request: FastifyRequest,
  reply: FastifyReply,
  users: UserStore,
  profile: UserProfile,
  email: string,
  action: EmailUpdateAction,
  config: GrafanaConfig,
  verifications: EmailUpdateVerificationStore,
  provider: UserEmailVerificationProvider,
): Promise<FastifyReply> {
  const existing = users.getProfileByLoginOrEmail(email);
  if (existing && existing.id !== profile.id) {
    return reply.code(409).send({ message: "Login or email is already in use" });
  }
  const lifetimeMs = config.users?.verificationEmailMaxLifetimeMs ?? 60 * 60 * 1_000;
  const verification = verifications.create({ userId: profile.id, email, action }, lifetimeMs);
  try {
    await provider.sendEmailVerification({
      email,
      login: profile.login,
      action,
      code: verification.code,
      verificationUrl: userEmailVerificationUrl(request, config, verification.code),
      expiresAt: verification.expiresAt,
    });
    if (!verifications.markEmailSent(verification.code, lifetimeMs)) {
      throw new Error("Email verification could not be marked as sent");
    }
  } catch {
    verifications.delete(verification.code);
    return reply.code(500).send({ message: "Failed to send email verification" });
  }
  return reply.send({ message: "Email sent for verification" });
}

export async function registerIdentityRoutes(
  app: FastifyInstance,
  users: UserStore,
  config: GrafanaConfig,
  serviceAccounts?: ServiceAccountStore,
  resources?: ResourceStore,
  quotas?: LegacyQuotaService,
  signupVerifications?: SignupVerificationStore,
  signupEmailProvider?: SignupEmailProvider,
  passwordResets?: PasswordResetStore,
  passwordResetEmailProvider?: PasswordResetEmailProvider,
  organizationInvites?: OrganizationInviteStore,
  organizationInviteEmailProvider?: OrganizationInviteEmailProvider,
  emailUpdateVerifications?: EmailUpdateVerificationStore,
  userEmailVerificationProvider?: UserEmailVerificationProvider,
  organizationUserLookupAccess?: (identity: AuthenticatedIdentity) => boolean,
  dataSources?: DataSourceStore,
  teams?: TeamStore,
  provisioningAvailable = false,
): Promise<void> {
  const authentication = new AuthenticationService(users, config.auth, serviceAccounts);

  app.get("/api/user/signup/options", async (_request, reply) => reply.send({
    verifyEmailEnabled: config.users?.verifyEmailEnabled ?? false,
    autoAssignOrg: config.users?.autoAssignOrg ?? true,
  }));

  app.post("/api/user/signup", { bodyLimit: MAX_PRE_AUTH_FORM_BODY_SIZE }, async (request, reply) => {
    if (!config.users?.allowSignUp) {
      return reply.code(401).send({ message: "User signup is disabled" });
    }
    try {
      const body = requestBody<SignupRequestBody>(request.body);
      const email = signupEmail(body.email);
      if (users.getProfileByLoginOrEmail(email)) {
        return reply.code(422).send({ message: "User with same email address already exists" });
      }
      quotas?.assertGlobalQuotaAvailable("user");
      if (config.users.autoAssignOrg) {
        quotas?.assertOrganizationQuotaAvailable(config.users.autoAssignOrgId, "user");
      } else {
        quotas?.assertGlobalQuotaAvailable("org");
      }

      if (config.users.verifyEmailEnabled) {
        if (!signupVerifications || !signupEmailProvider) {
          return reply.code(503).send({ message: "Signup email verification is unavailable" });
        }
        const verification = signupVerifications.create(
          email,
          config.users.verificationEmailMaxLifetimeMs ?? 60 * 60 * 1_000,
        );
        try {
          await signupEmailProvider.sendSignupVerification({
            ...verification,
            verificationUrl: signupVerificationUrl(request, config, verification.code),
          });
        } catch {
          signupVerifications.delete(verification.code);
          return reply.code(500).send({ message: "Failed to send signup verification email" });
        }
      }

      return reply.send({ status: "SignUpCreated" });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.post("/api/user/signup/step2", { bodyLimit: MAX_PRE_AUTH_FORM_BODY_SIZE }, async (request, reply) => {
    if (!config.users?.allowSignUp) {
      return reply.code(401).send({ message: "User signup is disabled" });
    }
    try {
      const body = requestBody<SignupRequestBody>(request.body);
      const email = signupEmail(body.email);
      if (typeof body.username !== "string" || !body.username.trim()) {
        throw new TypeError("username is required");
      }
      if (typeof body.password !== "string" || !body.password) {
        throw new TypeError("password is required");
      }
      if (body.name !== undefined && typeof body.name !== "string") {
        throw new TypeError("name must be a string");
      }
      const username = body.username.trim();
      if (config.users.verifyEmailEnabled && (
        typeof body.code !== "string" || !signupVerifications?.getActive(body.code, email)
      )) {
        return reply.code(404).send({ message: "Invalid email verification code" });
      }
      if (users.getProfileByLoginOrEmail(email) || users.getProfileByLoginOrEmail(username)) {
        return reply.code(401).send({ message: "User with same email address already exists" });
      }

      quotas?.assertGlobalQuotaAvailable("user");
      if (config.users.autoAssignOrg) {
        quotas?.assertOrganizationQuotaAvailable(config.users.autoAssignOrgId, "user");
      } else {
        quotas?.assertGlobalQuotaAvailable("org");
      }
      const pendingInvites = config.users.verifyEmailEnabled && typeof body.code === "string"
        ? organizationInvites?.listPendingByEmail(email) ?? []
        : [];
      for (const invite of pendingInvites) {
        if (config.users.autoAssignOrg && invite.organizationId === config.users.autoAssignOrgId) {
          continue;
        }
        quotas?.assertOrganizationQuotaAvailable(invite.organizationId, "user");
      }
      const user = config.users.autoAssignOrg
        ? await users.createUser({
          login: username,
          email,
          password: body.password,
          organizationId: config.users.autoAssignOrgId,
          role: "Viewer",
          emailVerified: config.users.verifyEmailEnabled,
          ...(typeof body.name === "string" ? { name: body.name.trim() } : {}),
        })
        : await users.createUserInNewOrganization({
          login: username,
          email,
          password: body.password,
          organizationName: typeof body.orgName === "string" ? body.orgName : "",
          emailVerified: config.users.verifyEmailEnabled,
          ...(typeof body.name === "string" ? { name: body.name.trim() } : {}),
        });

      if (config.users.verifyEmailEnabled && typeof body.code === "string") {
        signupVerifications?.consume(body.code, email);
      }
      let redirectCode = "redirect-to-landing-page";
      for (const invite of pendingInvites) {
        if (!users.hasUserInOrganization(user.id, invite.organizationId)) {
          users.addUserToOrganization(user.login, invite.organizationId, invite.role);
        }
        if (organizationInvites?.updateStatus(invite.code, "Completed")) {
          redirectCode = "redirect-to-select-org";
        }
      }
      const token = users.createSession(user.id, config.auth.sessionMaximumLifetimeMs, Date.now(), {
        clientIp: request.ip,
        userAgent: typeof request.headers["user-agent"] === "string" ? request.headers["user-agent"] : "",
      });
      setSessionCookie(reply, config, token, config.auth.sessionMaximumLifetimeMs);
      return reply.send({ message: "User sign up completed successfully", code: redirectCode });
    } catch (error) {
      if (error instanceof UserStoreError && error.statusCode === 412) {
        return reply.code(401).send({ message: "User with same email address already exists" });
      }
      return serviceAccountError(reply, error);
    }
  });

  app.post("/api/user/password/send-reset-email", { bodyLimit: MAX_PRE_AUTH_FORM_BODY_SIZE }, async (request, reply) => {
    if (config.auth.disableLoginForm || config.auth.disableLogin) {
      return reply.code(401).send({ message: "Not allowed to reset password when login form is disabled" });
    }
    try {
      const body = requestBody<PasswordResetRequestBody>(request.body);
      if (typeof body.userOrEmail !== "string" || !body.userOrEmail.trim()) {
        throw new TypeError("userOrEmail is required");
      }
      const profile = users.getProfileByLoginOrEmail(body.userOrEmail.trim());
      if (!profile || profile.disabled) {
        return reply.send({ message: "Email sent" });
      }
      if (!passwordResets || !passwordResetEmailProvider) {
        return reply.code(503).send({ message: "Password reset email is unavailable" });
      }

      const reset = passwordResets.create(profile.id, 60 * 60 * 1_000);
      const root = config.rootUrl
        ? new URL(config.rootUrl)
        : new URL(`${request.protocol}://${request.hostname}/`);
      if (!root.pathname.endsWith("/")) {
        root.pathname += "/";
      }
      const resetUrl = new URL(`user/password/reset?code=${encodeURIComponent(reset.code)}`, root).toString();
      try {
        await passwordResetEmailProvider.sendPasswordReset({
          email: profile.email,
          login: profile.login,
          ...reset,
          resetUrl,
        });
      } catch {
        passwordResets.delete(reset.code);
        return reply.code(500).send({ message: "Failed to send email" });
      }
      return reply.send({ message: "Email sent" });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.post("/api/user/password/reset", { bodyLimit: MAX_PRE_AUTH_FORM_BODY_SIZE }, async (request, reply) => {
    if (config.auth.disableLoginForm || config.auth.disableLogin) {
      return reply.code(401).send({ message: "Not allowed to reset password when grafana authentication is disabled" });
    }
    try {
      const body = requestBody<PasswordResetRequestBody>(request.body);
      if (typeof body.code !== "string" || !body.code) {
        throw new TypeError("code is required");
      }
      if (typeof body.newPassword !== "string" || !body.newPassword) {
        throw new TypeError("newPassword is required");
      }
      if (typeof body.confirmPassword !== "string" || !body.confirmPassword) {
        throw new TypeError("confirmPassword is required");
      }
      if (body.newPassword !== body.confirmPassword) {
        return reply.code(400).send({ message: "Passwords do not match" });
      }
      const reset = passwordResets?.getActive(body.code);
      const profile = reset ? users.getProfile(reset.userId) : null;
      if (!reset || !profile || profile.disabled || !passwordResets?.consume(body.code)) {
        return reply.code(400).send({ message: "Invalid or expired reset password code" });
      }
      await users.setUserPassword(profile.id, body.confirmPassword);
      return reply.send({ message: "User password changed" });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.get<{ Params: { code: string } }>("/api/user/invite/:code", async (request, reply) => {
    if (!organizationInvites) {
      return reply.code(503).send({ message: "Organization invite service is unavailable" });
    }
    const invite = organizationInvites.getByCode(request.params.code);
    if (!invite || invite.status !== "InvitePending") {
      return reply.code(404).send({ message: "Invite not found" });
    }
    const organization = users.getOrganization(invite.organizationId);
    if (!organization) {
      return reply.code(404).send({ message: "org not found" });
    }
    const inviter = organizationInviteInviter(invite, users);
    return reply.send({
      email: invite.email,
      name: invite.name,
      username: invite.email,
      invitedBy: inviter.name || inviter.login || inviter.email,
      orgName: organization.name,
    });
  });

  app.post("/api/user/invite/complete", { bodyLimit: MAX_PRE_AUTH_FORM_BODY_SIZE }, async (request, reply) => {
    if (!organizationInvites) {
      return reply.code(503).send({ message: "Organization invite service is unavailable" });
    }
    try {
      const body = requestBody<InviteCompleteRequestBody>(request.body);
      if (typeof body.inviteCode !== "string" || !body.inviteCode) {
        throw new TypeError("inviteCode is required");
      }
      let email: string;
      try {
        email = signupEmail(body.email);
      } catch {
        return reply.code(400).send({ message: "Invalid email address provided" });
      }
      if (typeof body.username !== "string") {
        throw new TypeError("username is required");
      }
      if (typeof body.password !== "string" || !body.password) {
        throw new TypeError("password is required");
      }
      if (body.confirmPassword !== undefined && typeof body.confirmPassword !== "string") {
        throw new TypeError("confirmPassword must be a string");
      }
      if (body.name !== undefined && typeof body.name !== "string") {
        throw new TypeError("name must be a string");
      }

      const invite = organizationInvites.getByCode(body.inviteCode);
      if (!invite) {
        return reply.code(404).send({ message: "Invite not found" });
      }
      if (invite.status !== "InvitePending") {
        return reply.code(412).send({ message: `Invite cannot be used in status ${invite.status}` });
      }
      if (looksLikeEmail(invite.email) && email !== invite.email.trim().toLowerCase()) {
        return reply.code(400).send({
          message: "The provided email is different from the address that is found in the invite",
        });
      }
      const organization = users.getOrganization(invite.organizationId);
      if (!organization) {
        return reply.code(404).send({ message: "org not found" });
      }

      quotas?.assertGlobalQuotaAvailable("user");
      quotas?.assertOrganizationQuotaAvailable(invite.organizationId, "user");
      const user = await users.createUser({
        login: body.username.trim(),
        email,
        password: body.password,
        organizationId: invite.organizationId,
        role: invite.role,
        ...(typeof body.name === "string" ? { name: body.name.trim() } : {}),
      });
      if (!organizationInvites.updateStatus(invite.code, "Completed")) {
        return reply.code(412).send({ message: `Invite cannot be used in status ${invite.status}` });
      }
      const token = users.createSession(user.id, config.auth.sessionMaximumLifetimeMs, Date.now(), {
        clientIp: request.ip,
        userAgent: typeof request.headers["user-agent"] === "string" ? request.headers["user-agent"] : "",
      });
      setSessionCookie(reply, config, token, config.auth.sessionMaximumLifetimeMs);
      return reply.send({ message: "User created and logged in", id: user.id });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.get("/api/login/ping", async (request, reply) => {
    const identity = await authentication.authenticate(
      request.headers.authorization,
      sessionToken(request, config),
    );
    if (!identity && !config.anonymous.enabled) {
      return unauthorized(reply, config.auth.basicAuthEnabled);
    }
    return reply.send({ message: "Logged in" });
  });

  app.get("/api/frontend/assets", async (request, reply) => {
    const identity = await authentication.authenticate(
      request.headers.authorization,
      sessionToken(request, config),
    );
    if (!identity) {
      return unauthorized(reply, config.auth.basicAuthEnabled);
    }

    const namespace = identity.user.organizationId === 1
      ? "default"
      : `org-${identity.user.organizationId}`;
    const plugins = resources?.list(pluginDefinition, namespace).items ?? [];
    const pluginVersions = plugins.map((plugin) => {
      const id = typeof plugin.spec.id === "string" ? plugin.spec.id : plugin.metadata.name;
      const version = typeof plugin.spec.version === "string" ? plugin.spec.version : "";
      return `${id}@${version}`;
    });

    return reply.send({
      version: createHash("sha256").update(config.build.version).update(config.build.commit).digest("hex"),
      plugins: frontendAssetHash(pluginVersions),
      flags: frontendAssetHash([]),
      assets: frontendAssetHash([]),
    });
  });

  const frontendSettings = async (request: FastifyRequest, reply: FastifyReply) => {
    const identity = await authentication.authenticate(
      request.headers.authorization,
      sessionToken(request, config),
    );
    if (!identity) {
      return unauthorized(reply, config.auth.basicAuthEnabled);
    }
    return reply.send(buildFrontendSettings(request, config, identity, dataSources, teams, provisioningAvailable));
  };
  app.get("/api/frontend/settings", frontendSettings);
  app.get("/api/frontend/settings/", frontendSettings);

  app.get("/api/user", async (request, reply) => {
    const identity = await authentication.authenticate(
      request.headers.authorization,
      sessionToken(request, config),
    );
    if (!identity) {
      return unauthorized(reply, config.auth.basicAuthEnabled);
    }

    const user = identity.user;
    const profile = identity.method === "service-account" ? null : users.getProfile(user.id);
    return reply.send(userProfileResponse(profile, user));
  });

  app.post("/login", { bodyLimit: MAX_PRE_AUTH_FORM_BODY_SIZE }, async (request, reply) => {
    if (config.auth.disableLogin || config.auth.disableLoginForm) {
      return reply.code(401).send({ message: "Login is disabled" });
    }
    const credentials = loginCredentials(request.body);
    if (!credentials) {
      return reply.code(400).send({ message: "Login and password are required" });
    }

    const result = await authentication.login(credentials.login, credentials.password, {
      clientIp: request.ip,
      userAgent: typeof request.headers["user-agent"] === "string" ? request.headers["user-agent"] : "",
    });
    if (!result) {
      return reply.code(401).send({ message: "Invalid username or password" });
    }

    setSessionCookie(reply, config, result.sessionToken, config.auth.sessionMaximumLifetimeMs);
    return reply.send({ message: "Logged in", redirectUrl: "/" });
  });

  const rotateCurrentSession = (request: FastifyRequest, reply: FastifyReply) => {
    const now = Date.now();
    const session = users.rotateSession(
      sessionToken(request, config) ?? "",
      config.auth.sessionMaximumInactiveMs,
      now,
      {
        clientIp: request.ip,
        userAgent: typeof request.headers["user-agent"] === "string" ? request.headers["user-agent"] : "",
      },
    );
    if (!session) {
      clearSessionCookie(reply, config);
      return null;
    }

    setSessionCookie(reply, config, session.token, session.expiresAt - now);
    return session;
  };

  app.post("/api/user/auth-tokens/rotate", async (request, reply) => {
    if (!rotateCurrentSession(request, reply)) {
      return reply.code(401).send({ message: "Unauthorized" });
    }
    return reply.send({});
  });

  app.get<{ Querystring: { redirectTo?: string } }>("/user/auth-tokens/rotate", async (request, reply) => {
    if (!rotateCurrentSession(request, reply)) {
      return reply.redirect("/login");
    }
    return reply.redirect(safeRotationRedirect(request.query.redirectTo));
  });

  const revokeSession = (request: FastifyRequest, reply: FastifyReply): void => {
    authentication.logout(sessionToken(request, config));
    clearSessionCookie(reply, config);
  };

  app.get("/logout", async (request, reply) => {
    revokeSession(request, reply);
    return reply.redirect("/login");
  });

  app.post("/logout", async (request, reply) => {
    revokeSession(request, reply);
    return reply.send({ message: "Logged out" });
  });

  registerUserRoutes(
    app,
    users,
    authentication,
    config,
    resources,
    quotas,
    emailUpdateVerifications,
    userEmailVerificationProvider,
  );
  registerOrganizationRoutes(
    app,
    users,
    authentication,
    config,
    quotas,
    organizationInvites,
    organizationInviteEmailProvider,
    organizationUserLookupAccess,
  );
  registerAdminOrganizationRoutes(app, users, authentication, config, resources, quotas);

  if (serviceAccounts) {
    registerServiceAccountRoutes(app, users, serviceAccounts, authentication, config);
    registerServiceAccountResourceRoutes(app, users, serviceAccounts, authentication, config);
  }
}

interface ServiceAccountRequestBody {
  name?: unknown;
  role?: unknown;
  isDisabled?: unknown;
  secondsToLive?: unknown;
  loginOrEmail?: unknown;
  sendEmail?: unknown;
}

interface UserRequestBody {
  login?: unknown;
  email?: unknown;
  name?: unknown;
  password?: unknown;
  newPassword?: unknown;
  oldPassword?: unknown;
  theme?: unknown;
  isGrafanaAdmin?: unknown;
  authTokenId?: unknown;
  OrgId?: unknown;
  orgId?: unknown;
}

interface QuotaRequestBody {
  limit?: unknown;
}

interface SignupRequestBody {
  email?: unknown;
  username?: unknown;
  name?: unknown;
  password?: unknown;
  code?: unknown;
  orgName?: unknown;
}

interface PasswordResetRequestBody {
  userOrEmail?: unknown;
  code?: unknown;
  newPassword?: unknown;
  confirmPassword?: unknown;
}

interface InviteCompleteRequestBody {
  inviteCode?: unknown;
  email?: unknown;
  username?: unknown;
  name?: unknown;
  password?: unknown;
  confirmPassword?: unknown;
}

interface UserQuerystring {
  perpage?: string;
  page?: string;
  query?: string;
  sort?: string;
  loginOrEmail?: string;
}

function serviceAccountResponse(account: ServiceAccountRecord, includeTokenCount = false) {
  return {
    id: account.id,
    name: account.name,
    login: account.login,
    orgId: account.organizationId,
    isDisabled: account.disabled,
    createdAt: account.createdAt,
    updatedAt: account.updatedAt,
    avatarUrl: `/avatar/${createHash("md5").update(account.login.toLowerCase()).digest("hex")}`,
    role: account.organizationRole,
    teams: [],
    ...(includeTokenCount ? { tokens: account.tokenCount } : {}),
    accessControl: {
      "serviceaccounts:read": true,
      "serviceaccounts:write": true,
      "serviceaccounts:delete": true,
    },
  };
}

function serviceAccountError(reply: FastifyReply, error: unknown) {
  if (error instanceof ServiceAccountStoreError) {
    return reply.code(error.statusCode).send({ message: error.message, ...(error.details ? { details: error.details } : {}) });
  }
  if (error instanceof UserStoreError) {
    return reply.code(error.statusCode).send({ message: error.message, ...(error.details ? { details: error.details } : {}) });
  }
  if (error instanceof TypeError) {
    return reply.code(400).send({ message: error.message });
  }
  throw error;
}

function userProfileResponse(
  profile: UserProfile | null,
  user: Pick<UserIdentity, "id" | "uid" | "email" | "name" | "login" | "organizationId" | "serverAdmin" | "disabled" | "createdAt" | "updatedAt">,
  stringId = false,
) {
  return {
    id: stringId ? String(user.id) : user.id,
    uid: user.uid,
    email: user.email,
    name: user.name,
    login: user.login,
    theme: profile?.theme ?? "light",
    orgId: user.organizationId,
    isGrafanaAdmin: user.serverAdmin,
    isDisabled: user.disabled,
    isExternal: false,
    authLabels: [],
    updatedAt: user.updatedAt,
    createdAt: user.createdAt,
    avatarUrl: `/avatar/${createHash("md5").update(user.email.trim().toLowerCase()).digest("hex")}`,
  };
}

function userSearchResponse(profile: UserProfile) {
  return {
    id: profile.id,
    name: profile.name,
    login: profile.login,
    email: profile.email,
    isAdmin: profile.serverAdmin,
    isDisabled: profile.disabled,
    lastSeenAt: profile.lastSeenAt,
    lastSeenAtAge: lastSeenAge(profile.lastSeenAt),
    authLabels: [],
  };
}

function userSessionResponse(session: UserSession, activeSessionId: number | null) {
  const agent = session.userAgent;
  const browserMatch = agent.match(/(?:Edg|OPR|Chrome|Firefox|Version|Safari)\/([0-9.]+)/);
  const browser = /Edg\//.test(agent)
    ? "Microsoft Edge"
    : /OPR\//.test(agent)
      ? "Opera"
      : /Chrome\//.test(agent)
        ? "Chrome"
        : /Firefox\//.test(agent)
          ? "Firefox"
          : /Safari\//.test(agent)
            ? "Safari"
            : agent
              ? "Other"
              : "";
  const os = /Windows NT/.test(agent)
    ? "Windows"
    : /Android/.test(agent)
      ? "Android"
      : /iPhone|iPad|iOS/.test(agent)
        ? "iOS"
        : /Mac OS X/.test(agent)
          ? "macOS"
          : /Linux/.test(agent)
            ? "Linux"
            : "";
  const device = /iPad/.test(agent)
    ? "iPad"
    : /iPhone/.test(agent)
      ? "iPhone"
      : /Android/.test(agent)
        ? "Android"
        : agent
          ? "Other"
          : "";
  return {
    id: session.id,
    isActive: session.id === activeSessionId,
    clientIp: session.clientIp,
    browser,
    browserVersion: browserMatch?.[1] ?? "",
    os,
    osVersion: "",
    device,
    createdAt: session.createdAt,
    seenAt: session.seenAt,
  };
}

function lastSeenAge(lastSeenAt: string | null): string | null {
  if (!lastSeenAt) {
    return null;
  }
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(lastSeenAt)) / 1_000));
  if (seconds < 60) {
    return `${seconds}s`;
  }
  if (seconds < 60 * 60) {
    return `${Math.floor(seconds / 60)}m`;
  }
  if (seconds < 24 * 60 * 60) {
    return `${Math.floor(seconds / (60 * 60))}h`;
  }
  if (seconds < 30 * 24 * 60 * 60) {
    return `${Math.floor(seconds / (24 * 60 * 60))}d`;
  }
  if (seconds < 365 * 24 * 60 * 60) {
    return `${Math.floor(seconds / (30 * 24 * 60 * 60))}M`;
  }
  return `${Math.floor(seconds / (365 * 24 * 60 * 60))}y`;
}

function userRouteId(users: UserStore, identifier: string, field = "id"): number {
  const userId = users.resolveUserId(identifier);
  if (userId === null) {
    throw new UserStoreError(404, "NotFound", `User ${identifier} was not found`, { [field]: identifier });
  }
  return userId;
}

function deleteUserDashboardPreferences(resources: ResourceStore | undefined, namespace: string, userUID: string): void {
  if (!resources || !userUID) {
    return;
  }
  const name = `user-${userUID}`;
  if (resources.get(dashboardPreferencesDefinition, namespace, name)) {
    resources.delete(dashboardPreferencesDefinition, namespace, name);
  }
}

function userRequestBody(value: unknown): UserRequestBody {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("The request body must be an object");
  }
  return value as UserRequestBody;
}

function registerUserRoutes(
  app: FastifyInstance,
  users: UserStore,
  authentication: AuthenticationService,
  config: GrafanaConfig,
  resources?: ResourceStore,
  quotas?: LegacyQuotaService,
  emailUpdateVerifications?: EmailUpdateVerificationStore,
  userEmailVerificationProvider?: UserEmailVerificationProvider,
): void {
  const updateUserProfile = async (request: FastifyRequest, reply: FastifyReply, userId: number) => {
    try {
      const body = userRequestBody(request.body);
      if (body.login !== undefined && typeof body.login !== "string") {
        throw new TypeError("login must be a string");
      }
      if (body.email !== undefined && typeof body.email !== "string") {
        throw new TypeError("email must be a string");
      }
      if (body.name !== undefined && typeof body.name !== "string") {
        throw new TypeError("name must be a string");
      }
      if (body.theme !== undefined && typeof body.theme !== "string") {
        throw new TypeError("theme must be a string");
      }
      const profile = users.getProfile(userId);
      if (!profile) {
        return reply.code(404).send({ message: `User ${userId} was not found` });
      }

      const emailInput = typeof body.email === "string" ? body.email.trim() : undefined;
      const requestedEmail = emailInput || undefined;
      const loginInput = typeof body.login === "string" ? body.login.trim() : undefined;
      const requestedLogin = loginInput || requestedEmail;
      if (!requestedLogin && !requestedEmail) {
        throw new TypeError("login or email is required");
      }
      if (config.users?.verifyEmailEnabled && emailUpdateVerifications && userEmailVerificationProvider) {
        if (requestedEmail !== undefined && requestedEmail !== profile.email) {
          const email = normalizeEmailAddress(requestedEmail);
          return sendUserEmailVerification(
            request,
            reply,
            users,
            profile,
            email,
            "email-update",
            config,
            emailUpdateVerifications,
            userEmailVerificationProvider,
          );
        }
        if (requestedLogin && requestedLogin !== profile.login && looksLikeEmail(requestedLogin)) {
          const email = normalizeEmailAddress(requestedLogin);
          if (email !== profile.email) {
            return sendUserEmailVerification(
              request,
              reply,
              users,
              profile,
              email,
              "login-update",
              config,
              emailUpdateVerifications,
              userEmailVerificationProvider,
            );
          }
        }
      }

      users.updateUserProfile(userId, {
        ...(requestedLogin !== undefined ? { login: requestedLogin } : {}),
        ...(requestedEmail !== undefined ? { email: requestedEmail } : {}),
        ...(typeof body.name === "string" ? { name: body.name } : {}),
        ...(typeof body.theme === "string" ? { theme: body.theme } : {}),
      });
      return reply.send({ message: "User updated" });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  };

  app.get<{ Querystring: UserQuerystring }>("/api/users", async (request, reply) => {
    const identity = await serverAdminIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      const result = users.listUsers({
        perPage: queryInteger(request.query.perpage, 1_000, "perpage"),
        page: queryInteger(request.query.page, 1, "page"),
        ...(request.query.query !== undefined ? { query: request.query.query } : {}),
        ...(request.query.sort !== undefined ? { sort: request.query.sort } : {}),
      });
      return reply.send(result.users.map(userSearchResponse));
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.get<{ Querystring: UserQuerystring }>("/api/users/search", async (request, reply) => {
    const identity = await serverAdminIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      const result = users.listUsers({
        perPage: queryInteger(request.query.perpage, 1_000, "perpage"),
        page: queryInteger(request.query.page, 1, "page"),
        ...(request.query.query !== undefined ? { query: request.query.query } : {}),
        ...(request.query.sort !== undefined ? { sort: request.query.sort } : {}),
      });
      return reply.send({
        totalCount: result.totalCount,
        users: result.users.map(userSearchResponse),
        page: result.page,
        perPage: result.perPage,
      });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.get<{ Querystring: UserQuerystring }>("/api/users/lookup", async (request, reply) => {
    const identity = await serverAdminIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    const loginOrEmail = request.query.loginOrEmail?.trim();
    if (!loginOrEmail) {
      return reply.code(400).send({ message: "loginOrEmail is required" });
    }
    const profile = users.getProfileByLoginOrEmail(loginOrEmail);
    if (!profile) {
      return reply.code(404).send({ message: `User ${loginOrEmail} was not found` });
    }
    return reply.send(userProfileResponse(profile, profile));
  });

  app.get<{ Params: { id: string } }>("/api/users/:id/orgs", async (request, reply) => {
    const identity = await serverAdminIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      const userId = userRouteId(users, request.params.id);
      return reply.send(users.getOrganizationsForUser(userId));
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.get<{ Params: { id: string } }>("/api/users/:id", async (request, reply) => {
    const identity = await serverAdminIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      const profile = users.getProfile(userRouteId(users, request.params.id));
      if (!profile) {
        return reply.code(404).send({ message: `User ${request.params.id} was not found` });
      }
      return reply.send(userProfileResponse(profile, profile, true));
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.put<{ Params: { id: string } }>("/api/users/:id", async (request, reply) => {
    const identity = await serverAdminIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      return await updateUserProfile(request, reply, userRouteId(users, request.params.id));
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  const updateSignedInUser = async (request: FastifyRequest, reply: FastifyReply) => {
    const identity = await organizationIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    if (identity.method === "service-account") {
      return reply.code(403).send({ message: "User profiles are only available to user accounts" });
    }
    return updateUserProfile(request, reply, identity.user.id);
  };

  app.put("/api/user", updateSignedInUser);
  app.put("/api/user/", updateSignedInUser);

  if (config.users?.verifyEmailEnabled && emailUpdateVerifications && userEmailVerificationProvider) {
    app.post("/api/user/email/start-verify", async (request, reply) => {
      const identity = await organizationIdentity(request, reply, authentication, config);
      if (!identity) {
        return reply;
      }
      if (identity.method === "service-account") {
        return reply.code(400).send({ message: "Only users can verify their email" });
      }
      if (users.isEmailVerified(identity.user.id)) {
        return reply.code(304).send();
      }
      const profile = users.getProfile(identity.user.id);
      if (!profile) {
        return reply.code(404).send({ message: `User ${identity.user.id} was not found` });
      }
      return sendUserEmailVerification(
        request,
        reply,
        users,
        profile,
        profile.email,
        "email-update",
        config,
        emailUpdateVerifications,
        userEmailVerificationProvider,
      );
    });

    app.get<{ Querystring: { code?: string } }>("/user/email/update", async (request, reply) => {
      const identity = await organizationIdentity(request, reply, authentication, config);
      if (!identity) {
        return reply;
      }
      if (identity.method === "service-account") {
        return reply.code(400).send({ message: "Only users can verify their email" });
      }
      const code = request.query.code;
      if (typeof code !== "string" || !code) {
        return reply.redirect(`${userProfileUrl(config)}?emailUpdateError=1`);
      }
      try {
        const completed = emailUpdateVerifications.complete(code, (verification) => {
          const profile = users.getProfile(verification.userId);
          if (!profile) {
            throw new UserStoreError(404, "NotFound", `User ${verification.userId} was not found`, {
              userId: verification.userId,
            });
          }
          const login = verification.action === "login-update" || looksLikeEmail(profile.login)
            ? verification.email
            : profile.login;
          users.updateUserProfile(verification.userId, {
            login,
            email: verification.email,
            emailVerified: true,
          });
        });
        if (!completed) {
          return reply.redirect(`${userProfileUrl(config)}?emailUpdateError=1`);
        }
        return reply.redirect(userProfileUrl(config));
      } catch (error) {
        if (error instanceof UserStoreError) {
          return reply.redirect(`${userProfileUrl(config)}?emailUpdateError=1`);
        }
        throw error;
      }
    });
  }

  app.put("/api/user/password", async (request, reply) => {
    const identity = await organizationIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    if (identity.method === "service-account") {
      return reply.code(403).send({ message: "Password changes are only available to user accounts" });
    }
    try {
      const body = userRequestBody(request.body);
      if (typeof body.oldPassword !== "string" || typeof body.newPassword !== "string" || !body.newPassword) {
        throw new TypeError("oldPassword and newPassword are required");
      }
      if (!await users.changeUserPassword(identity.user.id, body.oldPassword, body.newPassword)) {
        return reply.code(401).send({ message: "Invalid username or password" });
      }
      return reply.send({ message: "User password changed" });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.post<{ Params: { organizationId: string } }>("/api/user/using/:organizationId", async (request, reply) => {
    const identity = await organizationIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    if (identity.method === "service-account") {
      return reply.code(403).send({ message: "Organization switching is only available to user accounts" });
    }
    try {
      users.setUserActiveOrganization(identity.user.id, routeId(request.params.organizationId, "organizationId"));
      return reply.send({ message: "Active organization changed" });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.post<{ Params: { id: string; orgId: string } }>("/api/users/:id/using/:orgId", async (request, reply) => {
    const identity = await serverAdminIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      users.setUserActiveOrganization(
        userRouteId(users, request.params.id),
        routeId(request.params.orgId, "orgId"),
      );
      return reply.send({ message: "Active organization changed" });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.get("/api/user/auth-tokens", async (request, reply) => {
    const identity = await organizationIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    if (identity.method === "service-account") {
      return reply.send([]);
    }
    const activeSessionId = users.getSessionId(sessionToken(request, config) ?? "");
    return reply.send(users.listUserSessions(identity.user.id).map((session) => userSessionResponse(session, activeSessionId)));
  });

  app.post("/api/user/revoke-auth-token", async (request, reply) => {
    const identity = await organizationIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    if (identity.method === "service-account") {
      return reply.code(404).send({ message: "User auth token was not found" });
    }
    try {
      const body = userRequestBody(request.body);
      if (typeof body.authTokenId !== "number" || !Number.isSafeInteger(body.authTokenId) || body.authTokenId <= 0) {
        throw new TypeError("authTokenId must be a positive integer");
      }
      if (!users.revokeUserSession(identity.user.id, body.authTokenId)) {
        return reply.code(404).send({ message: `User auth token ${body.authTokenId} was not found` });
      }
      return reply.send({ message: "User auth token revoked" });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.get("/api/user/quotas", async (request, reply) => {
    const identity = await organizationIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    if (identity.method === "service-account") {
      return reply.code(403).send({ message: "User quotas are only available to user accounts" });
    }
    if (!quotas) {
      return reply.code(503).send({ message: "Quota service is unavailable" });
    }
    try {
      return reply.send(quotas.getUserQuotas(identity.user.id));
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.post<{ Body: UserRequestBody }>("/api/admin/users", async (request, reply) => {
    const identity = await serverAdminIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      quotas?.assertGlobalQuotaAvailable("user");
      const body = userRequestBody(request.body);
      if (typeof body.login !== "string" || typeof body.email !== "string" || typeof body.password !== "string") {
        throw new TypeError("login, email, and password are required");
      }
      if (body.name !== undefined && typeof body.name !== "string") {
        throw new TypeError("name must be a string");
      }
      const requestedOrgId = body.OrgId ?? body.orgId;
      if (requestedOrgId !== undefined && (typeof requestedOrgId !== "number" || !Number.isSafeInteger(requestedOrgId) || requestedOrgId <= 0)) {
        throw new TypeError("OrgId must be a positive integer");
      }
      const defaultOrganizationId = users.hasOrganization(1) ? 1 : identity.user.organizationId;
      quotas?.assertOrganizationQuotaAvailable(
        typeof requestedOrgId === "number" ? requestedOrgId : defaultOrganizationId,
        "user",
      );
      const user = await users.createUser({
        login: body.login,
        email: body.email,
        password: body.password,
        organizationId: typeof requestedOrgId === "number" ? requestedOrgId : defaultOrganizationId,
        ...(body.name !== undefined ? { name: body.name } : {}),
        role: "Viewer",
      });
      return reply.send({ id: user.id, uid: user.uid, message: "User created" });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.put<{ Params: { id: string }; Body: UserRequestBody }>("/api/admin/users/:id/password", async (request, reply) => {
    const identity = await serverAdminIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      const body = userRequestBody(request.body);
      if (typeof body.password !== "string" || !body.password) {
        throw new TypeError("password is required");
      }
      await users.setUserPassword(userRouteId(users, request.params.id), body.password);
      return reply.send({ message: "User password updated" });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.put<{ Params: { id: string }; Body: UserRequestBody }>("/api/admin/users/:id/permissions", async (request, reply) => {
    const identity = await serverAdminIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      const body = userRequestBody(request.body);
      if (typeof body.isGrafanaAdmin !== "boolean") {
        throw new TypeError("isGrafanaAdmin must be a boolean");
      }
      users.updateUserPermissions(userRouteId(users, request.params.id), body.isGrafanaAdmin);
      return reply.send({ message: "User permissions updated" });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.delete<{ Params: { id: string } }>("/api/admin/users/:id", async (request, reply) => {
    const identity = await serverAdminIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      const userId = userRouteId(users, request.params.id);
      const profile = users.getProfile(userId);
      const memberships = users.getOrganizationsForUser(userId);
      const deleteUser = () => {
        for (const membership of memberships) {
          deleteUserDashboardPreferences(
            resources,
            membership.orgId === 1 ? "default" : `org-${membership.orgId}`,
            profile?.uid ?? "",
          );
        }
        users.deleteUser(userId);
      };
      if (resources) {
        resources.withTransaction(deleteUser);
      } else {
        users.deleteUser(userId);
      }
      return reply.send({ message: "User deleted" });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>("/api/admin/users/:id/disable", async (request, reply) => {
    const identity = await serverAdminIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      users.setUserDisabled(userRouteId(users, request.params.id), true);
      return reply.send({ message: "User disabled" });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>("/api/admin/users/:id/enable", async (request, reply) => {
    const identity = await serverAdminIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      users.setUserDisabled(userRouteId(users, request.params.id), false);
      return reply.send({ message: "User enabled" });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>("/api/admin/users/:id/logout", async (request, reply) => {
    const identity = await serverAdminIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      const userId = userRouteId(users, request.params.id);
      if (userId === identity.user.id) {
        return reply.code(400).send({ message: "You cannot logout yourself" });
      }
      users.logoutUser(userId);
      return reply.send({ message: "User auth token revoked" });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.get<{ Params: { id: string } }>("/api/admin/users/:id/auth-tokens", async (request, reply) => {
    const identity = await serverAdminIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      const userId = userRouteId(users, request.params.id);
      const activeSessionId = identity.user.id === userId
        ? users.getSessionId(sessionToken(request, config) ?? "")
        : null;
      return reply.send(users.listUserSessions(userId).map((session) => userSessionResponse(session, activeSessionId)));
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.get<{ Params: { id: string } }>("/api/admin/users/:id/quotas", async (request, reply) => {
    const identity = await serverAdminIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    if (!quotas) {
      return reply.code(503).send({ message: "Quota service is unavailable" });
    }
    try {
      return reply.send(quotas.getUserQuotas(userRouteId(users, request.params.id)));
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.put<{ Params: { id: string; target: string }; Body: QuotaRequestBody }>("/api/admin/users/:id/quotas/:target", async (request, reply) => {
    const identity = await serverAdminIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    if (!quotas) {
      return reply.code(503).send({ message: "Quota service is unavailable" });
    }
    try {
      const body = quotaRequestBody(request.body);
      if (typeof body.limit !== "number" || !Number.isSafeInteger(body.limit)) {
        throw new TypeError("limit must be an integer");
      }
      quotas.updateUserQuota(userRouteId(users, request.params.id), request.params.target, body.limit);
      return reply.send({ message: "Organization quota updated" });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.post<{ Params: { id: string }; Body: UserRequestBody }>("/api/admin/users/:id/revoke-auth-token", async (request, reply) => {
    const identity = await serverAdminIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      const body = userRequestBody(request.body);
      if (typeof body.authTokenId !== "number" || !Number.isSafeInteger(body.authTokenId) || body.authTokenId <= 0) {
        throw new TypeError("authTokenId must be a positive integer");
      }
      const userId = userRouteId(users, request.params.id);
      if (!users.revokeUserSession(userId, body.authTokenId)) {
        return reply.code(404).send({ message: `User auth token ${body.authTokenId} was not found` });
      }
      return reply.send({ message: "User auth token revoked" });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });
}

async function organizationIdentity(
  request: FastifyRequest,
  reply: FastifyReply,
  authentication: AuthenticationService,
  config: GrafanaConfig,
): Promise<Awaited<ReturnType<AuthenticationService["authenticate"]>>> {
  const identity = await authentication.authenticate(
    request.headers.authorization,
    sessionToken(request, config),
  );
  if (!identity) {
    unauthorized(reply, config.auth.basicAuthEnabled);
    return null;
  }
  return identity;
}

async function organizationAdmin(
  request: FastifyRequest,
  reply: FastifyReply,
  authentication: AuthenticationService,
  config: GrafanaConfig,
) {
  const identity = await organizationIdentity(request, reply, authentication, config);
  if (!identity) {
    return null;
  }
  if (!identity.user.serverAdmin && identity.user.organizationRole !== "Admin") {
    reply.code(403).send({ message: "Access denied" });
    return null;
  }
  return identity;
}

async function serverAdminIdentity(
  request: FastifyRequest,
  reply: FastifyReply,
  authentication: AuthenticationService,
  config: GrafanaConfig,
) {
  const identity = await organizationIdentity(request, reply, authentication, config);
  if (!identity) {
    return null;
  }
  if (!identity.user.serverAdmin) {
    reply.code(403).send({ message: "A server administrator is required" });
    return null;
  }
  return identity;
}

function organizationUserResponse(user: OrganizationUser) {
  return {
    orgId: user.organizationId,
    userId: user.id,
    email: user.email,
    avatarUrl: `/avatar/${createHash("md5").update(user.email.trim().toLowerCase()).digest("hex")}`,
    login: user.login,
    role: user.organizationRole,
    ...(user.lastSeenAt ? { lastSeenAt: user.lastSeenAt } : {}),
  };
}

function organizationInviteInviter(invite: OrganizationInvite, users: UserStore) {
  const profile = invite.invitedByType === "user" ? users.getProfile(invite.invitedByUserId) : null;
  return {
    login: invite.invitedByLogin || profile?.login || "",
    email: invite.invitedByEmail || profile?.email || "",
    name: invite.invitedByName || profile?.name || "",
  };
}

function organizationUserSearchResponse(user: OrganizationUser) {
  return {
    ...organizationUserResponse(user),
    uid: user.uid,
    name: user.name,
    lastSeenAt: user.lastSeenAt,
    created: user.createdAt,
    lastSeenAtAge: lastSeenAge(user.lastSeenAt),
    isDisabled: user.disabled,
    authLabels: [],
    isExternallySynced: false,
    isProvisioned: false,
  };
}

function organizationRole(value: unknown): OrganizationRole {
  if (value !== "Admin" && value !== "Editor" && value !== "Viewer") {
    throw new TypeError("role must be Admin, Editor, or Viewer");
  }
  return value;
}

function organizationAddressInput(body: Record<string, unknown>): OrganizationAddress {
  const zipCode = body.zipcode === undefined ? body.zipCode : body.zipcode;
  const fields: Array<[keyof OrganizationAddress, unknown]> = [
    ["address1", body.address1],
    ["address2", body.address2],
    ["city", body.city],
    ["zipCode", zipCode],
    ["state", body.state],
    ["country", body.country],
  ];
  const address = {} as OrganizationAddress;
  for (const [field, value] of fields) {
    if (value !== undefined && typeof value !== "string") {
      throw new TypeError(`${field === "zipCode" ? "zipcode" : field} must be a string`);
    }
    address[field] = typeof value === "string" ? value : "";
  }
  return address;
}

function hiddenOrganizationUserIds(
  users: UserStore,
  organizationId: number,
  identity: AuthenticatedIdentity,
  config: GrafanaConfig,
): Set<number> {
  if (identity.user.serverAdmin) {
    return new Set();
  }
  const hiddenLogins = new Set((config.users?.hiddenUsers ?? []).map((login) => login.trim().toLowerCase()));
  if (hiddenLogins.size === 0) {
    return new Set();
  }
  return new Set(users.listOrganizationUsers(organizationId)
    .filter((user) => (identity.method === "service-account" || user.id !== identity.user.id) && hiddenLogins.has(user.login.trim().toLowerCase()))
    .map((user) => user.id));
}

function canAdministerOrganization(
  identity: AuthenticatedIdentity,
  users: UserStore,
  organizationId: number,
): boolean {
  if (identity.user.serverAdmin) {
    return true;
  }
  if (identity.method === "service-account") {
    return identity.user.organizationId === organizationId && identity.user.organizationRole === "Admin";
  }
  return users.getOrganizationsForUser(identity.user.id)
    .some((organization) => organization.orgId === organizationId && organization.role === "Admin");
}

function registerOrganizationRoutes(
  app: FastifyInstance,
  users: UserStore,
  authentication: AuthenticationService,
  config: GrafanaConfig,
  quotas?: LegacyQuotaService,
  invites?: OrganizationInviteStore,
  inviteEmailProvider?: OrganizationInviteEmailProvider,
  organizationUserLookupAccess?: (identity: AuthenticatedIdentity) => boolean,
): void {
  app.get("/api/org/", async (request, reply) => {
    const identity = await organizationIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    const organization = users.getOrganization(identity.user.organizationId);
    if (!organization) {
      return reply.code(404).send({ message: `Organization ${identity.user.organizationId} was not found` });
    }
    return reply.send(organization);
  });

  app.put<{ Body: Record<string, unknown> }>("/api/org/address", async (request, reply) => {
    const identity = await organizationAdmin(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      users.updateOrganizationAddress(identity.user.organizationId, organizationAddressInput(requestBody(request.body)));
      return reply.send({ message: "Address updated" });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.get("/api/org/quotas", async (request, reply) => {
    const identity = await organizationAdmin(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    if (!quotas) {
      return reply.code(503).send({ message: "Quota service is unavailable" });
    }
    try {
      return reply.send(quotas.getOrganizationQuotas(identity.user.organizationId));
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.get("/api/org/invites", async (request, reply) => {
    const identity = await organizationAdmin(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    if (!invites) {
      return reply.code(503).send({ message: "Organization invite service is unavailable" });
    }
    const organization = users.getOrganization(identity.user.organizationId);
    if (!organization) {
      return reply.code(404).send({ message: `Organization ${identity.user.organizationId} was not found` });
    }
    return reply.send(invites.listPending(identity.user.organizationId).map((invite) => {
      const inviter = organizationInviteInviter(invite, users);
      return {
        id: invite.id,
        orgId: invite.organizationId,
        name: invite.name,
        email: invite.email,
        role: invite.role,
        invitedByLogin: inviter.login,
        invitedByEmail: inviter.email,
        invitedByName: inviter.name,
        code: invite.code,
        status: invite.status,
        url: organizationInviteUrl(request, config, invite.code),
        emailSent: invite.emailSentAt !== null,
        emailSentOn: new Date(invite.emailSentAt ?? -62_135_596_800_000).toISOString(),
        createdOn: new Date(invite.createdAt).toISOString(),
      };
    }));
  });

  app.post("/api/org/invites", async (request, reply) => {
    const identity = await organizationAdmin(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    if (!invites) {
      return reply.code(503).send({ message: "Organization invite service is unavailable" });
    }
    try {
      const body = requestBody(request.body);
      if (typeof body.loginOrEmail !== "string" || !body.loginOrEmail.trim()) {
        throw new TypeError("loginOrEmail is required");
      }
      const loginOrEmail = body.loginOrEmail.trim();
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (body.name !== undefined && typeof body.name !== "string") {
        throw new TypeError("name must be a string");
      }
      if (body.sendEmail !== undefined && typeof body.sendEmail !== "boolean") {
        throw new TypeError("sendEmail must be a boolean");
      }
      const role = organizationRole(body.role);
      const sendEmail = body.sendEmail === true;
      const organization = users.getOrganization(identity.user.organizationId);
      if (!organization) {
        return reply.code(404).send({ message: `Organization ${identity.user.organizationId} was not found` });
      }
      const existing = users.getProfileByLoginOrEmail(loginOrEmail);
      if (existing) {
        if (users.hasUserInOrganization(existing.id, identity.user.organizationId)) {
          return reply.code(412).send({ message: `User ${loginOrEmail} is already added to organization` });
        }
        quotas?.assertOrganizationQuotaAvailable(identity.user.organizationId, "user");
        users.addUserToOrganization(loginOrEmail, identity.user.organizationId, role);
        if (sendEmail && looksLikeEmail(existing.email)) {
          if (!inviteEmailProvider) {
            return reply.code(412).send({ message: "SMTP is not enabled" });
          }
          try {
            await inviteEmailProvider.sendExistingUserInvitation({
              email: existing.email,
              name: existing.name || existing.login,
              organizationName: organization.name,
              invitedBy: identity.user.name || identity.user.login,
            });
          } catch {
            return reply.code(500).send({ message: "Failed to send email invited_to_org" });
          }
        }
        return reply.send({
          message: `Existing Grafana user ${existing.name || existing.login} added to org ${organization.name}`,
          userId: existing.id,
        });
      }

      if (config.auth.disableLoginForm) {
        return reply.code(400).send({ message: "Cannot invite external user when login is disabled." });
      }

      quotas?.assertOrganizationQuotaAvailable(identity.user.organizationId, "user");
      const invite = invites.create({
        organizationId: identity.user.organizationId,
        email: loginOrEmail,
        name,
        role,
        invitedByUserId: identity.method === "service-account" ? 0 : identity.user.id,
        ...(identity.method === "service-account" ? {
          invitedByType: "service-account" as const,
          invitedByName: identity.user.name,
          invitedByLogin: identity.user.login,
          invitedByEmail: identity.user.email,
        } : {}),
      }, config.users?.inviteMaxLifetimeMs ?? 24 * 60 * 60 * 1_000);
      if (sendEmail && looksLikeEmail(loginOrEmail)) {
        if (!inviteEmailProvider) {
          return reply.code(412).send({ message: "SMTP is not enabled" });
        }
        try {
          await inviteEmailProvider.sendOrganizationInvite({
            email: loginOrEmail,
            name: name || loginOrEmail,
            organizationName: organization.name,
            invitedBy: identity.user.name || identity.user.login,
            role,
            code: invite.code,
            inviteUrl: organizationInviteUrl(request, config, invite.code),
          });
          if (!invites.markEmailSent(invite.code)) {
            return reply.code(500).send({ message: "Failed to update invite with email sent info" });
          }
        } catch {
          return reply.code(500).send({ message: "Failed to send email invite" });
        }
        return reply.send({ message: `Sent invite to ${loginOrEmail}` });
      }
      return reply.send({ message: `Created invite for ${loginOrEmail}` });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  const revokeOrganizationInvite = async (
    request: FastifyRequest<{ Params: { code: string } }>,
    reply: FastifyReply,
  ) => {
    const identity = await organizationAdmin(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    if (!invites) {
      return reply.code(503).send({ message: "Organization invite service is unavailable" });
    }
    const invite = invites.getByCode(request.params.code);
    if (!invite) {
      return reply.code(404).send({ message: "Invite not found" });
    }
    if (!identity.user.serverAdmin && invite.organizationId !== identity.user.organizationId) {
      return reply.code(403).send({ message: "Access denied" });
    }
    return invites.updateStatus(invite.code, "Revoked")
      ? reply.send({ message: "Invite revoked" })
      : reply.code(404).send({ message: "Invite not found" });
  };
  app.patch<{ Params: { code: string } }>("/api/org/invites/:code/revoke", revokeOrganizationInvite);
  app.delete<{ Params: { code: string } }>("/api/org/invites/:code/revoke", revokeOrganizationInvite);

  app.put<{ Body: ServiceAccountRequestBody }>("/api/org", async (request, reply) => {
    const identity = await organizationAdmin(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      const body = requestBody(request.body);
      if (typeof body.name !== "string") {
        throw new TypeError("name is required");
      }
      users.updateOrganizationName(identity.user.organizationId, body.name);
      return reply.send({ message: "Organization updated" });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.get("/api/user/orgs", async (request, reply) => {
    const identity = await organizationIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    if (identity.method === "service-account") {
      return reply.code(304).send({ message: "Endpoint only available for users" });
    }
    return reply.send(users.getOrganizationsForUser(identity.user.id));
  });

  app.get<{ Querystring: { query?: string; limit?: string } }>("/api/org/users/lookup", async (request, reply) => {
    const identity = await organizationIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    const canLookup = organizationUserLookupAccess?.(identity) ?? (
      identity.user.serverAdmin || identity.user.organizationRole === "Admin"
    );
    if (!canLookup) {
      return reply.code(403).send({ message: "Access denied" });
    }

    const query = request.query.query?.trim().toLowerCase() ?? "";
    const requestedLimit = request.query.limit === undefined ? 0 : Number(request.query.limit);
    const limit = Number.isSafeInteger(requestedLimit) && requestedLimit > 0 ? requestedLimit : 0;
    const hiddenUserIds = hiddenOrganizationUserIds(users, identity.user.organizationId, identity, config);
    const matchingUsers = users.listOrganizationUsers(identity.user.organizationId).filter((user) =>
      !hiddenUserIds.has(user.id) &&
      (!query || [user.name, user.login, user.email].some((value) => value.toLowerCase().includes(query)))
    );
    return reply.send((limit > 0 ? matchingUsers.slice(0, limit) : matchingUsers).map((user) => ({
      uid: user.uid,
      userId: user.id,
      login: user.login,
      avatarUrl: `/avatar/${createHash("md5").update(user.email.trim().toLowerCase()).digest("hex")}`,
    })));
  });

  app.get<{
    Querystring: { query?: string; limit?: string; userId?: string; userUid?: string };
  }>("/api/org/users", async (request, reply) => {
    const identity = await organizationAdmin(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      let userId: number | null = null;
      if (request.query.userId) {
        const parsedUserId = Number(request.query.userId);
        if (!/^[1-9]\d*$/.test(request.query.userId) || !Number.isSafeInteger(parsedUserId)) {
          return reply.code(400).send({ message: "userId is invalid" });
        }
        userId = parsedUserId;
      }
      const userUid = request.query.userUid ?? "";
      if (userUid && userId !== null) {
        return reply.code(400).send({ message: "Provide either userUid or userId" });
      }
      const parsedLimit = request.query.limit === undefined ? 0 : Number(request.query.limit);
      const limit = Number.isSafeInteger(parsedLimit) ? parsedLimit : 0;
      const query = request.query.query?.trim().toLowerCase() ?? "";
      const hiddenUserIds = hiddenOrganizationUserIds(users, identity.user.organizationId, identity, config);
      const matchingUsers = users.listOrganizationUsers(identity.user.organizationId)
        .filter((user) => !hiddenUserIds.has(user.id))
        .filter((user) => userId === null || user.id === userId)
        .filter((user) => !userUid || user.uid === userUid)
        .filter((user) => !query || [user.name, user.login, user.email].some((value) => value.toLowerCase().includes(query)));
      return reply.send((limit > 0 ? matchingUsers.slice(0, limit) : matchingUsers).map(organizationUserSearchResponse));
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.get<{ Querystring: { perpage?: string; page?: string; query?: string; sort?: string } }>("/api/org/users/search", async (request, reply) => {
    const identity = await organizationAdmin(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      const result = users.searchOrganizationUsers(identity.user.organizationId, {
        perPage: queryInteger(request.query.perpage, 1_000, "perpage"),
        page: queryInteger(request.query.page, 1, "page"),
        ...(request.query.query !== undefined ? { query: request.query.query } : {}),
        ...(request.query.sort !== undefined ? { sort: request.query.sort } : {}),
        excludedUserIds: hiddenOrganizationUserIds(users, identity.user.organizationId, identity, config),
      });
      return reply.send({
        totalCount: result.totalCount,
        orgUsers: result.orgUsers.map(organizationUserSearchResponse),
        page: result.page,
        perPage: result.perPage,
      });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.post<{ Body: ServiceAccountRequestBody }>("/api/org/users", async (request, reply) => {
    const identity = await organizationAdmin(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      const body = requestBody(request.body);
      if (typeof body.loginOrEmail !== "string") {
        throw new TypeError("loginOrEmail is required");
      }
      const profile = users.getProfileByLoginOrEmail(body.loginOrEmail);
      if (profile && !users.hasUserInOrganization(profile.id, identity.user.organizationId)) {
        quotas?.assertOrganizationQuotaAvailable(identity.user.organizationId, "user");
      }
      const userId = users.addUserToOrganization(
        body.loginOrEmail,
        identity.user.organizationId,
        organizationRole(body.role),
      );
      return reply.send({ message: "User added to organization", userId });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.patch<{ Params: { userId: string }; Body: ServiceAccountRequestBody }>("/api/org/users/:userId", async (request, reply) => {
    const identity = await organizationAdmin(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      users.updateOrganizationUserRole(
        routeId(request.params.userId, "userId"),
        identity.user.organizationId,
        organizationRole(requestBody(request.body).role),
      );
      return reply.send({ message: "Organization user updated" });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.delete<{ Params: { userId: string } }>("/api/org/users/:userId", async (request, reply) => {
    const identity = await organizationAdmin(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      users.removeUserFromOrganization(
        routeId(request.params.userId, "userId"),
        identity.user.organizationId,
      );
      return reply.send({ message: "User removed from organization" });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });
}

function registerAdminOrganizationRoutes(
  app: FastifyInstance,
  users: UserStore,
  authentication: AuthenticationService,
  config: GrafanaConfig,
  resources?: ResourceStore,
  quotas?: LegacyQuotaService,
): void {
  app.get<{ Querystring: { perpage?: string; page?: string; query?: string } }>("/api/orgs", async (request, reply) => {
    const identity = await serverAdminIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      const result = users.listOrganizations({
        perPage: queryInteger(request.query.perpage, 1_000, "perpage"),
        page: queryInteger(request.query.page, 0, "page"),
        ...(request.query.query !== undefined ? { query: request.query.query } : {}),
      });
      return reply.send(result.organizations);
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.post<{ Body: ServiceAccountRequestBody }>("/api/orgs", async (request, reply) => {
    const identity = await serverAdminIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    if (!config.security.allowOrganizationCreation) {
      return reply.code(403).send({ message: "Organization creation is disabled" });
    }
    try {
      const body = requestBody(request.body);
      if (typeof body.name !== "string") {
        throw new TypeError("name is required");
      }
      quotas?.assertGlobalQuotaAvailable("org");
      quotas?.assertUserQuotaAvailable(identity.user.id, "org");
      const organization = users.createOrganization(body.name, identity.user.id);
      return reply.send({ orgId: organization.id, message: "Organization created" });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.get<{ Params: { orgId: string } }>("/api/orgs/:orgId", async (request, reply) => {
    const identity = await serverAdminIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      const orgId = routeId(request.params.orgId, "orgId");
      const organization = users.getOrganization(orgId);
      return organization
        ? reply.send(organization)
        : reply.code(404).send({ message: `Organization ${orgId} was not found` });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.get<{ Params: { orgId: string } }>("/api/orgs/:orgId/quotas", async (request, reply) => {
    const identity = await organizationIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    if (!quotas) {
      return reply.code(503).send({ message: "Quota service is unavailable" });
    }
    try {
      const orgId = routeId(request.params.orgId, "orgId");
      if (!canAdministerOrganization(identity, users, orgId)) {
        return reply.code(403).send({ message: "Access denied" });
      }
      return reply.send(quotas.getOrganizationQuotas(orgId));
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.put<{ Params: { orgId: string; target: string }; Body: QuotaRequestBody }>("/api/orgs/:orgId/quotas/:target", async (request, reply) => {
    const identity = await organizationIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    if (!quotas) {
      return reply.code(503).send({ message: "Quota service is unavailable" });
    }
    try {
      const orgId = routeId(request.params.orgId, "orgId");
      if (!canAdministerOrganization(identity, users, orgId)) {
        return reply.code(403).send({ message: "Access denied" });
      }
      const body = quotaRequestBody(request.body);
      if (typeof body.limit !== "number" || !Number.isSafeInteger(body.limit)) {
        throw new TypeError("limit must be an integer");
      }
      quotas.updateOrganizationQuota(orgId, request.params.target, body.limit);
      return reply.send({ message: "Organization quota updated" });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.put<{ Params: { orgId: string }; Body: Record<string, unknown> }>("/api/orgs/:orgId/address", async (request, reply) => {
    const identity = await organizationIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      const orgId = routeId(request.params.orgId, "orgId");
      if (!canAdministerOrganization(identity, users, orgId)) {
        return reply.code(403).send({ message: "Access denied" });
      }
      users.updateOrganizationAddress(orgId, organizationAddressInput(requestBody(request.body)));
      return reply.send({ message: "Address updated" });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.get<{ Params: { orgName: string } }>("/api/orgs/name/:orgName", async (request, reply) => {
    const identity = await serverAdminIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    const organization = users.getOrganizationByName(request.params.orgName);
    return organization
      ? reply.send(organization)
      : reply.code(404).send({ message: `Organization ${request.params.orgName} was not found` });
  });

  app.put<{ Params: { orgId: string }; Body: ServiceAccountRequestBody }>("/api/orgs/:orgId", async (request, reply) => {
    const identity = await serverAdminIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      const orgId = routeId(request.params.orgId, "orgId");
      const body = requestBody(request.body);
      if (typeof body.name !== "string") {
        throw new TypeError("name is required");
      }
      users.updateOrganizationName(orgId, body.name);
      return reply.send({ message: "Organization updated" });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.delete<{ Params: { orgId: string } }>("/api/orgs/:orgId", async (request, reply) => {
    const identity = await serverAdminIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      const orgId = routeId(request.params.orgId, "orgId");
      if (orgId === identity.user.organizationId) {
        return reply.code(400).send({ message: "Cannot delete your active organization" });
      }
      const namespace = orgId === 1 ? "default" : `org-${orgId}`;
      users.deleteOrganization(orgId, resources ? () => resources.deleteNamespace(namespace) : undefined);
      return reply.send({ message: "Organization deleted" });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.get<{ Params: { orgId: string } }>("/api/orgs/:orgId/users", async (request, reply) => {
    const identity = await organizationIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      const organizationId = routeId(request.params.orgId, "orgId");
      if (!canAdministerOrganization(identity, users, organizationId)) {
        return reply.code(403).send({ message: "Access denied" });
      }
      const hiddenUserIds = hiddenOrganizationUserIds(users, organizationId, identity, config);
      return reply.send(users.listOrganizationUsers(organizationId)
        .filter((user) => !hiddenUserIds.has(user.id))
        .map(organizationUserSearchResponse));
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.get<{
    Params: { orgId: string };
    Querystring: { perpage?: string; page?: string; query?: string; sort?: string };
  }>("/api/orgs/:orgId/users/search", async (request, reply) => {
    const identity = await organizationIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      const organizationId = routeId(request.params.orgId, "orgId");
      if (!canAdministerOrganization(identity, users, organizationId)) {
        return reply.code(403).send({ message: "Access denied" });
      }
      const result = users.searchOrganizationUsers(organizationId, {
        perPage: queryInteger(request.query.perpage, 1_000, "perpage"),
        page: queryInteger(request.query.page, 1, "page"),
        ...(request.query.query !== undefined ? { query: request.query.query } : {}),
        ...(request.query.sort !== undefined ? { sort: request.query.sort } : {}),
        excludedUserIds: hiddenOrganizationUserIds(users, organizationId, identity, config),
      });
      return reply.send({
        totalCount: result.totalCount,
        orgUsers: result.orgUsers.map(organizationUserSearchResponse),
        page: result.page,
        perPage: result.perPage,
      });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.post<{ Params: { orgId: string }; Body: ServiceAccountRequestBody }>("/api/orgs/:orgId/users", async (request, reply) => {
    const identity = await organizationIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      const orgId = routeId(request.params.orgId, "orgId");
      if (!canAdministerOrganization(identity, users, orgId)) {
        return reply.code(403).send({ message: "Access denied" });
      }
      const body = requestBody(request.body);
      if (typeof body.loginOrEmail !== "string") {
        throw new TypeError("loginOrEmail is required");
      }
      const profile = users.getProfileByLoginOrEmail(body.loginOrEmail);
      if (profile && !users.hasUserInOrganization(profile.id, orgId)) {
        quotas?.assertOrganizationQuotaAvailable(orgId, "user");
      }
      const userId = users.addUserToOrganization(body.loginOrEmail, orgId, organizationRole(body.role));
      return reply.send({ message: "User added to organization", userId });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.patch<{ Params: { orgId: string; userId: string }; Body: ServiceAccountRequestBody }>("/api/orgs/:orgId/users/:userId", async (request, reply) => {
    const identity = await organizationIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      const organizationId = routeId(request.params.orgId, "orgId");
      if (!canAdministerOrganization(identity, users, organizationId)) {
        return reply.code(403).send({ message: "Access denied" });
      }
      users.updateOrganizationUserRole(
        userRouteId(users, request.params.userId, "userId"),
        organizationId,
        organizationRole(requestBody(request.body).role),
      );
      return reply.send({ message: "Organization user updated" });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.delete<{ Params: { orgId: string; userId: string } }>("/api/orgs/:orgId/users/:userId", async (request, reply) => {
    const identity = await organizationIdentity(request, reply, authentication, config);
    if (!identity) {
      return reply;
    }
    try {
      const userId = userRouteId(users, request.params.userId, "userId");
      const organizationId = routeId(request.params.orgId, "orgId");
      if (!canAdministerOrganization(identity, users, organizationId)) {
        return reply.code(403).send({ message: "Access denied" });
      }
      const profile = users.getProfile(userId);
      const removeUser = () => {
        users.removeUserFromOrganization(userId, organizationId);
        deleteUserDashboardPreferences(
          resources,
          organizationId === 1 ? "default" : `org-${organizationId}`,
          profile?.uid ?? "",
        );
      };
      if (resources) {
        resources.withTransaction(removeUser);
      } else {
        users.removeUserFromOrganization(userId, organizationId);
      }
      return reply.send({ message: "User removed from organization" });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });
}

async function serviceAccountAccess(
  request: FastifyRequest,
  reply: FastifyReply,
  authentication: AuthenticationService,
  users: UserStore,
  config: GrafanaConfig,
): Promise<{ organizationId: number } | null> {
  const identity = await authentication.authenticate(
    request.headers.authorization,
    sessionToken(request, config),
  );
  if (!identity) {
    unauthorized(reply, config.auth.basicAuthEnabled);
    return null;
  }
  if (!identity.user.serverAdmin && identity.user.organizationRole !== "Admin") {
    reply.code(403).send({ message: "Access denied" });
    return null;
  }

  const requestedOrg = request.headers["x-grafana-org-id"];
  let organizationId = identity.user.organizationId;
  if (requestedOrg !== undefined) {
    if (typeof requestedOrg !== "string" || !/^[1-9][0-9]*$/.test(requestedOrg)) {
      reply.code(400).send({ message: "X-Grafana-Org-Id must be a positive organization ID" });
      return null;
    }
    organizationId = Number(requestedOrg);
    if (!Number.isSafeInteger(organizationId) || !users.hasOrganization(organizationId)) {
      reply.code(404).send({ message: `Organization ${requestedOrg} was not found` });
      return null;
    }
    if (organizationId !== identity.user.organizationId && !identity.user.serverAdmin) {
      reply.code(403).send({ message: "Access denied" });
      return null;
    }
  }
  return { organizationId };
}

function routeId(value: string | undefined, field: string): number {
  if (!value || !/^[1-9][0-9]*$/.test(value)) {
    throw new ServiceAccountStoreError(400, "BadRequest", `${field} must be a positive integer`, { field });
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new ServiceAccountStoreError(400, "BadRequest", `${field} must be a safe integer`, { field });
  }
  return parsed;
}

function requestBody<T extends object = ServiceAccountRequestBody>(value: unknown): T {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("The request body must be an object");
  }
  return value as T;
}

function quotaRequestBody(value: unknown): QuotaRequestBody {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("The request body must be an object");
  }
  return value as QuotaRequestBody;
}

function queryInteger(value: unknown, fallback: number, field: string): number {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "string" || !/^-?\d+$/.test(value)) {
    throw new ServiceAccountStoreError(400, "BadRequest", `${field} must be an integer`, { field });
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new ServiceAccountStoreError(400, "BadRequest", `${field} must be a safe integer`, { field });
  }
  return parsed;
}

function registerServiceAccountRoutes(
  app: FastifyInstance,
  users: UserStore,
  serviceAccounts: ServiceAccountStore,
  authentication: AuthenticationService,
  config: GrafanaConfig,
): void {
  app.get<{ Querystring: { perpage?: string; page?: string; query?: string } }>("/api/serviceaccounts/search", async (request, reply) => {
    const access = await serviceAccountAccess(request, reply, authentication, users, config);
    if (!access) {
      return reply;
    }
    try {
      const result = serviceAccounts.list(access.organizationId, {
        perPage: queryInteger(request.query.perpage, 1_000, "perpage"),
        page: queryInteger(request.query.page, 1, "page"),
        ...(request.query.query !== undefined ? { query: request.query.query } : {}),
      });
      return reply.send({
        totalCount: result.totalCount,
        serviceAccounts: result.serviceAccounts.map((account) => serviceAccountResponse(account, true)),
        page: result.page,
        perPage: result.perPage,
      });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.post<{ Body: ServiceAccountRequestBody }>("/api/serviceaccounts", async (request, reply) => {
    const access = await serviceAccountAccess(request, reply, authentication, users, config);
    if (!access) {
      return reply;
    }
    try {
      const body = requestBody(request.body);
      if (typeof body.name !== "string") {
        throw new TypeError("name is required");
      }
      const role = body.role ?? "Viewer";
      if (role !== "Admin" && role !== "Editor" && role !== "Viewer") {
        throw new TypeError("role must be Admin, Editor, or Viewer");
      }
      if (body.isDisabled !== undefined && typeof body.isDisabled !== "boolean") {
        throw new TypeError("isDisabled must be a boolean");
      }
      const account = serviceAccounts.create(access.organizationId, body.name, role, body.isDisabled ?? false);
      return reply.code(201).send(serviceAccountResponse(account));
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.get<{ Params: { id: string } }>("/api/serviceaccounts/:id", async (request, reply) => {
    const access = await serviceAccountAccess(request, reply, authentication, users, config);
    if (!access) {
      return reply;
    }
    try {
      const id = routeId(request.params.id, "id");
      const account = serviceAccounts.getById(id, access.organizationId);
      if (!account) {
        return reply.code(404).send({ message: `Service account ${id} was not found` });
      }
      return reply.send(serviceAccountResponse(account));
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.patch<{ Params: { id: string }; Body: ServiceAccountRequestBody }>("/api/serviceaccounts/:id", async (request, reply) => {
    const access = await serviceAccountAccess(request, reply, authentication, users, config);
    if (!access) {
      return reply;
    }
    try {
      const id = routeId(request.params.id, "id");
      const body = requestBody(request.body);
      if (body.name !== undefined && typeof body.name !== "string") {
        throw new TypeError("name must be a string");
      }
      if (body.role !== undefined && body.role !== "Admin" && body.role !== "Editor" && body.role !== "Viewer") {
        throw new TypeError("role must be Admin, Editor, or Viewer");
      }
      if (body.isDisabled !== undefined && typeof body.isDisabled !== "boolean") {
        throw new TypeError("isDisabled must be a boolean");
      }
      const account = serviceAccounts.update(id, access.organizationId, {
        ...(body.name !== undefined ? { name: body.name as string } : {}),
        ...(body.role !== undefined ? { role: body.role as "Admin" | "Editor" | "Viewer" } : {}),
        ...(body.isDisabled !== undefined ? { disabled: body.isDisabled } : {}),
      });
      return reply.send(serviceAccountResponse(account));
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.delete<{ Params: { id: string } }>("/api/serviceaccounts/:id", async (request, reply) => {
    const access = await serviceAccountAccess(request, reply, authentication, users, config);
    if (!access) {
      return reply;
    }
    try {
      const id = routeId(request.params.id, "id");
      if (!serviceAccounts.delete(id, access.organizationId)) {
        return reply.code(404).send({ message: `Service account ${id} was not found` });
      }
      return reply.send({ message: "Service account deleted" });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.get<{ Params: { id: string } }>("/api/serviceaccounts/:id/tokens", async (request, reply) => {
    const access = await serviceAccountAccess(request, reply, authentication, users, config);
    if (!access) {
      return reply;
    }
    try {
      const id = routeId(request.params.id, "id");
      const tokens = serviceAccounts.listTokens(id, access.organizationId);
      return reply.send(tokens.map((token) => ({
        id: token.id,
        name: token.name,
        role: token.role,
        created: token.createdAt,
        expiration: token.expiration,
        secondsUntilExpiration: token.secondsUntilExpiration,
        hasExpired: token.hasExpired,
      })));
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.post<{ Params: { id: string }; Body: ServiceAccountRequestBody }>("/api/serviceaccounts/:id/tokens", async (request, reply) => {
    const access = await serviceAccountAccess(request, reply, authentication, users, config);
    if (!access) {
      return reply;
    }
    try {
      const id = routeId(request.params.id, "id");
      const body = requestBody(request.body);
      if (typeof body.name !== "string") {
        throw new TypeError("name is required");
      }
      const secondsToLive = body.secondsToLive ?? 0;
      if (typeof secondsToLive !== "number" || !Number.isSafeInteger(secondsToLive) || secondsToLive < 0) {
        throw new TypeError("secondsToLive must be a non-negative integer");
      }
      return reply.send(serviceAccounts.createToken(id, access.organizationId, body.name, secondsToLive));
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });

  app.delete<{ Params: { id: string; tokenId: string } }>("/api/serviceaccounts/:id/tokens/:tokenId", async (request, reply) => {
    const access = await serviceAccountAccess(request, reply, authentication, users, config);
    if (!access) {
      return reply;
    }
    try {
      const id = routeId(request.params.id, "id");
      const tokenId = routeId(request.params.tokenId, "tokenId");
      if (!serviceAccounts.deleteToken(id, access.organizationId, tokenId)) {
        return reply.code(404).send({ message: `Service account token ${tokenId} was not found` });
      }
      return reply.send({ message: "API key deleted" });
    } catch (error) {
      return serviceAccountError(reply, error);
    }
  });
}
