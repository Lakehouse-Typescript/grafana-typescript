import { createHash, randomBytes, randomUUID } from "node:crypto";

import type { OrganizationRole } from "./user-store.js";
import type { SqliteDatabase } from "../database/sqlite-database.js";
import { ServiceAccountStoreError } from '../error-definitions.js';


export type ServiceAccountRole = OrganizationRole | "None";

export interface ServiceAccountIdentity {
  id: number;
  uid: string;
  name: string;
  login: string;
  organizationId: number;
  organizationRole: ServiceAccountRole;
  disabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ServiceAccountRecord extends ServiceAccountIdentity {
  tokenCount: number;
  resourceVersion: string;
  generation: number;
  labels: Record<string, string>;
  annotations: Record<string, string>;
}

export interface ServiceAccountToken {
  id: number;
  name: string;
  role: ServiceAccountRole;
  createdAt: string;
  expiration: string | null;
  secondsUntilExpiration: number;
  hasExpired: boolean;
}

export interface CreatedServiceAccountToken {
  id: number;
  name: string;
  key: string;
}

interface StoredServiceAccountRow {
  id: number;
  uid: string;
  name: string;
  login: string;
  organization_id: number;
  role: OrganizationRole;
  role_none: number;
  is_disabled: number;
  resource_version: number;
  generation: number;
  labels_json: string;
  annotations_json: string;
  created_at: string;
  updated_at: string;
  token_count?: number;
}

interface StoredTokenRow {
  id: number;
  name: string;
  role: ServiceAccountRole;
  created_at: string;
  expires_at: number | null;
}

const serviceAccountSchema = `
  CREATE TABLE grafana_service_account (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uid TEXT NOT NULL UNIQUE,
    organization_id INTEGER NOT NULL REFERENCES grafana_org(id) ON DELETE CASCADE,
    name TEXT NOT NULL COLLATE NOCASE,
    login TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL CHECK (role IN ('Admin', 'Editor', 'Viewer')),
    is_disabled INTEGER NOT NULL DEFAULT 0 CHECK (is_disabled IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (organization_id, name)
  );

  CREATE INDEX grafana_service_account_org_idx ON grafana_service_account(organization_id, id);

  CREATE TABLE grafana_service_account_token (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    service_account_id INTEGER NOT NULL REFERENCES grafana_service_account(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    expires_at INTEGER
  );

  CREATE INDEX grafana_service_account_token_account_idx
    ON grafana_service_account_token(service_account_id, id);
`;

function validRole(role: unknown): role is ServiceAccountRole {
  return role === "Admin" || role === "Editor" || role === "Viewer" || role === "None";
}

function cleanName(name: string, label: string): string {
  const value = name.trim();
  if (!value || value.length > 190) {
    throw new TypeError(`${label} must contain between 1 and 190 characters`);
  }
  return value;
}

function cleanStringMap(value: unknown, field: string): Record<string, string> {
  if (value === undefined) {
    return {};
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${field} must be an object`);
  }
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry !== "string") {
      throw new TypeError(`${field}.${key} must be a string`);
    }
    result[key] = entry;
  }
  return Object.fromEntries(Object.entries(result).sort(([left], [right]) => left.localeCompare(right)));
}

function loginForServiceAccount(organizationId: number, name: string): string {
  return `sa-${organizationId}-${name.toLowerCase().replaceAll(" ", "-")}`;
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export class ServiceAccountStore {
  constructor(private readonly database: SqliteDatabase) {
    this.applyMigration();
  }

  create(
    organizationId: number,
    name: string,
    role: ServiceAccountRole = "Viewer",
    disabled = false,
    requestedUid?: string,
    metadata: { labels?: Record<string, string>; annotations?: Record<string, string> } = {},
  ): ServiceAccountRecord {
    const displayName = cleanName(name, "Service account name");
    if (!validRole(role)) {
      throw new TypeError("Service account role must be Admin, Editor, Viewer, or None");
    }
    const now = new Date().toISOString();
    const uid = requestedUid === undefined
      ? `sa_${randomUUID().replaceAll("-", "")}`
      : cleanName(requestedUid, "Service account UID");
    const storedRole: OrganizationRole = role === "None" ? "Viewer" : role;
    const labels = cleanStringMap(metadata.labels, "metadata.labels");
    const annotations = cleanStringMap(metadata.annotations, "metadata.annotations");
    try {
      const id = this.database.transaction(() => {
        const resourceVersion = this.nextRevision(organizationId, now);
        const inserted = this.database.run(
          `INSERT INTO grafana_service_account
            (uid, organization_id, name, login, role, role_none, is_disabled, resource_version,
              generation, labels_json, annotations_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
          uid,
          organizationId,
          displayName,
          `pending-${uid}`,
          storedRole,
          role === "None" ? 1 : 0,
          disabled ? 1 : 0,
          resourceVersion,
          JSON.stringify(labels),
          JSON.stringify(annotations),
          now,
          now,
        );
        const accountId = Number(inserted.lastInsertRowid);
        this.database.run(
          "UPDATE grafana_service_account SET login = ? WHERE id = ?",
          loginForServiceAccount(organizationId, displayName),
          accountId,
        );
        return accountId;
      });
      const serviceAccount = this.getById(id, organizationId);
      if (!serviceAccount) {
        throw new Error("Created service account could not be read from the database");
      }
      return serviceAccount;
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        throw new ServiceAccountStoreError(409, "Conflict", `A service account named ${displayName} already exists`, {
          name: displayName,
        });
      }
      throw error;
    }
  }

  list(organizationId: number, options: { query?: string; perPage?: number; page?: number } = {}): {
    totalCount: number;
    serviceAccounts: ServiceAccountRecord[];
    page: number;
    perPage: number;
  } {
    const requestedPerPage = options.perPage ?? 1_000;
    const perPage = requestedPerPage <= 0 ? 1_000 : requestedPerPage;
    const page = options.page ?? 1;
    if (!Number.isSafeInteger(perPage) || perPage < 1) {
      throw new ServiceAccountStoreError(400, "BadRequest", "perpage must be a positive integer", { perpage: requestedPerPage });
    }
    if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger((page - 1) * perPage)) {
      throw new ServiceAccountStoreError(400, "BadRequest", "page must be a positive integer", { page });
    }
    const query = options.query?.trim() ?? "";
    const search = `%${query.replaceAll("!", "!!").replaceAll("%", "!%").replaceAll("_", "!_")}%`;
    const count = this.database.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM grafana_service_account
        WHERE organization_id = ? AND name LIKE ? ESCAPE '!' COLLATE NOCASE`,
      organizationId,
      search,
    )?.count ?? 0;
    const rows = this.database.all<StoredServiceAccountRow>(
      `SELECT sa.*, COUNT(token.id) AS token_count
        FROM grafana_service_account AS sa
        LEFT JOIN grafana_service_account_token AS token ON token.service_account_id = sa.id
        WHERE sa.organization_id = ? AND sa.name LIKE ? ESCAPE '!' COLLATE NOCASE
        GROUP BY sa.id ORDER BY sa.id LIMIT ? OFFSET ?`,
      organizationId,
      search,
      perPage,
      (page - 1) * perPage,
    );
    return {
      totalCount: count,
      serviceAccounts: rows.map((row) => this.toRecord(row)),
      page,
      perPage,
    };
  }

  getById(id: number, organizationId: number): ServiceAccountRecord | null {
    const row = this.database.get<StoredServiceAccountRow>(
      `SELECT sa.*, COUNT(token.id) AS token_count
        FROM grafana_service_account AS sa
        LEFT JOIN grafana_service_account_token AS token ON token.service_account_id = sa.id
        WHERE sa.id = ? AND sa.organization_id = ?
        GROUP BY sa.id`,
      id,
      organizationId,
    );
    return row ? this.toRecord(row) : null;
  }

  getByUid(uid: string, organizationId: number): ServiceAccountRecord | null {
    const row = this.database.get<StoredServiceAccountRow>(
      `SELECT sa.*, COUNT(token.id) AS token_count
        FROM grafana_service_account AS sa
        LEFT JOIN grafana_service_account_token AS token ON token.service_account_id = sa.id
        WHERE sa.uid = ? AND sa.organization_id = ?
        GROUP BY sa.id`,
      uid,
      organizationId,
    );
    return row ? this.toRecord(row) : null;
  }

  update(
    id: number,
    organizationId: number,
    updates: {
      name?: string;
      role?: ServiceAccountRole;
      disabled?: boolean;
      labels?: Record<string, string>;
      annotations?: Record<string, string>;
    },
    expectedResourceVersion?: string,
  ): ServiceAccountRecord {
    const existing = this.getById(id, organizationId);
    if (!existing) {
      throw new ServiceAccountStoreError(404, "NotFound", `Service account ${id} was not found`, { id });
    }
    const name = updates.name === undefined ? existing.name : cleanName(updates.name, "Service account name");
    const role = updates.role ?? existing.organizationRole;
    const disabled = updates.disabled ?? existing.disabled;
    const labels = updates.labels === undefined ? existing.labels : cleanStringMap(updates.labels, "metadata.labels");
    const annotations = updates.annotations === undefined
      ? existing.annotations
      : cleanStringMap(updates.annotations, "metadata.annotations");
    const specChanged = name !== existing.name || role !== existing.organizationRole || disabled !== existing.disabled;
    const labelsChanged = JSON.stringify(labels) !== JSON.stringify(existing.labels);
    const annotationsChanged = JSON.stringify(annotations) !== JSON.stringify(existing.annotations);
    if (expectedResourceVersion !== undefined && existing.resourceVersion !== expectedResourceVersion) {
      throw new ServiceAccountStoreError(409, "Conflict", "The service account resourceVersion does not match the latest version", {
        resourceVersion: existing.resourceVersion,
      });
    }
    if (!validRole(role)) {
      throw new TypeError("Service account role must be Admin, Editor, Viewer, or None");
    }
    if (!specChanged && !labelsChanged && !annotationsChanged) {
      return existing;
    }
    const storedRole: OrganizationRole = role === "None" ? "Viewer" : role;
    try {
      this.database.transaction(() => {
        const current = this.database.get<{ resource_version: number }>(
          "SELECT resource_version FROM grafana_service_account WHERE id = ? AND organization_id = ?",
          id,
          organizationId,
        );
        if (!current) {
          throw new ServiceAccountStoreError(404, "NotFound", `Service account ${id} was not found`, { id });
        }
        const currentVersion = String(current.resource_version);
        if (expectedResourceVersion !== undefined && currentVersion !== expectedResourceVersion) {
          throw new ServiceAccountStoreError(409, "Conflict", "The service account resourceVersion does not match the latest version", {
            resourceVersion: currentVersion,
          });
        }
        const now = new Date(Math.max(Date.now(), Date.parse(existing.updatedAt) + 1)).toISOString();
        const resourceVersion = this.nextRevision(organizationId, now);
        this.database.run(
          `UPDATE grafana_service_account
            SET name = ?, role = ?, role_none = ?, is_disabled = ?, resource_version = ?,
              generation = ?, labels_json = ?, annotations_json = ?, updated_at = ?
            WHERE id = ? AND organization_id = ?`,
          name,
          storedRole,
          role === "None" ? 1 : 0,
          disabled ? 1 : 0,
          resourceVersion,
          existing.generation + (specChanged ? 1 : 0),
          JSON.stringify(labels),
          JSON.stringify(annotations),
          now,
          id,
          organizationId,
        );
      });
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        throw new ServiceAccountStoreError(409, "Conflict", `A service account named ${name} already exists`, { name });
      }
      throw error;
    }
    const updated = this.getById(id, organizationId);
    if (!updated) {
      throw new Error(`Updated service account ${id} could not be read from the database`);
    }
    return updated;
  }

  delete(id: number, organizationId: number): boolean {
    return this.database.transaction(() => {
      const existing = this.getById(id, organizationId);
      if (!existing) {
        return false;
      }
      this.database.run(
        "DELETE FROM grafana_service_account WHERE id = ? AND organization_id = ?",
        id,
        organizationId,
      );
      this.nextRevision(organizationId, new Date().toISOString());
      return true;
    });
  }

  createToken(
    serviceAccountId: number,
    organizationId: number,
    name: string,
    secondsToLive = 0,
    now = Date.now(),
  ): CreatedServiceAccountToken {
    const tokenName = cleanName(name, "Service account token name");
    if (!Number.isSafeInteger(secondsToLive) || secondsToLive < 0) {
      throw new TypeError("secondsToLive must be a non-negative integer");
    }
    const serviceAccount = this.getById(serviceAccountId, organizationId);
    if (!serviceAccount) {
      throw new ServiceAccountStoreError(404, "NotFound", `Service account ${serviceAccountId} was not found`, {
        id: serviceAccountId,
      });
    }
    const key = `glsa_${randomBytes(32).toString("base64url")}`;
    const expiresAt = secondsToLive === 0 ? null : now + secondsToLive * 1_000;
    if (expiresAt !== null && !Number.isSafeInteger(expiresAt)) {
      throw new TypeError("secondsToLive is too large");
    }
    const id = this.database.transaction(() => {
      const duplicate = this.database.get<{ id: number }>(
        "SELECT id FROM grafana_service_account_token WHERE service_account_id = ? AND name = ? COLLATE NOCASE",
        serviceAccountId,
        tokenName,
      );
      if (duplicate) {
        throw new ServiceAccountStoreError(409, "Conflict", `A token named ${tokenName} already exists for this service account`, {
          name: tokenName,
        });
      }
      return Number(this.database.run(
        `INSERT INTO grafana_service_account_token
          (service_account_id, name, token_hash, created_at, expires_at)
          VALUES (?, ?, ?, ?, ?)`,
        serviceAccountId,
        tokenName,
        tokenHash(key),
        new Date(now).toISOString(),
        expiresAt,
      ).lastInsertRowid);
    });
    return { id, name: tokenName, key };
  }

  listTokens(serviceAccountId: number, organizationId: number, now = Date.now()): ServiceAccountToken[] {
    const serviceAccount = this.getById(serviceAccountId, organizationId);
    if (!serviceAccount) {
      throw new ServiceAccountStoreError(404, "NotFound", `Service account ${serviceAccountId} was not found`, {
        id: serviceAccountId,
      });
    }
    const rows = this.database.all<StoredTokenRow>(
      `SELECT id, name, ? AS role, created_at, expires_at
        FROM grafana_service_account_token WHERE service_account_id = ? ORDER BY id`,
      serviceAccount.organizationRole,
      serviceAccountId,
    );
    return rows.map((row) => this.toServiceAccountToken(row, now));
  }

  getTokenByName(
    serviceAccountId: number,
    organizationId: number,
    name: string,
    now = Date.now(),
  ): ServiceAccountToken | null {
    const serviceAccount = this.getById(serviceAccountId, organizationId);
    if (!serviceAccount) {
      throw new ServiceAccountStoreError(404, "NotFound", `Service account ${serviceAccountId} was not found`, {
        id: serviceAccountId,
      });
    }
    const row = this.database.get<StoredTokenRow>(
      `SELECT id, name, ? AS role, created_at, expires_at
        FROM grafana_service_account_token
        WHERE service_account_id = ? AND name = ? COLLATE NOCASE`,
      serviceAccount.organizationRole,
      serviceAccountId,
      name,
    );
    return row ? this.toServiceAccountToken(row, now) : null;
  }

  deleteToken(serviceAccountId: number, organizationId: number, tokenId: number): boolean {
    const account = this.getById(serviceAccountId, organizationId);
    if (!account) {
      throw new ServiceAccountStoreError(404, "NotFound", `Service account ${serviceAccountId} was not found`, {
        id: serviceAccountId,
      });
    }
    const result = this.database.run(
      "DELETE FROM grafana_service_account_token WHERE id = ? AND service_account_id = ?",
      tokenId,
      serviceAccountId,
    );
    return result.changes > 0;
  }

  deleteTokenByName(serviceAccountId: number, organizationId: number, name: string): boolean {
    const account = this.getById(serviceAccountId, organizationId);
    if (!account) {
      throw new ServiceAccountStoreError(404, "NotFound", `Service account ${serviceAccountId} was not found`, {
        id: serviceAccountId,
      });
    }
    const result = this.database.run(
      "DELETE FROM grafana_service_account_token WHERE service_account_id = ? AND name = ? COLLATE NOCASE",
      serviceAccountId,
      name,
    );
    return result.changes > 0;
  }

  latestResourceVersion(organizationId: number): string {
    const revision = this.database.get<{ version: number }>(
      "SELECT COALESCE(MAX(id), 0) AS version FROM grafana_service_account_revision WHERE organization_id = ?",
      organizationId,
    )?.version ?? 0;
    return String(revision);
  }

  authenticateToken(token: string, now = Date.now()): ServiceAccountIdentity | null {
    if (!token) {
      return null;
    }
    const row = this.database.get<StoredServiceAccountRow>(
      `SELECT sa.* FROM grafana_service_account AS sa
        JOIN grafana_service_account_token AS token ON token.service_account_id = sa.id
        WHERE token.token_hash = ? AND sa.is_disabled = 0 AND (token.expires_at IS NULL OR token.expires_at > ?)`,
      tokenHash(token),
      now,
    );
    return row ? this.toIdentity(row) : null;
  }

  private toIdentity(row: StoredServiceAccountRow): ServiceAccountIdentity {
    return {
      id: row.id,
      uid: row.uid,
      name: row.name,
      login: row.login,
      organizationId: row.organization_id,
      organizationRole: row.role_none === 1 ? "None" : row.role,
      disabled: row.is_disabled === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private toRecord(row: StoredServiceAccountRow): ServiceAccountRecord {
    return {
      ...this.toIdentity(row),
      tokenCount: row.token_count ?? 0,
      resourceVersion: String(row.resource_version),
      generation: row.generation,
      labels: JSON.parse(row.labels_json) as Record<string, string>,
      annotations: JSON.parse(row.annotations_json) as Record<string, string>,
    };
  }

  private toServiceAccountToken(row: StoredTokenRow, now: number): ServiceAccountToken {
    return {
      id: row.id,
      name: row.name,
      role: row.role,
      createdAt: row.created_at,
      expiration: row.expires_at === null ? null : new Date(row.expires_at).toISOString(),
      secondsUntilExpiration: row.expires_at === null ? 0 : Math.max(0, Math.floor((row.expires_at - now) / 1_000)),
      hasExpired: row.expires_at !== null && row.expires_at <= now,
    };
  }

  private nextRevision(organizationId: number, createdAt: string): number {
    return Number(this.database.run(
      "INSERT INTO grafana_service_account_revision (organization_id, created_at) VALUES (?, ?)",
      organizationId,
      createdAt,
    ).lastInsertRowid);
  }

  private applyMigration(): void {
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS grafana_service_account_schema_migration (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);
    const current = this.database.get<{ version: number }>(
      "SELECT MAX(version) AS version FROM grafana_service_account_schema_migration",
    )?.version ?? 0;
    if (current < 1) {
      this.database.transaction(() => {
        this.database.exec(serviceAccountSchema);
        this.database.run(
          "INSERT INTO grafana_service_account_schema_migration (version, applied_at) VALUES (?, ?)",
          1,
          new Date().toISOString(),
        );
      });
    }
    const afterFirstMigration = this.database.get<{ version: number }>(
      "SELECT MAX(version) AS version FROM grafana_service_account_schema_migration",
    )?.version ?? 0;
    if (afterFirstMigration < 2) {
      this.database.transaction(() => {
        this.database.exec("ALTER TABLE grafana_service_account ADD COLUMN role_none INTEGER NOT NULL DEFAULT 0 CHECK (role_none IN (0, 1))");
        this.database.run(
          "INSERT INTO grafana_service_account_schema_migration (version, applied_at) VALUES (?, ?)",
          2,
          new Date().toISOString(),
        );
      });
    }
    const afterSecondMigration = this.database.get<{ version: number }>(
      "SELECT MAX(version) AS version FROM grafana_service_account_schema_migration",
    )?.version ?? 0;
    if (afterSecondMigration < 3) {
      this.database.transaction(() => {
        this.database.exec(`
          ALTER TABLE grafana_service_account ADD COLUMN resource_version INTEGER NOT NULL DEFAULT 0;
          CREATE TABLE grafana_service_account_revision (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            organization_id INTEGER NOT NULL REFERENCES grafana_org(id) ON DELETE CASCADE,
            created_at TEXT NOT NULL
          );
          CREATE INDEX grafana_service_account_revision_org_idx
            ON grafana_service_account_revision(organization_id, id);
        `);
        this.database.run(
          "INSERT INTO grafana_service_account_schema_migration (version, applied_at) VALUES (?, ?)",
          3,
          new Date().toISOString(),
        );
      });
    }
    const afterThirdMigration = this.database.get<{ version: number }>(
      "SELECT MAX(version) AS version FROM grafana_service_account_schema_migration",
    )?.version ?? 0;
    if (afterThirdMigration < 4) {
      this.database.transaction(() => {
        this.database.exec(`
          ALTER TABLE grafana_service_account ADD COLUMN labels_json TEXT NOT NULL DEFAULT '{}';
          ALTER TABLE grafana_service_account ADD COLUMN annotations_json TEXT NOT NULL DEFAULT '{}';
        `);
        this.database.run(
          "INSERT INTO grafana_service_account_schema_migration (version, applied_at) VALUES (?, ?)",
          4,
          new Date().toISOString(),
        );
      });
    }
    const afterFourthMigration = this.database.get<{ version: number }>(
      "SELECT MAX(version) AS version FROM grafana_service_account_schema_migration",
    )?.version ?? 0;
    if (afterFourthMigration < 5) {
      this.database.transaction(() => {
        this.database.exec("ALTER TABLE grafana_service_account ADD COLUMN generation INTEGER NOT NULL DEFAULT 1");
        this.database.run(
          "INSERT INTO grafana_service_account_schema_migration (version, applied_at) VALUES (?, ?)",
          5,
          new Date().toISOString(),
        );
      });
    }
  }
}

export { ServiceAccountStoreError } from '../error-definitions.js';
