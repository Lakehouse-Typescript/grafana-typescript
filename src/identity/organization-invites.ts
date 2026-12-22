import { randomBytes } from "node:crypto";

import type { SqliteDatabase } from "../database/sqlite-database.js";
import type { OrganizationRole } from "./user-store.js";

export interface OrganizationInvite {
  id: number;
  code: string;
  organizationId: number;
  email: string;
  name: string;
  role: OrganizationRole;
  invitedByUserId: number;
  invitedByType: "user" | "service-account";
  invitedByName: string;
  invitedByLogin: string;
  invitedByEmail: string;
  status: "InvitePending" | "Completed" | "Revoked" | "Expired";
  emailSentAt: number | null;
  createdAt: number;
  expiresAt: number;
}

interface StoredOrganizationInvite extends OrganizationInvite {
  organization_id: number;
  invited_by_user_id: number;
  invited_by_type: "user" | "service-account";
  invited_by_name: string;
  invited_by_login: string;
  invited_by_email: string;
  email_sent_at: number | null;
  created_at: number;
  expires_at: number;
}

function organizationInvite(row: StoredOrganizationInvite): OrganizationInvite {
  return {
    id: row.id,
    code: row.code,
    organizationId: row.organization_id,
    email: row.email,
    name: row.name,
    role: row.role,
    invitedByUserId: row.invited_by_user_id,
    invitedByType: row.invited_by_type,
    invitedByName: row.invited_by_name,
    invitedByLogin: row.invited_by_login,
    invitedByEmail: row.invited_by_email,
    status: row.status,
    emailSentAt: row.email_sent_at,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

export class OrganizationInviteStore {
  constructor(private readonly database: SqliteDatabase) {
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS grafana_organization_invite (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT NOT NULL UNIQUE,
        organization_id INTEGER NOT NULL REFERENCES grafana_org(id) ON DELETE CASCADE,
        email TEXT NOT NULL COLLATE NOCASE,
        name TEXT NOT NULL DEFAULT '',
        role TEXT NOT NULL CHECK (role IN ('Admin', 'Editor', 'Viewer')),
        invited_by_user_id INTEGER NOT NULL,
        invited_by_type TEXT NOT NULL DEFAULT 'user' CHECK (invited_by_type IN ('user', 'service-account')),
        invited_by_name TEXT NOT NULL DEFAULT '',
        invited_by_login TEXT NOT NULL DEFAULT '',
        invited_by_email TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK (status IN ('InvitePending', 'Completed', 'Revoked', 'Expired')),
        email_sent_at INTEGER,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS grafana_organization_invite_org_idx
        ON grafana_organization_invite(organization_id, status, created_at);
      CREATE INDEX IF NOT EXISTS grafana_organization_invite_email_idx
        ON grafana_organization_invite(email, status, expires_at);
    `);
    const columns = new Set(this.database.all<{ name: string }>("PRAGMA table_info(grafana_organization_invite)").map((column) => column.name));
    if (!columns.has("invited_by_type")) {
      this.database.exec("ALTER TABLE grafana_organization_invite ADD COLUMN invited_by_type TEXT NOT NULL DEFAULT 'user'");
    }
    if (!columns.has("invited_by_name")) {
      this.database.exec("ALTER TABLE grafana_organization_invite ADD COLUMN invited_by_name TEXT NOT NULL DEFAULT ''");
    }
    if (!columns.has("invited_by_login")) {
      this.database.exec("ALTER TABLE grafana_organization_invite ADD COLUMN invited_by_login TEXT NOT NULL DEFAULT ''");
    }
    if (!columns.has("invited_by_email")) {
      this.database.exec("ALTER TABLE grafana_organization_invite ADD COLUMN invited_by_email TEXT NOT NULL DEFAULT ''");
    }
  }

  create(
    input: {
      organizationId: number;
      email: string;
      name: string;
      role: OrganizationRole;
      invitedByUserId: number;
      invitedByType?: "user" | "service-account";
      invitedByName?: string;
      invitedByLogin?: string;
      invitedByEmail?: string;
    },
    lifetimeMs: number,
    now = Date.now(),
  ): OrganizationInvite {
    if (!Number.isSafeInteger(lifetimeMs) || lifetimeMs <= 0) {
      throw new RangeError("Organization invite lifetime must be a positive safe integer");
    }
    const code = randomBytes(24).toString("base64url");
    const expiresAt = now + lifetimeMs;
    const result = this.database.run(
      `INSERT INTO grafana_organization_invite
        (code, organization_id, email, name, role, invited_by_user_id, invited_by_type,
          invited_by_name, invited_by_login, invited_by_email, status, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'InvitePending', ?, ?)`,
      code,
      input.organizationId,
      input.email,
      input.name,
      input.role,
      input.invitedByUserId,
      input.invitedByType ?? "user",
      input.invitedByName ?? "",
      input.invitedByLogin ?? "",
      input.invitedByEmail ?? "",
      now,
      expiresAt,
    );
    const invite = this.getByCode(code, now);
    if (!invite) {
      throw new Error("Created organization invite could not be read from the database");
    }
    return { ...invite, id: Number(result.lastInsertRowid) };
  }

  getByCode(code: string, now = Date.now()): OrganizationInvite | null {
    const row = this.database.get<StoredOrganizationInvite>(
      `SELECT id, code, organization_id, email, name, role, invited_by_user_id, invited_by_type,
          invited_by_name, invited_by_login, invited_by_email, status, email_sent_at, created_at, expires_at
        FROM grafana_organization_invite WHERE code = ? AND expires_at > ?`,
      code,
      now,
    );
    return row ? organizationInvite(row) : null;
  }

  listPending(organizationId: number, now = Date.now()): OrganizationInvite[] {
    return this.database.all<StoredOrganizationInvite>(
      `SELECT id, code, organization_id, email, name, role, invited_by_user_id, invited_by_type,
          invited_by_name, invited_by_login, invited_by_email, status, email_sent_at, created_at, expires_at
        FROM grafana_organization_invite
        WHERE organization_id = ? AND status = 'InvitePending' AND expires_at > ?
        ORDER BY created_at, id`,
      organizationId,
      now,
    ).map(organizationInvite);
  }

  listPendingByEmail(email: string, now = Date.now()): OrganizationInvite[] {
    return this.database.all<StoredOrganizationInvite>(
      `SELECT id, code, organization_id, email, name, role, invited_by_user_id, invited_by_type,
          invited_by_name, invited_by_login, invited_by_email, status, email_sent_at, created_at, expires_at
        FROM grafana_organization_invite
        WHERE email = ? COLLATE NOCASE AND status = 'InvitePending' AND expires_at > ?
        ORDER BY created_at, id`,
      email,
      now,
    ).map(organizationInvite);
  }

  markEmailSent(code: string, now = Date.now()): boolean {
    return this.database.run(
      `UPDATE grafana_organization_invite SET email_sent_at = ?
        WHERE code = ? AND status = 'InvitePending' AND expires_at > ?`,
      now,
      code,
      now,
    ).changes === 1;
  }

  updateStatus(code: string, status: "Completed" | "Revoked", now = Date.now()): boolean {
    return this.database.run(
      `UPDATE grafana_organization_invite SET status = ?
        WHERE code = ? AND status = 'InvitePending' AND expires_at > ?`,
      status,
      code,
      now,
    ).changes === 1;
  }
}

export interface OrganizationInviteEmailProvider {
  sendOrganizationInvite(input: {
    email: string;
    name: string;
    organizationName: string;
    invitedBy: string;
    role: OrganizationRole;
    code: string;
    inviteUrl: string;
  }): Promise<void>;

  sendExistingUserInvitation(input: {
    email: string;
    name: string;
    organizationName: string;
    invitedBy: string;
  }): Promise<void>;
}
