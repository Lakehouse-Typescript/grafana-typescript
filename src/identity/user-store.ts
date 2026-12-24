import { createHash, randomBytes, randomUUID } from "node:crypto";

import type { SqliteDatabase } from "../database/sqlite-database.js";
import { CredentialVerifier, type VerifyCredentialsOptions } from "./credential-verifier.js";
import { UserStoreError } from '../error-definitions.js';


export type OrganizationRole = "Admin" | "Editor" | "Viewer";

export interface InitialAdminOptions {
  disableInitialAdminCreation: boolean;
  adminUser: string;
  adminPassword: string;
  adminEmail: string;
}

export interface CreateUserOptions {
  login: string;
  email: string;
  password: string;
  organizationId: number;
  name?: string;
  role?: OrganizationRole;
  serverAdmin?: boolean;
  emailVerified?: boolean;
}

export interface UserIdentity {
  id: number;
  uid: string;
  login: string;
  email: string;
  name: string;
  organizationId: number;
  organizationRole: OrganizationRole;
  serverAdmin: boolean;
  disabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UserProfile extends UserIdentity {
  theme: string;
  lastSeenAt: string | null;
}

export interface UserSearchPage {
  users: UserProfile[];
  totalCount: number;
  page: number;
  perPage: number;
}

export interface OrganizationUserSearchPage {
  orgUsers: OrganizationUser[];
  totalCount: number;
  page: number;
  perPage: number;
}

export interface UserSession {
  id: number;
  createdAt: string;
  seenAt: string;
  expiresAt: string;
  clientIp: string;
  userAgent: string;
}

export interface RotatedUserSession {
  token: string;
  expiresAt: number;
}

export interface UserOrganization {
  orgId: number;
  name: string;
  role: OrganizationRole;
}

export interface OrganizationAddress {
  address1: string;
  address2: string;
  city: string;
  zipCode: string;
  state: string;
  country: string;
}

export interface OrganizationDetails {
  id: number;
  name: string;
  address: OrganizationAddress;
}

export interface OrganizationUser extends UserIdentity {
  lastSeenAt: string | null;
}

interface StoredUserRow {
  id: number;
  uid: string;
  login: string;
  email: string;
  name: string | null;
  password_hash: string;
  organization_id: number;
  organization_role: OrganizationRole;
  server_admin: number;
  disabled: number;
  created_at: string;
  updated_at: string;
  theme: string;
  last_seen_at: number | null;
  email_verified: number;
}

interface StoredOrganizationRow {
  id: number;
  name: string;
  address1: string;
  address2: string;
  city: string;
  zip_code: string;
  state: string;
  country: string;
}

interface StoredOrganizationListRow {
  id: number;
  name: string;
}

interface StoredOrganizationUserRow extends StoredUserRow {
  last_seen_at: number | null;
}

interface StoredSessionRow {
  id: number;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
  client_ip: string;
  user_agent: string;
}

function validOrganizationRole(role: unknown): role is OrganizationRole {
  return role === "Admin" || role === "Editor" || role === "Viewer";
}

function userSortOrder(sort: string | undefined): string {
  if (!sort?.trim()) {
    return "u.login COLLATE NOCASE ASC, u.email COLLATE NOCASE ASC";
  }
  const fields = new Map([
    ["login-asc", "u.login COLLATE NOCASE ASC"],
    ["login-desc", "u.login COLLATE NOCASE DESC"],
    ["email-asc", "u.email COLLATE NOCASE ASC"],
    ["email-desc", "u.email COLLATE NOCASE DESC"],
    ["name-asc", "u.name COLLATE NOCASE ASC"],
    ["name-desc", "u.name COLLATE NOCASE DESC"],
    ["lastSeenAtAge-asc", "u.last_seen_at DESC"],
    ["lastSeenAtAge-desc", "u.last_seen_at ASC"],
  ]);
  return sort.split(",").map((entry) => {
    const order = fields.get(entry.trim());
    if (!order) {
      throw new UserStoreError(400, "BadRequest", "sort contains an unsupported option", { sort });
    }
    return order;
  }).join(", ");
}

function organizationUserSortOptions(sort: string | undefined): string[] {
  const options = sort?.trim() ? sort.split(",").map((entry) => entry.trim()) : [];
  const fields = new Set([
    "login-asc",
    "login-desc",
    "email-asc",
    "email-desc",
    "name-asc",
    "name-desc",
    "lastSeenAtAge-asc",
    "lastSeenAtAge-desc",
  ]);
  if (options.some((option) => !fields.has(option))) {
    throw new UserStoreError(400, "BadRequest", "sort contains an unsupported option", { sort });
  }
  return options;
}

function compareOrganizationUsers(left: OrganizationUser, right: OrganizationUser, options: string[]): number {
  for (const option of options) {
    if (option.startsWith("lastSeenAtAge-")) {
      const direction = option.endsWith("-asc") ? 1 : -1;
      const leftSeenAt = left.lastSeenAt === null ? null : Date.parse(left.lastSeenAt);
      const rightSeenAt = right.lastSeenAt === null ? null : Date.parse(right.lastSeenAt);
      if (leftSeenAt === null || rightSeenAt === null) {
        if (leftSeenAt !== rightSeenAt) {
          return leftSeenAt === null ? direction : -direction;
        }
        continue;
      }
      const comparison = direction === 1 ? rightSeenAt - leftSeenAt : leftSeenAt - rightSeenAt;
      if (comparison !== 0) {
        return comparison;
      }
      continue;
    }

    const [field, order] = option.split("-") as ["login" | "email" | "name", "asc" | "desc"];
    const direction = order === "asc" ? 1 : -1;
    const comparison = left[field].localeCompare(right[field], undefined, { sensitivity: "base" });
    if (comparison !== 0) {
      return comparison * direction;
    }
  }
  return left.login.localeCompare(right.login, undefined, { sensitivity: "base" }) ||
    left.email.localeCompare(right.email, undefined, { sensitivity: "base" });
}

function cleanOrganizationName(name: string): string {
  const value = name.trim();
  if (!value || value.length > 190) {
    throw new UserStoreError(400, "BadRequest", "Organization name must contain between 1 and 190 characters");
  }
  return value;
}

const coreSchema = `
  CREATE TABLE grafana_org (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL COLLATE NOCASE UNIQUE,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE grafana_user (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uid TEXT NOT NULL UNIQUE,
    login TEXT NOT NULL COLLATE NOCASE UNIQUE,
    email TEXT NOT NULL COLLATE NOCASE UNIQUE,
    name TEXT NOT NULL DEFAULT '',
    password_hash TEXT NOT NULL,
    server_admin INTEGER NOT NULL DEFAULT 0 CHECK (server_admin IN (0, 1)),
    disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE grafana_org_user (
    organization_id INTEGER NOT NULL REFERENCES grafana_org(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES grafana_user(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('Admin', 'Editor', 'Viewer')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (organization_id, user_id)
  );

  CREATE INDEX grafana_org_user_user_id_idx ON grafana_org_user(user_id);
`;

const sessionSchema = `
  CREATE TABLE grafana_session (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES grafana_user(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE INDEX grafana_session_user_id_idx ON grafana_session(user_id);
`;

const userProfileSchema = `
  ALTER TABLE grafana_user ADD COLUMN last_seen_at INTEGER;
  ALTER TABLE grafana_user ADD COLUMN theme TEXT NOT NULL DEFAULT 'light';
  ALTER TABLE grafana_user ADD COLUMN active_organization_id INTEGER;
  UPDATE grafana_user
    SET active_organization_id = (
      SELECT MIN(organization_id) FROM grafana_org_user WHERE user_id = grafana_user.id
    );
  CREATE INDEX grafana_user_last_seen_at_idx ON grafana_user(last_seen_at);
`;

const userSessionSchema = `
  CREATE TABLE grafana_session_next (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    token_hash TEXT NOT NULL UNIQUE,
    user_id INTEGER NOT NULL REFERENCES grafana_user(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    client_ip TEXT NOT NULL DEFAULT '',
    user_agent TEXT NOT NULL DEFAULT ''
  );

  INSERT INTO grafana_session_next (token_hash, user_id, created_at, last_seen_at, expires_at)
    SELECT token_hash, user_id, created_at, last_seen_at, expires_at
    FROM grafana_session ORDER BY rowid;
  DROP TABLE grafana_session;
  ALTER TABLE grafana_session_next RENAME TO grafana_session;
  CREATE INDEX grafana_session_user_id_idx ON grafana_session(user_id);
`;

const legacyQuotaSchema = `
  CREATE TABLE grafana_legacy_quota (
    scope TEXT NOT NULL CHECK (scope IN ('org', 'user')),
    scope_id INTEGER NOT NULL CHECK (scope_id > 0),
    target TEXT NOT NULL,
    quota_limit INTEGER NOT NULL CHECK (quota_limit >= -1),
    updated_at TEXT NOT NULL,
    PRIMARY KEY (scope, scope_id, target)
  );
`;

const userEmailVerificationSchema = `
  ALTER TABLE grafana_user
    ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1));
`;

const organizationAddressSchema = `
  ALTER TABLE grafana_org ADD COLUMN address1 TEXT NOT NULL DEFAULT '';
  ALTER TABLE grafana_org ADD COLUMN address2 TEXT NOT NULL DEFAULT '';
  ALTER TABLE grafana_org ADD COLUMN city TEXT NOT NULL DEFAULT '';
  ALTER TABLE grafana_org ADD COLUMN zip_code TEXT NOT NULL DEFAULT '';
  ALTER TABLE grafana_org ADD COLUMN state TEXT NOT NULL DEFAULT '';
  ALTER TABLE grafana_org ADD COLUMN country TEXT NOT NULL DEFAULT '';
`;

const userSelect = `
  SELECT
    u.id,
    u.uid,
    u.login,
    u.email,
    u.name,
    u.password_hash,
    ou.organization_id,
    ou.role AS organization_role,
    u.server_admin,
    u.disabled,
    u.created_at,
    u.updated_at,
    u.theme,
    u.last_seen_at,
    u.email_verified
  FROM grafana_user AS u
  JOIN grafana_org_user AS ou ON ou.user_id = u.id
    AND ou.organization_id = COALESCE(
      u.active_organization_id,
      (SELECT MIN(first_org.organization_id) FROM grafana_org_user AS first_org WHERE first_org.user_id = u.id)
    )
`;

export class UserStore {
  private readonly credentials = new CredentialVerifier();

