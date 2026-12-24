import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

import type { SqliteDatabase } from "../database/sqlite-database.js";
import { DataSourceStoreError } from "../error-definitions.js";

export interface DataSourceRecord {
  id: number;
  uid: string;
  organizationId: number;
  name: string;
  type: string;
  typeLogoUrl: string;
  access: "proxy" | "direct";
  url: string;
  user: string;
  database: string;
  basicAuth: boolean;
  basicAuthUser: string;
  withCredentials: boolean;
  isDefault: boolean;
  jsonData: Record<string, unknown>;
  labels: Record<string, string>;
  annotations: Record<string, string>;
  secureJsonFields: Record<string, boolean>;
  version: number;
  readOnly: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DataSourceInput {
  uid?: string;
  name: string;
  type: string;
  access?: string;
  url?: string;
  user?: string;
  database?: string;
  basicAuth?: boolean;
  basicAuthUser?: string;
  withCredentials?: boolean;
  isDefault?: boolean;
  jsonData?: unknown;
  secureJsonData?: unknown;
  removeSecureJsonData?: string[];
  labels?: unknown;
  annotations?: unknown;
  version?: number;
  readOnly?: boolean;
}

export type DataSourcePermission = "Query" | "Edit" | "Admin";
export type DataSourceAccessSubject =
  | { subjectKind: "user" | "team" | "serviceAccount"; subjectId: number }
  | { subjectKind: "role"; subjectId: "Viewer" | "Editor" | "Admin" };
export type DataSourceAccessGrantInput = DataSourceAccessSubject & { permission: DataSourcePermission | "" };

export type DataSourceAccessGrant = DataSourceAccessGrantInput & {
  id: number;
  organizationId: number;
  dataSourceUid: string;
  isManaged: boolean;
  createdAt: string;
  updatedAt: string;
};

interface StoredDataSourceRow {
  id: number;
  uid: string;
  organization_id: number;
  name: string;
  type: string;
  access: "proxy" | "direct";
  url: string;
  user: string;
  database_name: string;
  basic_auth: number;
  basic_auth_user: string;
  with_credentials: number;
  is_default: number;
  json_data: string;
  secure_json_data: string;
  labels_json: string;
  annotations_json: string;
  version: number;
  read_only: number;
  created_at: string;
  updated_at: string;
}

interface StoredDataSourceAccessGrantRow {
  id: number;
  organization_id: number;
  data_source_uid: string;
  subject_kind: "user" | "team" | "serviceAccount" | "role";
  subject_id: string;
  permission: DataSourcePermission | "";
  is_managed: number;
  created_at: string;
  updated_at: string;
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new DataSourceStoreError(400, "BadRequest", `${field} must be an object`, { field });
  }
  return value as Record<string, unknown>;
}

function stringValue(value: unknown, field: string, fallback: string, maximum: number): string {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "string" || value.length > maximum) {
    throw new DataSourceStoreError(400, "BadRequest", `${field} must be a string of at most ${maximum} characters`, { field });
  }
  return value;
}

function stringMap(value: unknown, field: string): Record<string, string> {
  if (value === undefined || value === null) {
    return {};
  }
  const source = record(value, field);
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(source)) {
    if (typeof entry !== "string") {
      throw new DataSourceStoreError(400, "BadRequest", `${field}.${key} must be a string`, { field: `${field}.${key}` });
    }
    result[key] = entry;
  }
  return result;
}

function jsonData(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) {
    return {};
  }
  const source = record(value, "jsonData");
  try {
    return JSON.parse(JSON.stringify(source)) as Record<string, unknown>;
  } catch {
    throw new DataSourceStoreError(400, "BadRequest", "jsonData must contain JSON-compatible values", { field: "jsonData" });
  }
}

function requiredText(value: unknown, field: string, maximum: number): string {
  const result = stringValue(value, field, "", maximum).trim();
  if (!result) {
    throw new DataSourceStoreError(400, "BadRequest", `${field} is required`, { field });
  }
  return result;
}

export class DataSourceStore {
  private readonly encryptionKey: Buffer | undefined;