  constructor(private readonly database: SqliteDatabase) {
    this.applyMigrations();
  }

  async ensureInitialAdmin(options: InitialAdminOptions): Promise<void> {
    const userCount = this.database.get<{ count: number }>("SELECT COUNT(*) AS count FROM grafana_user")?.count ?? 0;
    if (userCount > 0 || options.disableInitialAdminCreation) {
      return;
    }

    if (!options.adminUser.trim() || !options.adminEmail.trim() || !options.adminPassword) {
      throw new Error("Initial administrator login, email, and password must be set");
    }

    const now = new Date().toISOString();
    const organization = this.database.get<{ id: number }>(
      "SELECT id FROM grafana_org WHERE name = ? COLLATE NOCASE",
      "Main Org.",
    );
    const organizationId = organization?.id ?? Number(
      this.database.run(
        "INSERT INTO grafana_org (name, created_at, updated_at) VALUES (?, ?, ?)",
        "Main Org.",
        now,
        now,
      ).lastInsertRowid,
    );

    await this.createUser({
      login: options.adminUser,
      email: options.adminEmail,
      password: options.adminPassword,
      organizationId,
      role: "Admin",
      serverAdmin: true,
    });
  }

  async createUser(options: CreateUserOptions): Promise<UserIdentity> {
    const login = options.login.trim();
    const email = options.email.trim();
    if (!login || !email || !options.password) {
      throw new UserStoreError(400, "BadRequest", "User login, email, and password must be set");
    }
    if (!this.hasOrganization(options.organizationId)) {
      throw new UserStoreError(400, "BadRequest", `Organization ${options.organizationId} was not found`, {
        orgId: options.organizationId,
      });
    }

    const passwordHash = await this.credentials.hash(options.password);
    const now = new Date().toISOString();
    const uid = `u${randomUUID().replaceAll("-", "")}`;
    const role = options.role ?? "Viewer";
    let result: number;
    try {
      result = this.database.transaction(() => {
        const userResult = this.database.run(
          `INSERT INTO grafana_user
            (uid, login, email, name, password_hash, server_admin, active_organization_id, created_at, updated_at, email_verified)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          uid,
          login,
          email,
          options.name ?? "",
          passwordHash,
          options.serverAdmin ? 1 : 0,
          options.organizationId,
          now,
          now,
          options.emailVerified ? 1 : 0,
        );
        const userId = Number(userResult.lastInsertRowid);
        this.database.run(
          `INSERT INTO grafana_org_user (organization_id, user_id, role, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?)`,
          options.organizationId,
          userId,
          role,
          now,
          now,
        );
        return userId;
      });
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        throw new UserStoreError(412, "PreconditionFailed", `User with email '${email}' or username '${login}' already exists`, {
          login,
          email,
        });
      }
      throw error;
    }

    const created = this.getById(result);
    if (!created) {
      throw new Error("Created user could not be read from the database");
    }
    return created;
  }

  async createUserInNewOrganization(
    options: Omit<CreateUserOptions, "organizationId" | "role"> & { organizationName: string },
  ): Promise<UserIdentity> {
    const login = options.login.trim();
    const email = options.email.trim();
    if (!login || !email || !options.password) {
      throw new UserStoreError(400, "BadRequest", "User login, email, and password must be set");
    }
    const organizationName = cleanOrganizationName(options.organizationName);
    const passwordHash = await this.credentials.hash(options.password);
    const now = new Date().toISOString();
    const uid = `u${randomUUID().replaceAll("-", "")}`;
    let userId: number;
    try {
      userId = this.database.transaction(() => {
        const organization = this.database.run(
          "INSERT INTO grafana_org (name, created_at, updated_at) VALUES (?, ?, ?)",
          organizationName,
          now,
          now,
        );
        const organizationId = Number(organization.lastInsertRowid);
        const user = this.database.run(
          `INSERT INTO grafana_user
            (uid, login, email, name, password_hash, server_admin, active_organization_id, created_at, updated_at, email_verified)
            VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
          uid,
          login,
          email,
          options.name ?? "",
          passwordHash,
          organizationId,
          now,
          now,
          options.emailVerified ? 1 : 0,
        );
        const id = Number(user.lastInsertRowid);
        this.database.run(
          `INSERT INTO grafana_org_user (organization_id, user_id, role, created_at, updated_at)
            VALUES (?, ?, 'Admin', ?, ?)`,
          organizationId,
          id,
          now,
          now,
        );
        return id;
      });
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        if (error.message.includes("grafana_org.name")) {
          throw new UserStoreError(409, "Conflict", `An organization named ${organizationName} already exists`, {
            name: organizationName,
          });
        }
        throw new UserStoreError(412, "PreconditionFailed", `User with email '${email}' or username '${login}' already exists`, {
          login,
          email,
        });
      }
      throw error;
    }

    const created = this.getById(userId);
    if (!created) {
      throw new Error("Created user could not be read from the database");
    }
    return created;
  }

  /** Checks a password for a login name or email address. */
  async authenticate(
    loginOrEmail: string,
    password: string,
    options: VerifyCredentialsOptions = {},
  ): Promise<UserIdentity | null> {
    const candidate = this.findByLoginOrEmail(loginOrEmail);
    const usable = candidate !== null && !candidate.disabled;
    if (!await this.credentials.verify(
      candidate?.login ?? loginOrEmail,
      password,
      usable ? candidate.password_hash : null,
      options,
    )) {
      return null;
    }

    // The account can change while its password is being checked.
    const row = this.findByLoginOrEmail(loginOrEmail);
    if (!row || row.disabled || row.id !== candidate?.id || row.password_hash !== candidate.password_hash) {
      return null;
    }
    const now = Date.now();
    if (row.last_seen_at === null || now - row.last_seen_at >= 60 * 1_000) {
      this.database.run("UPDATE grafana_user SET last_seen_at = ? WHERE id = ?", now, row.id);
    }
    return this.toIdentity(row);
  }

  createSession(
    userId: number,
    maximumLifetimeMs: number,
    now = Date.now(),
    metadata: { clientIp?: string; userAgent?: string } = {},
  ): string {
    if (!Number.isFinite(maximumLifetimeMs) || maximumLifetimeMs <= 0) {
      throw new RangeError("Session maximum lifetime must be a positive number");
    }

    const user = this.getById(userId);
    if (!user || user.disabled) {
      throw new Error("An active user is required to create a session");
    }

    const token = randomBytes(32).toString("base64url");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    this.database.run(
      `INSERT INTO grafana_session
        (token_hash, user_id, created_at, last_seen_at, expires_at, client_ip, user_agent)
        VALUES (?, ?, ?, ?, ?, ?, ?)`,
      tokenHash,
      userId,
      now,
      now,
      now + maximumLifetimeMs,
      (metadata.clientIp ?? "").slice(0, 255),
      (metadata.userAgent ?? "").slice(0, 2_048),
    );
    return token;
  }

  rotateSession(
    token: string,
    maximumInactiveMs: number,
    now = Date.now(),
    metadata: { clientIp?: string; userAgent?: string } = {},
  ): RotatedUserSession | null {
    if (!token || !Number.isFinite(maximumInactiveMs) || maximumInactiveMs <= 0) {
      return null;
    }

    const tokenHash = createHash("sha256").update(token).digest("hex");
    return this.database.transaction(() => {
      const session = this.database.get<{
        id: number;
        last_seen_at: number;
        expires_at: number;
        disabled: number;
      }>(
        `SELECT s.id, s.last_seen_at, s.expires_at, u.disabled
          FROM grafana_session AS s
          JOIN grafana_user AS u ON u.id = s.user_id
          JOIN grafana_org_user AS ou ON ou.user_id = u.id
            AND ou.organization_id = COALESCE(
              u.active_organization_id,
              (SELECT MIN(first_org.organization_id) FROM grafana_org_user AS first_org WHERE first_org.user_id = u.id)
            )
          WHERE s.token_hash = ?`,
        tokenHash,
      );
      if (!session) {
        return null;
      }

      if (session.disabled || session.expires_at <= now || now - session.last_seen_at >= maximumInactiveMs) {
        this.database.run("DELETE FROM grafana_session WHERE id = ?", session.id);
        return null;
      }

      const rotatedToken = randomBytes(32).toString("base64url");
      const rotatedTokenHash = createHash("sha256").update(rotatedToken).digest("hex");
      const updated = this.database.run(
        `UPDATE grafana_session
          SET token_hash = ?, last_seen_at = ?, client_ip = ?, user_agent = ?
          WHERE id = ? AND token_hash = ?`,
        rotatedTokenHash,
        now,
        (metadata.clientIp ?? "").slice(0, 255),
        (metadata.userAgent ?? "").slice(0, 2_048),
        session.id,
        tokenHash,
      );
      if (updated.changes === 0) {
        return null;
      }

      return { token: rotatedToken, expiresAt: session.expires_at };
    });
  }

  getSessionId(token: string): number | null {
    if (!token) {
      return null;
    }
    const tokenHash = createHash("sha256").update(token).digest("hex");
    return this.database.get<{ id: number }>(
      "SELECT id FROM grafana_session WHERE token_hash = ?",
      tokenHash,
    )?.id ?? null;
  }