  constructor(private readonly database: SqliteDatabase, encryptionKey?: string) {
    if (encryptionKey && Buffer.byteLength(encryptionKey, "utf8") < 32) {
      throw new Error("GRAFANA_TYPESCRIPT_SECRET_KEY must contain at least 32 UTF-8 bytes");
    }
    this.encryptionKey = encryptionKey ? createHash("sha256").update(encryptionKey, "utf8").digest() : undefined;
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS grafana_data_source (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        uid TEXT NOT NULL,
        organization_id INTEGER NOT NULL REFERENCES grafana_org(id) ON DELETE CASCADE,
        name TEXT NOT NULL COLLATE NOCASE,
        type TEXT NOT NULL,
        access TEXT NOT NULL CHECK (access IN ('proxy', 'direct')),
        url TEXT NOT NULL DEFAULT '',
        user TEXT NOT NULL DEFAULT '',
        database_name TEXT NOT NULL DEFAULT '',
        basic_auth INTEGER NOT NULL DEFAULT 0 CHECK (basic_auth IN (0, 1)),
        basic_auth_user TEXT NOT NULL DEFAULT '',
        with_credentials INTEGER NOT NULL DEFAULT 0 CHECK (with_credentials IN (0, 1)),
        is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
        json_data TEXT NOT NULL DEFAULT '{}',
        secure_json_data TEXT NOT NULL DEFAULT '{}',
        labels_json TEXT NOT NULL DEFAULT '{}',
        annotations_json TEXT NOT NULL DEFAULT '{}',
        version INTEGER NOT NULL DEFAULT 1,
        read_only INTEGER NOT NULL DEFAULT 0 CHECK (read_only IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (organization_id, uid, type),
        UNIQUE (organization_id, name)
      );
      CREATE INDEX IF NOT EXISTS grafana_data_source_org_name_idx
        ON grafana_data_source(organization_id, name COLLATE NOCASE, id);

      CREATE TABLE IF NOT EXISTS grafana_data_source_permission (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        organization_id INTEGER NOT NULL,
        data_source_id INTEGER NOT NULL REFERENCES grafana_data_source(id) ON DELETE CASCADE,
        data_source_uid TEXT NOT NULL,
        subject_kind TEXT NOT NULL CHECK (subject_kind IN ('user', 'team', 'serviceAccount', 'role')),
        subject_id TEXT NOT NULL,
        permission TEXT NOT NULL CHECK (permission IN ('', 'Query', 'Edit', 'Admin')),
        is_managed INTEGER NOT NULL DEFAULT 0 CHECK (is_managed IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (data_source_id, subject_kind, subject_id)
      );
      CREATE INDEX IF NOT EXISTS grafana_data_source_permission_subject_idx
        ON grafana_data_source_permission(organization_id, subject_kind, subject_id);
    `);
    const columns = new Set(this.database.all<{ name: string }>("PRAGMA table_info(grafana_data_source)").map(({ name }) => name));
    if (!columns.has("labels_json")) {
      this.database.exec("ALTER TABLE grafana_data_source ADD COLUMN labels_json TEXT NOT NULL DEFAULT '{}'");
    }
    if (!columns.has("annotations_json")) {
      this.database.exec("ALTER TABLE grafana_data_source ADD COLUMN annotations_json TEXT NOT NULL DEFAULT '{}'");
    }
    const dataSourceTable = this.database.get<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'grafana_data_source'",
    )?.sql ?? "";
    const normalizedDataSourceTable = dataSourceTable.replace(/\s+/g, " ");
    const needsDataSourceMigration = normalizedDataSourceTable.includes("UNIQUE (organization_id, uid)") &&
      !normalizedDataSourceTable.includes("UNIQUE (organization_id, uid, type)");
    const permissionColumns = new Set(this.database.all<{ name: string }>("PRAGMA table_info(grafana_data_source_permission)").map(({ name }) => name));
    const permissionTable = this.database.get<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'grafana_data_source_permission'",
    )?.sql ?? "";
    const needsPermissionMigration = !permissionColumns.has("data_source_id") || !permissionColumns.has("is_managed") ||
      !permissionTable.includes("'serviceAccount'");
    if (needsDataSourceMigration || needsPermissionMigration) {
      this.database.exec("PRAGMA foreign_keys = OFF");
      try {
        this.database.transaction(() => {
          if (needsDataSourceMigration) {
            this.database.exec(
              "CREATE TABLE grafana_data_source_next (" +
              "id INTEGER PRIMARY KEY AUTOINCREMENT," +
              "uid TEXT NOT NULL," +
              "organization_id INTEGER NOT NULL REFERENCES grafana_org(id) ON DELETE CASCADE," +
              "name TEXT NOT NULL COLLATE NOCASE," +
              "type TEXT NOT NULL," +
              "access TEXT NOT NULL CHECK (access IN ('proxy', 'direct'))," +
              "url TEXT NOT NULL DEFAULT ''," +
              "user TEXT NOT NULL DEFAULT ''," +
              "database_name TEXT NOT NULL DEFAULT ''," +
              "basic_auth INTEGER NOT NULL DEFAULT 0 CHECK (basic_auth IN (0, 1))," +
              "basic_auth_user TEXT NOT NULL DEFAULT ''," +
              "with_credentials INTEGER NOT NULL DEFAULT 0 CHECK (with_credentials IN (0, 1))," +
              "is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1))," +
              "json_data TEXT NOT NULL DEFAULT '{}'," +
              "secure_json_data TEXT NOT NULL DEFAULT '{}'," +
              "labels_json TEXT NOT NULL DEFAULT '{}'," +
              "annotations_json TEXT NOT NULL DEFAULT '{}'," +
              "version INTEGER NOT NULL DEFAULT 1," +
              "read_only INTEGER NOT NULL DEFAULT 0 CHECK (read_only IN (0, 1))," +
              "created_at TEXT NOT NULL," +
              "updated_at TEXT NOT NULL," +
              "UNIQUE (organization_id, uid, type)," +
              "UNIQUE (organization_id, name));" +
              "INSERT INTO grafana_data_source_next " +
              "(id, uid, organization_id, name, type, access, url, user, database_name, basic_auth, basic_auth_user, " +
              "with_credentials, is_default, json_data, secure_json_data, labels_json, annotations_json, version, read_only, created_at, updated_at) " +
              "SELECT id, uid, organization_id, name, type, access, url, user, database_name, basic_auth, basic_auth_user, " +
              "with_credentials, is_default, json_data, secure_json_data, labels_json, annotations_json, version, read_only, created_at, updated_at " +
              "FROM grafana_data_source;" +
              "DROP TABLE grafana_data_source;" +
              "ALTER TABLE grafana_data_source_next RENAME TO grafana_data_source;" +
              "CREATE INDEX grafana_data_source_org_name_idx " +
              "ON grafana_data_source(organization_id, name COLLATE NOCASE, id);",
            );
          }
          if (needsPermissionMigration) {
            const managedColumn = permissionColumns.has("is_managed") ? "legacy.is_managed" : "0";
            const dataSourceJoin = permissionColumns.has("data_source_id")
              ? "JOIN grafana_data_source source ON source.id = legacy.data_source_id"
              : "JOIN grafana_data_source source ON source.organization_id = legacy.organization_id AND source.uid = legacy.data_source_uid";
            this.database.exec(
              "ALTER TABLE grafana_data_source_permission RENAME TO grafana_data_source_permission_legacy;" +
              "CREATE TABLE grafana_data_source_permission (" +
              "id INTEGER PRIMARY KEY AUTOINCREMENT," +
              "organization_id INTEGER NOT NULL," +
              "data_source_id INTEGER NOT NULL REFERENCES grafana_data_source(id) ON DELETE CASCADE," +
              "data_source_uid TEXT NOT NULL," +
              "subject_kind TEXT NOT NULL CHECK (subject_kind IN ('user', 'team', 'serviceAccount', 'role'))," +
              "subject_id TEXT NOT NULL," +
              "permission TEXT NOT NULL CHECK (permission IN ('', 'Query', 'Edit', 'Admin'))," +
              "is_managed INTEGER NOT NULL DEFAULT 0 CHECK (is_managed IN (0, 1))," +
              "created_at TEXT NOT NULL," +
              "updated_at TEXT NOT NULL," +
              "UNIQUE (data_source_id, subject_kind, subject_id));" +
              "INSERT INTO grafana_data_source_permission " +
              "(id, organization_id, data_source_id, data_source_uid, subject_kind, subject_id, permission, is_managed, created_at, updated_at) " +
              "SELECT legacy.id, legacy.organization_id, source.id, source.uid, legacy.subject_kind, legacy.subject_id, " +
              "legacy.permission, " + managedColumn + ", legacy.created_at, legacy.updated_at " +
              "FROM grafana_data_source_permission_legacy legacy " + dataSourceJoin + ";" +
              "DROP TABLE grafana_data_source_permission_legacy;" +
              "CREATE INDEX grafana_data_source_permission_subject_idx " +
              "ON grafana_data_source_permission(organization_id, subject_kind, subject_id);",
            );
          }
        });
      } finally {
        this.database.exec("PRAGMA foreign_keys = ON");
      }
    }
    this.database.run(
      "UPDATE grafana_data_source_permission SET is_managed = 1 WHERE subject_kind IN ('user', 'team', 'serviceAccount') AND is_managed = 0",
    );
    this.database.run(
      `UPDATE grafana_data_source_permission
       SET is_managed = 1
       WHERE subject_kind = 'role' AND (
         created_at <> updated_at
         OR (subject_id = 'Viewer' AND permission <> 'Query')
         OR (subject_id = 'Editor' AND permission <> 'Query')
         OR (subject_id = 'Admin' AND permission <> 'Admin')
       )`,
    );
    const migrationTime = new Date().toISOString();
    for (const role of ["Viewer", "Editor", "Admin"] as const) {
      this.database.run(
        `INSERT OR IGNORE INTO grafana_data_source_permission
          (organization_id, data_source_id, data_source_uid, subject_kind, subject_id, permission, created_at, updated_at)
         SELECT organization_id, id, uid, 'role', ?, ?, ?, ? FROM grafana_data_source`,
        role,
        role === "Admin" ? "Admin" : "Query",
        migrationTime,
        migrationTime,
      );
    }
  }

  list(organizationId: number): DataSourceRecord[] {
    return this.database.all<StoredDataSourceRow>(
      "SELECT * FROM grafana_data_source WHERE organization_id = ? ORDER BY is_default DESC, name COLLATE NOCASE, id",
      organizationId,
    ).map((row) => this.toRecord(row));
  }

  getById(id: number, organizationId: number): DataSourceRecord | null {
    const row = this.database.get<StoredDataSourceRow>(
      "SELECT * FROM grafana_data_source WHERE id = ? AND organization_id = ?",
      id,
      organizationId,
    );
    return row ? this.toRecord(row) : null;
  }

  getByUid(uid: string, organizationId: number): DataSourceRecord | null {
    return this.getByUidAndType(uid, organizationId);
  }

  getByUidAndType(uid: string, organizationId: number, type?: string): DataSourceRecord | null {
    const rows = type === undefined
      ? this.database.all<StoredDataSourceRow>(
        "SELECT * FROM grafana_data_source WHERE uid = ? AND organization_id = ? ORDER BY id LIMIT 2",
        uid,
        organizationId,
      )
      : this.database.all<StoredDataSourceRow>(
        "SELECT * FROM grafana_data_source WHERE uid = ? AND organization_id = ? AND type = ? ORDER BY id LIMIT 2",
        uid,
        organizationId,
        type,
      );
    return rows.length === 1 && rows[0] ? this.toRecord(rows[0]) : null;
  }

  listByUid(uid: string, organizationId: number): DataSourceRecord[] {
    return this.database.all<StoredDataSourceRow>(
      "SELECT * FROM grafana_data_source WHERE uid = ? AND organization_id = ? ORDER BY id",
      uid,
      organizationId,
    ).map((row) => this.toRecord(row));
  }

  getByName(name: string, organizationId: number): DataSourceRecord | null {
    const row = this.database.get<StoredDataSourceRow>(
      "SELECT * FROM grafana_data_source WHERE name = ? COLLATE NOCASE AND organization_id = ?",
      name,
      organizationId,
    );
    return row ? this.toRecord(row) : null;
  }

  listAccessGrants(uid: string, organizationId: number, dataSourceType?: string): DataSourceAccessGrant[] {
    const dataSource = this.resolveByUid(uid, organizationId, dataSourceType);
    return this.database.all<StoredDataSourceAccessGrantRow>(
      `SELECT permission.id, permission.organization_id, source.id AS data_source_id,
              source.uid AS data_source_uid, permission.subject_kind, permission.subject_id,
              permission.permission, permission.is_managed, permission.created_at, permission.updated_at
       FROM grafana_data_source_permission permission
       JOIN grafana_data_source source ON source.id = permission.data_source_id
       WHERE permission.organization_id = ? AND permission.data_source_id = ?
       ORDER BY permission.subject_kind, permission.subject_id`,
      organizationId,
      dataSource?.id ?? 0,
    ).map((row) => {
      const common = {
        id: row.id,
        organizationId: row.organization_id,
        dataSourceUid: row.data_source_uid,
        isManaged: row.is_managed === 1,
        permission: row.permission,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
      if (row.subject_kind === "role") {
        return { ...common, subjectKind: "role", subjectId: row.subject_id as "Viewer" | "Editor" | "Admin" };
      }
      return { ...common, subjectKind: row.subject_kind, subjectId: Number(row.subject_id) };
    });
  }

  setAccessGrant(
    uid: string,
    organizationId: number,
    grant: DataSourceAccessGrantInput,
    isManaged = true,
    dataSourceType?: string,
  ): DataSourceAccessGrant[] {
    const dataSource = this.resolveByUid(uid, organizationId, dataSourceType);
    const now = new Date().toISOString();
    this.database.run(
      `INSERT INTO grafana_data_source_permission
        (organization_id, data_source_id, data_source_uid, subject_kind, subject_id, permission, is_managed, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (data_source_id, subject_kind, subject_id)
       DO UPDATE SET permission = excluded.permission, is_managed = excluded.is_managed, updated_at = excluded.updated_at`,
      organizationId,
      dataSource.id,
      dataSource.uid,
      grant.subjectKind,
      String(grant.subjectId),
      grant.permission,
      isManaged ? 1 : 0,
      now,
      now,
    );
    return this.listAccessGrants(uid, organizationId, dataSource.type);
  }

  deleteAccessGrant(
    uid: string,
    organizationId: number,
    subject: DataSourceAccessSubject,
    dataSourceType?: string,
  ): DataSourceAccessGrant[] {
    const dataSource = this.resolveByUid(uid, organizationId, dataSourceType);
    this.database.run(
      `DELETE FROM grafana_data_source_permission
       WHERE organization_id = ? AND data_source_id = ? AND subject_kind = ? AND subject_id = ?`,
      organizationId,
      dataSource.id,
      subject.subjectKind,
      String(subject.subjectId),
    );
    return this.listAccessGrants(uid, organizationId, dataSource.type);
  }

  create(organizationId: number, input: DataSourceInput): DataSourceRecord {
    const values = this.cleanInput(input);
    const uid = values.uid || randomBytes(9).toString("base64url");
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(uid)) {
      throw new DataSourceStoreError(400, "BadRequest", "uid must contain 1 to 40 letters, numbers, underscores, or hyphens", { field: "uid" });
    }
    const secureValues = stringMap(input.secureJsonData, "secureJsonData");
    const encryptedSecrets = this.encryptSecrets(secureValues);
    const now = new Date().toISOString();
    try {
      const id = this.database.transaction(() => {
        const firstDataSource = !this.database.get<{ id: number }>(
          "SELECT id FROM grafana_data_source WHERE organization_id = ? LIMIT 1",
          organizationId,
        );
        const isDefault = values.isDefault || firstDataSource;
        if (isDefault) {
          this.database.run("UPDATE grafana_data_source SET is_default = 0 WHERE organization_id = ?", organizationId);
        }
        const id = Number(this.database.run(
          `INSERT INTO grafana_data_source
            (uid, organization_id, name, type, access, url, user, database_name, basic_auth,
             basic_auth_user, with_credentials, is_default, json_data, secure_json_data, version,
             labels_json, annotations_json, read_only, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
          uid,
          organizationId,
          values.name,
          values.type,
          values.access,
          values.url,
          values.user,
          values.database,
          values.basicAuth ? 1 : 0,
          values.basicAuthUser,
          values.withCredentials ? 1 : 0,
          isDefault ? 1 : 0,
          JSON.stringify(values.jsonData),
          JSON.stringify(encryptedSecrets),
          JSON.stringify(values.labels),
          JSON.stringify(values.annotations),
          values.readOnly ? 1 : 0,
          now,
          now,
        ).lastInsertRowid);
        for (const role of ["Viewer", "Editor", "Admin"] as const) {
          this.database.run(
            `INSERT INTO grafana_data_source_permission
              (organization_id, data_source_id, data_source_uid, subject_kind, subject_id, permission, created_at, updated_at)
             VALUES (?, ?, ?, 'role', ?, ?, ?, ?)`,
            organizationId,
            id,
            uid,
            role,
            role === "Admin" ? "Admin" : "Query",
            now,
            now,
          );
        }
        return id;
      });
      const dataSource = this.getById(id, organizationId);
      if (!dataSource) {
        throw new Error("Created data source could not be read from the database");
      }
      return dataSource;
    } catch (error) {
      this.rethrowConflict(error, values.name);
    }
  }

  update(
    uid: string,
    organizationId: number,
    input: DataSourceInput,
    expectedVersion?: number,
    dataSourceType?: string,
  ): DataSourceRecord {
    const existing = this.resolveByUid(uid, organizationId, dataSourceType);
    if (expectedVersion !== undefined && (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)) {
      throw new DataSourceStoreError(400, "BadRequest", "expectedVersion must be a positive safe integer", { field: "expectedVersion" });
    }
    if (existing.readOnly) {
      throw new DataSourceStoreError(403, "Forbidden", "Cannot update read-only data source", { uid });
    }
    if (input.uid !== undefined && input.uid !== uid) {
      throw new DataSourceStoreError(400, "BadRequest", "UID in the payload must match the UID in the URL", { field: "uid" });
    }
    if (input.version !== undefined && input.version < existing.version) {
      throw new DataSourceStoreError(409, "Conflict", "Data source has already been updated. Reload and try again.", {
        expectedVersion: input.version,
        actualVersion: existing.version,
      });
    }
    const values = this.cleanInput(input, existing);
    const encryptedSecrets = { ...this.encryptedSecretsForUid(uid, organizationId, existing.type) };
    for (const key of values.removeSecureJsonData) {
      delete encryptedSecrets[key];
    }
    Object.assign(encryptedSecrets, this.encryptSecrets(stringMap(input.secureJsonData, "secureJsonData")));
    const now = new Date().toISOString();
    try {
      this.database.transaction(() => {
        const current = this.database.get<{ version: number; read_only: number }>(
          "SELECT version, read_only FROM grafana_data_source WHERE id = ? AND organization_id = ?",
          existing.id,
          organizationId,
        );
        if (!current) {
          throw new DataSourceStoreError(404, "NotFound", "Data source not found", { uid });
        }
        if (current.read_only === 1) {
          throw new DataSourceStoreError(403, "Forbidden", "Cannot update read-only data source", { uid });
        }
        if (expectedVersion !== undefined && current.version !== expectedVersion) {
          throw new DataSourceStoreError(409, "Conflict", "The data source resourceVersion does not match the current version", {
            expectedVersion,
            actualVersion: current.version,
          });
        }
        if (values.isDefault) {
          this.database.run("UPDATE grafana_data_source SET is_default = 0 WHERE organization_id = ?", organizationId);
        }
        const updateResult = this.database.run(
          `UPDATE grafana_data_source SET name = ?, type = ?, access = ?, url = ?, user = ?,
            database_name = ?, basic_auth = ?, basic_auth_user = ?, with_credentials = ?, is_default = ?,
            json_data = ?, secure_json_data = ?, labels_json = ?, annotations_json = ?, read_only = ?,
            version = version + 1, updated_at = ?
           WHERE id = ? AND organization_id = ?${expectedVersion === undefined ? "" : " AND version = ?"}`,
          values.name,
          values.type,
          values.access,
          values.url,
          values.user,
          values.database,
          values.basicAuth ? 1 : 0,
          values.basicAuthUser,
          values.withCredentials ? 1 : 0,
          values.isDefault ? 1 : 0,
          JSON.stringify(values.jsonData),
          JSON.stringify(encryptedSecrets),
          JSON.stringify(values.labels),
          JSON.stringify(values.annotations),
          values.readOnly ? 1 : 0,
          now,
          existing.id,
          organizationId,
          ...(expectedVersion === undefined ? [] : [expectedVersion]),
        );
        if (expectedVersion !== undefined && updateResult.changes !== 1) {
          throw new DataSourceStoreError(409, "Conflict", "The data source resourceVersion does not match the current version", {
            expectedVersion,
            actualVersion: this.getById(existing.id, organizationId)?.version,
          });
        }
      });
      return this.getById(existing.id, organizationId)!;
    } catch (error) {
      this.rethrowConflict(error, values.name);
    }
  }

  delete(uid: string, organizationId: number, dataSourceType?: string): DataSourceRecord {
    const existing = this.resolveByUid(uid, organizationId, dataSourceType);
    if (existing.readOnly) {
      throw new DataSourceStoreError(403, "Forbidden", "Cannot delete read-only data source", { uid });
    }
    this.database.run("DELETE FROM grafana_data_source WHERE id = ? AND organization_id = ?", existing.id, organizationId);
    return existing;
  }

  deleteCollection(dataSourceKeys: Array<number | string>, organizationId: number): DataSourceRecord[] {
    const records = dataSourceKeys
      .map((key) => typeof key === "number" ? this.getById(key, organizationId) : this.getByUid(key, organizationId))
      .filter((record): record is DataSourceRecord => Boolean(record));
    const readOnly = records.find((record) => record.readOnly);
    if (readOnly) {
      throw new DataSourceStoreError(403, "Forbidden", `Cannot delete read-only data source ${readOnly.uid}`, { uid: readOnly.uid });
    }
    this.database.transaction(() => {
      for (const record of records) {
        this.database.run("DELETE FROM grafana_data_source WHERE id = ? AND organization_id = ?", record.id, organizationId);
      }
    });
    return records;
  }

  decryptedSecureJsonData(uid: string, organizationId: number, dataSourceType?: string): Record<string, string> {
    const encrypted = this.encryptedSecretsForUid(uid, organizationId, dataSourceType);
    const decrypted: Record<string, string> = {};
    for (const [key, value] of Object.entries(encrypted)) {
      decrypted[key] = this.decryptSecret(value);
    }
    return decrypted;
  }

  private cleanInput(input: DataSourceInput, existing?: DataSourceRecord) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new DataSourceStoreError(400, "BadRequest", "The request body must be an object");
    }
    const name = requiredText(input.name ?? existing?.name, "name", 190);
    const type = requiredText(input.type ?? existing?.type, "type", 255);
    const access = stringValue(input.access, "access", existing?.access ?? "proxy", 16);
    if (access !== "proxy" && access !== "direct") {
      throw new DataSourceStoreError(400, "BadRequest", "access must be proxy or direct", { field: "access" });
    }
    for (const field of ["basicAuth", "withCredentials", "isDefault", "readOnly"] as const) {
      if (input[field] !== undefined && typeof input[field] !== "boolean") {
        throw new DataSourceStoreError(400, "BadRequest", `${field} must be a boolean`, { field });
      }
    }
    if (input.uid !== undefined && typeof input.uid !== "string") {
      throw new DataSourceStoreError(400, "BadRequest", "uid must be a string", { field: "uid" });
    }
    if (input.removeSecureJsonData !== undefined &&
        (!Array.isArray(input.removeSecureJsonData) || input.removeSecureJsonData.some((key) => typeof key !== "string"))) {
      throw new DataSourceStoreError(400, "BadRequest", "removeSecureJsonData must be an array of strings", { field: "removeSecureJsonData" });
    }
    const json = input.jsonData === undefined && existing ? existing.jsonData : jsonData(input.jsonData);
    return {
      uid: input.uid ?? existing?.uid,
      name,
      type,
      access: access as "proxy" | "direct",
      url: stringValue(input.url, "url", existing?.url ?? "", 4_096),
      user: stringValue(input.user, "user", existing?.user ?? "", 1_024),
      database: stringValue(input.database, "database", existing?.database ?? "", 1_024),
      basicAuth: input.basicAuth ?? existing?.basicAuth ?? false,
      basicAuthUser: stringValue(input.basicAuthUser, "basicAuthUser", existing?.basicAuthUser ?? "", 1_024),
      withCredentials: input.withCredentials ?? existing?.withCredentials ?? false,
      isDefault: input.isDefault ?? existing?.isDefault ?? false,
      jsonData: json,
      labels: input.labels === undefined ? existing?.labels ?? {} : stringMap(input.labels, "labels"),
      annotations: input.annotations === undefined ? existing?.annotations ?? {} : stringMap(input.annotations, "annotations"),
      removeSecureJsonData: input.removeSecureJsonData ?? [],
      readOnly: input.readOnly ?? existing?.readOnly ?? false,
      version: input.version,
    };
  }

  private encryptSecrets(secrets: Record<string, string>): Record<string, string> {
    const encrypted: Record<string, string> = {};
    for (const [key, value] of Object.entries(secrets)) {
      if (!this.encryptionKey) {
        throw new DataSourceStoreError(503, "Unavailable", "Set GRAFANA_TYPESCRIPT_SECRET_KEY to store secure data-source fields");
      }
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", this.encryptionKey, iv);
      const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      encrypted[key] = `v1:${iv.toString("base64url")}:${cipher.getAuthTag().toString("base64url")}:${ciphertext.toString("base64url")}`;
    }
    return encrypted;
  }

  private decryptSecret(value: string): string {
    if (!this.encryptionKey) {
      throw new DataSourceStoreError(503, "Unavailable", "Set GRAFANA_TYPESCRIPT_SECRET_KEY to read secure data-source fields");
    }
    try {
      const [version, ivText, authTagText, ciphertextText] = value.split(":");
      if (version !== "v1" || !ivText || !authTagText || ciphertextText === undefined) {
        throw new Error("invalid format");
      }
      const decipher = createDecipheriv("aes-256-gcm", this.encryptionKey, Buffer.from(ivText, "base64url"));
      decipher.setAuthTag(Buffer.from(authTagText, "base64url"));
      return Buffer.concat([decipher.update(Buffer.from(ciphertextText, "base64url")), decipher.final()]).toString("utf8");
    } catch {
      throw new DataSourceStoreError(500, "InternalError", "A secure data-source field could not be decrypted");
    }
  }

  private encryptedSecretsForUid(uid: string, organizationId: number, dataSourceType?: string): Record<string, string> {
    const dataSource = this.resolveByUid(uid, organizationId, dataSourceType);
    const row = this.database.get<{ secure_json_data: string }>(
      "SELECT secure_json_data FROM grafana_data_source WHERE id = ? AND organization_id = ?",
      dataSource.id,
      organizationId,
    );
    if (!row) throw new DataSourceStoreError(404, "NotFound", "Data source not found", { uid });
    return JSON.parse(row.secure_json_data) as Record<string, string>;
  }

  private resolveByUid(uid: string, organizationId: number, dataSourceType?: string): DataSourceRecord {
    const dataSource = this.getByUidAndType(uid, organizationId, dataSourceType);
    if (!dataSource) {
      const matches = this.listByUid(uid, organizationId);
      if (matches.length > 1 && dataSourceType === undefined) {
        throw new DataSourceStoreError(400, "BadRequest", "ds_type is required when a data-source UID is shared", { field: "ds_type", uid });
      }
      throw new DataSourceStoreError(404, "NotFound", "Data source not found", { uid, ...(dataSourceType ? { type: dataSourceType } : {}) });
    }
    return dataSource;
  }

  private toRecord(row: StoredDataSourceRow): DataSourceRecord {
    const secureFields = JSON.parse(row.secure_json_data) as Record<string, string>;
    return {
      id: row.id,
      uid: row.uid,
      organizationId: row.organization_id,
      name: row.name,
      type: row.type,
      typeLogoUrl: "",
      access: row.access,
      url: row.url,
      user: row.user,
      database: row.database_name,
      basicAuth: row.basic_auth === 1,
      basicAuthUser: row.basic_auth_user,
      withCredentials: row.with_credentials === 1,
      isDefault: row.is_default === 1,
      jsonData: JSON.parse(row.json_data) as Record<string, unknown>,
      labels: JSON.parse(row.labels_json) as Record<string, string>,
      annotations: JSON.parse(row.annotations_json) as Record<string, string>,
      secureJsonFields: Object.fromEntries(Object.keys(secureFields).map((key) => [key, true])),
      version: row.version,
      readOnly: row.read_only === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private rethrowConflict(error: unknown, name: string): never {
    if (error instanceof DataSourceStoreError) {
      throw error;
    }
    if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
      throw new DataSourceStoreError(409, "Conflict", `A data source named or identified as ${name} already exists`, { name });
    }
    throw error;
  }
}

export { DataSourceStoreError } from "../error-definitions.js";