  listUserSessions(userId: number, now = Date.now()): UserSession[] {
    if (!this.database.get<{ id: number }>("SELECT id FROM grafana_user WHERE id = ?", userId)) {
      throw new UserStoreError(404, "NotFound", `User ${userId} was not found`, { userId });
    }
    return this.database.all<StoredSessionRow>(
      `SELECT id, created_at, last_seen_at, expires_at, client_ip, user_agent
        FROM grafana_session WHERE user_id = ? AND expires_at > ?
        ORDER BY last_seen_at DESC, id DESC`,
      userId,
      now,
    ).map((row) => ({
      id: row.id,
      createdAt: new Date(row.created_at).toISOString(),
      seenAt: new Date(row.last_seen_at).toISOString(),
      expiresAt: new Date(row.expires_at).toISOString(),
      clientIp: row.client_ip,
      userAgent: row.user_agent,
    }));
  }

  revokeUserSession(userId: number, sessionId: number): boolean {
    const result = this.database.run(
      "DELETE FROM grafana_session WHERE user_id = ? AND id = ?",
      userId,
      sessionId,
    );
    return result.changes > 0;
  }

  getSessionUser(token: string, maximumInactiveMs: number, now = Date.now()): UserIdentity | null {
    if (!token || !Number.isFinite(maximumInactiveMs) || maximumInactiveMs <= 0) {
      return null;
    }

    const tokenHash = createHash("sha256").update(token).digest("hex");
    const row = this.database.get<StoredUserRow & { session_last_seen_at: number; expires_at: number }>(
      `SELECT
        u.id,
        u.uid,
        u.login,
        u.email,
        u.name,
        u.password_hash,
        ou.organization_id,
        ou.role AS organization_role,
        u.server_admin,
        u.disabled,
        u.created_at,
        u.updated_at,
        u.theme,
        u.last_seen_at,
        s.last_seen_at AS session_last_seen_at,
        s.expires_at
      FROM grafana_user AS u
      JOIN grafana_org_user AS ou ON ou.user_id = u.id
        AND ou.organization_id = COALESCE(
          u.active_organization_id,
          (SELECT MIN(first_org.organization_id) FROM grafana_org_user AS first_org WHERE first_org.user_id = u.id)
        )
      JOIN grafana_session AS s ON s.user_id = u.id
      WHERE s.token_hash = ?
      ORDER BY ou.organization_id
      LIMIT 1`,
      tokenHash,
    );
    if (!row) {
      return null;
    }

    if (row.disabled || row.expires_at <= now || now - row.session_last_seen_at >= maximumInactiveMs) {
      this.database.run("DELETE FROM grafana_session WHERE token_hash = ?", tokenHash);
      return null;
    }

    if (now - row.session_last_seen_at >= 5 * 60 * 1_000) {
      this.database.run("UPDATE grafana_session SET last_seen_at = ? WHERE token_hash = ?", now, tokenHash);
      this.database.run("UPDATE grafana_user SET last_seen_at = ? WHERE id = ?", now, row.id);
    }

    return this.toIdentity(row);
  }

  revokeSession(token: string): void {
    const tokenHash = createHash("sha256").update(token).digest("hex");
    this.database.run("DELETE FROM grafana_session WHERE token_hash = ?", tokenHash);
  }

  getById(id: number): UserIdentity | null {
    const row = this.database.get<StoredUserRow>(
      `${userSelect} WHERE u.id = ? ORDER BY ou.organization_id LIMIT 1`,
      id,
    );
    return row ? this.toIdentity(row) : null;
  }

  resolveUserId(identifier: string): number | null {
    if (/^[1-9][0-9]*$/.test(identifier)) {
      const id = Number(identifier);
      return Number.isSafeInteger(id) && this.database.get<{ id: number }>("SELECT id FROM grafana_user WHERE id = ?", id)
        ? id
        : null;
    }
    return this.database.get<{ id: number }>("SELECT id FROM grafana_user WHERE uid = ?", identifier)?.id ?? null;
  }

  getProfile(identifier: string | number): UserProfile | null {
    const userId = typeof identifier === "number" ? identifier : this.resolveUserId(identifier);
    if (userId === null) {
      return null;
    }
    const row = this.database.get<StoredUserRow>(
      `${userSelect} WHERE u.id = ? ORDER BY ou.organization_id LIMIT 1`,
      userId,
    );
    return row ? this.toProfile(row) : null;
  }

  getProfileByLoginOrEmail(loginOrEmail: string): UserProfile | null {
    const value = loginOrEmail.trim();
    if (!value) {
      return null;
    }
    const row = this.database.get<StoredUserRow>(
      `${userSelect} WHERE u.login = ? COLLATE NOCASE OR u.email = ? COLLATE NOCASE
        ORDER BY ou.organization_id LIMIT 1`,
      value,
      value,
    );
    return row ? this.toProfile(row) : null;
  }

  isEmailVerified(userId: number): boolean {
    return this.database.get<{ email_verified: number }>(
      "SELECT email_verified FROM grafana_user WHERE id = ?",
      userId,
    )?.email_verified === 1;
  }

  listUsers(options: { query?: string; perPage?: number; page?: number; sort?: string } = {}): UserSearchPage {
    const requestedPerPage = options.perPage ?? 1_000;
    const perPage = requestedPerPage <= 0 ? 1_000 : requestedPerPage;
    const requestedPage = options.page ?? 1;
    const page = requestedPage < 1 ? 1 : requestedPage;
    if (!Number.isSafeInteger(perPage)) {
      throw new UserStoreError(400, "BadRequest", "perpage must be an integer", { perpage: requestedPerPage });
    }
    if (!Number.isSafeInteger(page) || !Number.isSafeInteger((page - 1) * perPage)) {
      throw new UserStoreError(400, "BadRequest", "page must be a positive integer", { page: requestedPage });
    }
    const query = options.query?.trim() ?? "";
    const search = `%${query.replaceAll("!", "!!").replaceAll("%", "!%").replaceAll("_", "!_")}%`;
    const where = `u.name LIKE ? ESCAPE '!' COLLATE NOCASE
      OR u.login LIKE ? ESCAPE '!' COLLATE NOCASE
      OR u.email LIKE ? ESCAPE '!' COLLATE NOCASE`;
    const totalCount = this.database.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM grafana_user AS u WHERE ${where}`,
      search,
      search,
      search,
    )?.count ?? 0;
    const orderBy = userSortOrder(options.sort);
    const rows = this.database.all<StoredUserRow>(
      `${userSelect} WHERE ${where}
      ORDER BY ${orderBy}
      LIMIT ? OFFSET ?`,
      search,
      search,
      search,
      perPage,
      (page - 1) * perPage,
    );
    return {
      users: rows.map((row) => this.toProfile(row)),
      totalCount,
      page,
      perPage,
    };
  }

  updateUserProfile(
    userId: number,
    updates: { login?: string; email?: string; name?: string; theme?: string; emailVerified?: boolean },
  ): void {
    const profile = this.getProfile(userId);
    if (!profile) {
      throw new UserStoreError(404, "NotFound", `User ${userId} was not found`, { userId });
    }
    const login = (updates.login ?? profile.login).trim().toLowerCase();
    const email = (updates.email ?? profile.email).trim().toLowerCase();
    const name = updates.name ?? profile.name;
    if (!login || !email) {
      throw new UserStoreError(400, "BadRequest", "login and email must be set");
    }
    if (updates.theme !== undefined && !["light", "dark", "system"].includes(updates.theme)) {
      throw new UserStoreError(400, "BadRequest", "theme must be light, dark, or system", { field: "theme" });
    }
    try {
      const result = this.database.run(
        `UPDATE grafana_user
          SET login = ?, email = ?, name = ?, theme = ?, email_verified = COALESCE(?, email_verified), updated_at = ?
          WHERE id = ?`,
        login,
        email,
        name,
        updates.theme ?? profile.theme,
        updates.emailVerified === undefined ? null : updates.emailVerified ? 1 : 0,
        new Date().toISOString(),
        userId,
      );
      if (result.changes === 0) {
        throw new UserStoreError(404, "NotFound", `User ${userId} was not found`, { userId });
      }
    } catch (error) {
      if (error instanceof UserStoreError) {
        throw error;
      }
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        throw new UserStoreError(409, "Conflict", `A user with login ${login} or email ${email} already exists`, {
          login,
          email,
        });
      }
      throw error;
    }
  }

  updateUserPermissions(userId: number, serverAdmin: boolean): void {
    this.database.transaction(() => {
      const user = this.database.get<{ id: number; server_admin: number }>(
        "SELECT id, server_admin FROM grafana_user WHERE id = ?",
        userId,
      );
      if (!user) {
        throw new UserStoreError(404, "NotFound", `User ${userId} was not found`, { userId });
      }
      if (user.server_admin === 1 && !serverAdmin) {
        const count = this.database.get<{ count: number }>(
          "SELECT COUNT(*) AS count FROM grafana_user WHERE server_admin = 1",
        )?.count ?? 0;
        if (count <= 1) {
          throw new UserStoreError(400, "BadRequest", "At least one server administrator must remain");
        }
      }
      this.database.run(
        "UPDATE grafana_user SET server_admin = ?, updated_at = ? WHERE id = ?",
        serverAdmin ? 1 : 0,
        new Date().toISOString(),
        userId,
      );
    });
  }

  setUserDisabled(userId: number, disabled: boolean): void {
    const result = this.database.transaction(() => {
      const update = this.database.run(
        "UPDATE grafana_user SET disabled = ?, updated_at = ? WHERE id = ?",
        disabled ? 1 : 0,
        new Date().toISOString(),
        userId,
      );
      if (update.changes > 0 && disabled) {
        this.database.run("DELETE FROM grafana_session WHERE user_id = ?", userId);
      }
      return update.changes;
    });
    if (result === 0) {
      throw new UserStoreError(404, "NotFound", `User ${userId} was not found`, { userId });
    }
  }

  logoutUser(userId: number): void {
    if (!this.database.get<{ id: number }>("SELECT id FROM grafana_user WHERE id = ?", userId)) {
      throw new UserStoreError(404, "NotFound", `User ${userId} was not found`, { userId });
    }
    this.database.run("DELETE FROM grafana_session WHERE user_id = ?", userId);
  }

  setUserActiveOrganization(userId: number, organizationId: number): void {
    const membership = this.database.get<{ user_id: number }>(
      "SELECT user_id FROM grafana_org_user WHERE user_id = ? AND organization_id = ?",
      userId,
      organizationId,
    );
    if (!membership) {
      const user = this.database.get<{ id: number }>("SELECT id FROM grafana_user WHERE id = ?", userId);
      if (!user) {
        throw new UserStoreError(404, "NotFound", `User ${userId} was not found`, { userId });
      }
      throw new UserStoreError(400, "BadRequest", `User ${userId} does not belong to organization ${organizationId}`, {
        userId,
        orgId: organizationId,
      });
    }
    this.database.run(
      "UPDATE grafana_user SET active_organization_id = ?, updated_at = ? WHERE id = ?",
      organizationId,
      new Date().toISOString(),
      userId,
    );
  }

  deleteUser(userId: number): void {
    this.database.transaction(() => {
      const user = this.database.get<{ server_admin: number }>(
        "SELECT server_admin FROM grafana_user WHERE id = ?",
        userId,
      );
      if (!user) {
        throw new UserStoreError(404, "NotFound", `User ${userId} was not found`, { userId });
      }
      if (user.server_admin === 1) {
        const count = this.database.get<{ count: number }>(
          "SELECT COUNT(*) AS count FROM grafana_user WHERE server_admin = 1",
        )?.count ?? 0;
        if (count <= 1) {
          throw new UserStoreError(400, "BadRequest", "At least one server administrator must remain");
        }
      }
      this.database.run("DELETE FROM grafana_legacy_quota WHERE scope = 'user' AND scope_id = ?", userId);
      this.database.run("DELETE FROM grafana_user WHERE id = ?", userId);
    });
  }

  async setUserPassword(userId: number, password: string): Promise<void> {
    if (!password) {
      throw new UserStoreError(400, "BadRequest", "password must be set", { field: "password" });
    }
    const passwordHash = await this.credentials.hash(password);
    const login = this.database.get<{ login: string }>("SELECT login FROM grafana_user WHERE id = ?", userId)?.login;
    const result = this.database.transaction(() => {
      const update = this.database.run(
        "UPDATE grafana_user SET password_hash = ?, updated_at = ? WHERE id = ?",
        passwordHash,
        new Date().toISOString(),
        userId,
      );
      if (update.changes > 0) {
        this.database.run("DELETE FROM grafana_session WHERE user_id = ?", userId);
      }
      return update.changes;
    });
    if (result === 0) {
      throw new UserStoreError(404, "NotFound", `User ${userId} was not found`, { userId });
    }
    if (login) {
      this.credentials.clearFailures(login);
    }
  }

  /** Returns the user's role in an organization, or `null` when the user is not a member. */
  getOrganizationRole(userId: number, organizationId: number): OrganizationRole | null {
    return this.database.get<{ role: OrganizationRole }>(
      "SELECT role FROM grafana_org_user WHERE user_id = ? AND organization_id = ?",
      userId,
      organizationId,
    )?.role ?? null;
  }

  async changeUserPassword(userId: number, oldPassword: string, newPassword: string): Promise<boolean> {
    const row = this.database.get<{ password_hash: string }>(
      "SELECT password_hash FROM grafana_user WHERE id = ? AND disabled = 0",
      userId,
    );
    if (!row || !await this.credentials.matches(oldPassword, row.password_hash)) {
      return false;
    }
    await this.setUserPassword(userId, newPassword);
    return true;
  }

  hasOrganization(id: number): boolean {
    return this.database.get<{ id: number }>("SELECT id FROM grafana_org WHERE id = ?", id) !== undefined;
  }

  hasUserInOrganization(userId: number, organizationId: number): boolean {
    return this.database.get<{ user_id: number }>(
      "SELECT user_id FROM grafana_org_user WHERE user_id = ? AND organization_id = ?",
      userId,
      organizationId,
    ) !== undefined;
  }

  getOrganization(id: number): OrganizationDetails | null {
    const row = this.database.get<StoredOrganizationRow>(
      "SELECT id, name, address1, address2, city, zip_code, state, country FROM grafana_org WHERE id = ?",
      id,
    );
    return row ? this.toOrganizationDetails(row) : null;
  }

  getOrganizationByName(name: string): OrganizationDetails | null {
    const row = this.database.get<StoredOrganizationRow>(
      "SELECT id, name, address1, address2, city, zip_code, state, country FROM grafana_org WHERE name = ? COLLATE NOCASE",
      name.trim(),
    );
    return row ? this.toOrganizationDetails(row) : null;
  }

  createOrganization(name: string, creatorUserId: number): { id: number; name: string } {
    const displayName = cleanOrganizationName(name);
    if (!this.database.get<{ id: number }>("SELECT id FROM grafana_user WHERE id = ?", creatorUserId)) {
      throw new UserStoreError(404, "NotFound", `User ${creatorUserId} was not found`, { userId: creatorUserId });
    }
    const now = new Date().toISOString();
    try {
      const id = this.database.transaction(() => {
        const result = this.database.run(
          "INSERT INTO grafana_org (name, created_at, updated_at) VALUES (?, ?, ?)",
          displayName,
          now,
          now,
        );
        const organizationId = Number(result.lastInsertRowid);
        this.database.run(
          `INSERT INTO grafana_org_user (organization_id, user_id, role, created_at, updated_at)
            VALUES (?, ?, 'Admin', ?, ?)`,
          organizationId,
          creatorUserId,
          now,
          now,
        );
        return organizationId;
      });
      return { id, name: displayName };
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        throw new UserStoreError(409, "Conflict", `An organization named ${displayName} already exists`, { name: displayName });
      }
      throw error;
    }
  }

  listOrganizations(options: { query?: string; perPage?: number; page?: number } = {}): {
    organizations: Array<{ id: number; name: string }>;
    totalCount: number;
  } {
    const requestedPerPage = options.perPage ?? 1_000;
    const perPage = requestedPerPage <= 0 ? 1_000 : requestedPerPage;
    const page = options.page ?? 0;
    if (!Number.isSafeInteger(perPage)) {
      throw new UserStoreError(400, "BadRequest", "perpage must be an integer", { perpage: requestedPerPage });
    }
    if (!Number.isSafeInteger(page) || page < 0 || !Number.isSafeInteger(page * perPage)) {
      throw new UserStoreError(400, "BadRequest", "page must be a non-negative integer", { page });
    }
    const query = options.query?.trim() ?? "";
    const search = `%${query.replaceAll("!", "!!").replaceAll("%", "!%").replaceAll("_", "!_")}%`;
    const totalCount = this.database.get<{ count: number }>(
      "SELECT COUNT(*) AS count FROM grafana_org WHERE name LIKE ? ESCAPE '!' COLLATE NOCASE",
      search,
    )?.count ?? 0;
    const organizations = this.database.all<StoredOrganizationListRow>(
      `SELECT id, name FROM grafana_org WHERE name LIKE ? ESCAPE '!' COLLATE NOCASE
        ORDER BY name COLLATE NOCASE, id LIMIT ? OFFSET ?`,
      search,
      perPage,
      page * perPage,
    );
    return { organizations, totalCount };
  }

  updateOrganizationName(id: number, name: string): void {
    const displayName = cleanOrganizationName(name);
    try {
      const result = this.database.run(
        "UPDATE grafana_org SET name = ?, updated_at = ? WHERE id = ?",
        displayName,
        new Date().toISOString(),
        id,
      );
      if (result.changes === 0) {
        throw new UserStoreError(404, "NotFound", `Organization ${id} was not found`, { orgId: id });
      }
    } catch (error) {
      if (error instanceof UserStoreError) {
        throw error;
      }
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        throw new UserStoreError(409, "Conflict", `An organization named ${displayName} already exists`, { name: displayName });
      }
      throw error;
    }
  }

  updateOrganizationAddress(id: number, address: OrganizationAddress): void {
    const result = this.database.run(
      `UPDATE grafana_org SET
        address1 = ?, address2 = ?, city = ?, zip_code = ?, state = ?, country = ?, updated_at = ?
        WHERE id = ?`,
      address.address1,
      address.address2,
      address.city,
      address.zipCode,
      address.state,
      address.country,
      new Date().toISOString(),
      id,
    );
    if (result.changes === 0) {
      throw new UserStoreError(404, "NotFound", `Organization ${id} was not found`, { orgId: id });
    }
  }

  deleteOrganization(id: number, removeResources?: () => void): void {
    this.database.transaction(() => {
      if (!this.hasOrganization(id)) {
        throw new UserStoreError(404, "NotFound", `Organization ${id} was not found`, { orgId: id });
      }
      removeResources?.();
      this.database.run(
        `UPDATE grafana_user
          SET active_organization_id = (
            SELECT MIN(organization_id) FROM grafana_org_user
            WHERE user_id = grafana_user.id AND organization_id <> ?
          ), updated_at = ?
          WHERE active_organization_id = ?`,
        id,
        new Date().toISOString(),
        id,
      );
      this.database.run("DELETE FROM grafana_legacy_quota WHERE scope = 'org' AND scope_id = ?", id);
      this.database.run("DELETE FROM grafana_org WHERE id = ?", id);
    });
  }

  getOrganizationsForUser(userId: number): UserOrganization[] {
    return this.database.all<{ org_id: number; name: string; role: OrganizationRole }>(
      `SELECT o.id AS org_id, o.name, ou.role
        FROM grafana_org_user AS ou
        JOIN grafana_org AS o ON o.id = ou.organization_id
        WHERE ou.user_id = ? ORDER BY o.id`,
      userId,
    ).map((row) => ({ orgId: row.org_id, name: row.name, role: row.role }));
  }

  listOrganizationUsers(organizationId: number): OrganizationUser[] {
    if (!this.hasOrganization(organizationId)) {
      throw new UserStoreError(404, "NotFound", `Organization ${organizationId} was not found`, { orgId: organizationId });
    }
    const rows = this.database.all<StoredOrganizationUserRow>(
      `SELECT
        u.id,
        u.uid,
        u.login,
        u.email,
        u.name,
        u.password_hash,
        ou.organization_id,
        ou.role AS organization_role,
        u.server_admin,
        u.disabled,
        u.created_at,
        u.updated_at,
        u.theme,
        CASE
          WHEN u.last_seen_at IS NULL AND MAX(s.last_seen_at) IS NULL THEN NULL
          ELSE MAX(COALESCE(u.last_seen_at, 0), COALESCE(MAX(s.last_seen_at), 0))
        END AS last_seen_at
      FROM grafana_user AS u
      JOIN grafana_org_user AS ou ON ou.user_id = u.id
      LEFT JOIN grafana_session AS s ON s.user_id = u.id
      WHERE ou.organization_id = ?
      GROUP BY u.id, ou.organization_id
      ORDER BY u.login COLLATE NOCASE, u.email COLLATE NOCASE`,
      organizationId,
    );
    return rows.map((row) => ({
      ...this.toIdentity(row),
      lastSeenAt: row.last_seen_at === null ? null : new Date(row.last_seen_at).toISOString(),
    }));
  }

  searchOrganizationUsers(
    organizationId: number,
    options: { query?: string; perPage?: number; page?: number; sort?: string; excludedUserIds?: ReadonlySet<number> } = {},
  ): OrganizationUserSearchPage {
    const requestedPerPage = options.perPage ?? 1_000;
    const perPage = requestedPerPage <= 0 ? 1_000 : requestedPerPage;
    const requestedPage = options.page ?? 1;
    const page = requestedPage < 1 ? 1 : requestedPage;
    if (!Number.isSafeInteger(perPage)) {
      throw new UserStoreError(400, "BadRequest", "perpage must be an integer", { perpage: requestedPerPage });
    }
    if (!Number.isSafeInteger(page) || !Number.isSafeInteger((page - 1) * perPage)) {
      throw new UserStoreError(400, "BadRequest", "page must be a positive integer", { page: requestedPage });
    }

    const query = options.query?.trim().toLowerCase() ?? "";
    const sortOptions = organizationUserSortOptions(options.sort);
    const matchingUsers = this.listOrganizationUsers(organizationId)
      .filter((user) => !options.excludedUserIds?.has(user.id))
      .filter((user) => !query || [user.name, user.login, user.email].some((value) => value.toLowerCase().includes(query)))
      .sort((left, right) => compareOrganizationUsers(left, right, sortOptions));
    const offset = (page - 1) * perPage;
    return {
      orgUsers: matchingUsers.slice(offset, offset + perPage),
      totalCount: matchingUsers.length,
      page,
      perPage,
    };
  }

  addUserToOrganization(loginOrEmail: string, organizationId: number, role: OrganizationRole): number {
    if (!validOrganizationRole(role)) {
      throw new UserStoreError(400, "BadRequest", "role must be Admin, Editor, or Viewer", { field: "role" });
    }
    if (!this.hasOrganization(organizationId)) {
      throw new UserStoreError(404, "NotFound", `Organization ${organizationId} was not found`, { orgId: organizationId });
    }
    const value = loginOrEmail.trim();
    if (!value) {
      throw new UserStoreError(400, "BadRequest", "loginOrEmail is required", { field: "loginOrEmail" });
    }
    const user = this.database.get<{ id: number }>(
      `SELECT id FROM grafana_user
        WHERE login = ? COLLATE NOCASE OR email = ? COLLATE NOCASE`,
      value,
      value,
    );
    if (!user) {
      throw new UserStoreError(404, "NotFound", `User ${value} was not found`, { loginOrEmail: value });
    }
    try {
      this.database.run(
        `INSERT INTO grafana_org_user (organization_id, user_id, role, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?)`,
        organizationId,
        user.id,
        role,
        new Date().toISOString(),
        new Date().toISOString(),
      );
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        throw new UserStoreError(409, "Conflict", `User ${value} already belongs to organization ${organizationId}`, {
          userId: user.id,
          orgId: organizationId,
        });
      }
      throw error;
    }
    return user.id;
  }

  private hasOtherOrganizationAdmin(userId: number, organizationId: number): boolean {
    const result = this.database.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM grafana_org_user
        WHERE organization_id = ? AND role = 'Admin' AND user_id <> ?`,
      organizationId,
      userId,
    );
    return (result?.count ?? 0) > 0;
  }

  updateOrganizationUserRole(userId: number, organizationId: number, role: OrganizationRole): void {
    if (!validOrganizationRole(role)) {
      throw new UserStoreError(400, "BadRequest", "role must be Admin, Editor, or Viewer", { field: "role" });
    }
    this.database.transaction(() => {
      const membership = this.database.get<{ role: OrganizationRole }>(
        "SELECT role FROM grafana_org_user WHERE user_id = ? AND organization_id = ?",
        userId,
        organizationId,
      );
      if (!membership) {
        throw new UserStoreError(404, "NotFound", `User ${userId} was not found in organization ${organizationId}`, {
          userId,
          orgId: organizationId,
        });
      }
      if (membership.role === "Admin" && role !== "Admin" && !this.hasOtherOrganizationAdmin(userId, organizationId)) {
        throw new UserStoreError(400, "BadRequest", "Cannot change role so that there is no organization admin left", {
          userId,
          orgId: organizationId,
        });
      }
      this.database.run(
        "UPDATE grafana_org_user SET role = ?, updated_at = ? WHERE user_id = ? AND organization_id = ?",
        role,
        new Date().toISOString(),
        userId,
        organizationId,
      );
    });
  }

  removeUserFromOrganization(userId: number, organizationId: number): void {
    this.database.transaction(() => {
      const membership = this.database.get<{ role: OrganizationRole }>(
        "SELECT role FROM grafana_org_user WHERE user_id = ? AND organization_id = ?",
        userId,
        organizationId,
      );
      if (!membership) {
        throw new UserStoreError(404, "NotFound", `User ${userId} was not found in organization ${organizationId}`, {
          userId,
          orgId: organizationId,
        });
      }
      if (membership.role === "Admin" && !this.hasOtherOrganizationAdmin(userId, organizationId)) {
        throw new UserStoreError(400, "BadRequest", "Cannot remove last organization admin", {
          userId,
          orgId: organizationId,
        });
      }
      const result = this.database.run(
        "DELETE FROM grafana_org_user WHERE user_id = ? AND organization_id = ?",
        userId,
        organizationId,
      );
      if (result.changes === 0) {
        throw new UserStoreError(404, "NotFound", `User ${userId} was not found in organization ${organizationId}`, {
          userId,
          orgId: organizationId,
        });
      }
      const user = this.database.get<{ active_organization_id: number | null }>(
        "SELECT active_organization_id FROM grafana_user WHERE id = ?",
        userId,
      );
      if (user?.active_organization_id === organizationId) {
        const nextOrganization = this.database.get<{ organization_id: number }>(
          "SELECT organization_id FROM grafana_org_user WHERE user_id = ? ORDER BY organization_id LIMIT 1",
          userId,
        );
        this.database.run(
          "UPDATE grafana_user SET active_organization_id = ?, updated_at = ? WHERE id = ?",
          nextOrganization?.organization_id ?? null,
          new Date().toISOString(),
          userId,
        );
      }
    });
  }

  getByLogin(login: string): UserIdentity | null {
    const row = this.findByLogin(login);
    return row ? this.toIdentity(row) : null;
  }

  private findByLoginOrEmail(loginOrEmail: string): StoredUserRow | null {
    const byLogin = this.findByLogin(loginOrEmail);
    if (byLogin || !loginOrEmail.includes("@")) {
      return byLogin;
    }
    return this.database.get<StoredUserRow>(
      `${userSelect} WHERE u.email = ? COLLATE NOCASE ORDER BY ou.organization_id LIMIT 1`,
      loginOrEmail.trim(),
    ) ?? null;
  }

  private findByLogin(login: string): StoredUserRow | null {
    const row = this.database.get<StoredUserRow>(
      `${userSelect} WHERE u.login = ? COLLATE NOCASE ORDER BY ou.organization_id LIMIT 1`,
      login.trim(),
    );
    return row ?? null;
  }

  private toIdentity(row: StoredUserRow): UserIdentity {
    return {
      id: row.id,
      uid: row.uid,
      login: row.login,
      email: row.email,
      name: row.name ?? "",
      organizationId: row.organization_id,
      organizationRole: row.organization_role,
      serverAdmin: row.server_admin === 1,
      disabled: row.disabled === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private toProfile(row: StoredUserRow): UserProfile {
    return {
      ...this.toIdentity(row),
      theme: row.theme ?? "light",
      lastSeenAt: row.last_seen_at === null || row.last_seen_at === undefined
        ? null
        : new Date(row.last_seen_at).toISOString(),
    };
  }

  private applyMigrations(): void {
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS grafana_schema_migration (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);

    const applied = this.database.get<{ version: number }>(
      "SELECT MAX(version) AS version FROM grafana_schema_migration",
    )?.version ?? 0;
    if (applied < 1) {
      this.database.transaction(() => {
        this.database.exec(coreSchema);
        this.database.run(
          "INSERT INTO grafana_schema_migration (version, applied_at) VALUES (?, ?)",
          1,
          new Date().toISOString(),
        );
      });
    }

    const currentVersion = this.database.get<{ version: number }>(
      "SELECT MAX(version) AS version FROM grafana_schema_migration",
    )?.version ?? 0;
    if (currentVersion < 2) {
      this.database.transaction(() => {
        this.database.exec(sessionSchema);
        this.database.run(
          "INSERT INTO grafana_schema_migration (version, applied_at) VALUES (?, ?)",
          2,
          new Date().toISOString(),
        );
      });
    }

    const latestVersion = this.database.get<{ version: number }>(
      "SELECT MAX(version) AS version FROM grafana_schema_migration",
    )?.version ?? 0;
    if (latestVersion < 3) {
      this.database.transaction(() => {
        this.database.exec(userProfileSchema);
        this.database.run(
          "INSERT INTO grafana_schema_migration (version, applied_at) VALUES (?, ?)",
          3,
          new Date().toISOString(),
        );
      });
    }

    const profileVersion = this.database.get<{ version: number }>(
      "SELECT MAX(version) AS version FROM grafana_schema_migration",
    )?.version ?? 0;
    if (profileVersion < 4) {
      this.database.transaction(() => {
        this.database.exec(userSessionSchema);
        this.database.run(
          "INSERT INTO grafana_schema_migration (version, applied_at) VALUES (?, ?)",
          4,
          new Date().toISOString(),
        );
      });
    }

    const sessionVersion = this.database.get<{ version: number }>(
      "SELECT MAX(version) AS version FROM grafana_schema_migration",
    )?.version ?? 0;
    if (sessionVersion < 5) {
      this.database.transaction(() => {
        this.database.exec(legacyQuotaSchema);
        this.database.run(
          "INSERT INTO grafana_schema_migration (version, applied_at) VALUES (?, ?)",
          5,
          new Date().toISOString(),
        );
      });
    }

    const quotaVersion = this.database.get<{ version: number }>(
      "SELECT MAX(version) AS version FROM grafana_schema_migration",
    )?.version ?? 0;
    if (quotaVersion < 6) {
      this.database.transaction(() => {
        this.database.exec(userEmailVerificationSchema);
        this.database.run(
          "INSERT INTO grafana_schema_migration (version, applied_at) VALUES (?, ?)",
          6,
          new Date().toISOString(),
        );
      });
    }

    const addressVersion = this.database.get<{ version: number }>(
      "SELECT MAX(version) AS version FROM grafana_schema_migration",
    )?.version ?? 0;
    if (addressVersion < 7) {
      this.database.transaction(() => {
        this.database.exec(organizationAddressSchema);
        this.database.run(
          "INSERT INTO grafana_schema_migration (version, applied_at) VALUES (?, ?)",
          7,
          new Date().toISOString(),
        );
      });
    }
  }

  private toOrganizationDetails(row: StoredOrganizationRow): OrganizationDetails {
    return {
      id: row.id,
      name: row.name,
      address: {
        address1: row.address1,
        address2: row.address2,
        city: row.city,
        zipCode: row.zip_code,
        state: row.state,
        country: row.country,
      },
    };
  }
}

export { UserStoreError } from '../error-definitions.js';
