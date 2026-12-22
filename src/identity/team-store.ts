import { randomBytes, randomUUID } from "node:crypto";

import type { SqliteDatabase } from "../database/sqlite-database.js";
import { TeamStoreError } from '../error-definitions.js';


export type TeamPermission = "admin" | "member";

export interface TeamMember {
  userId: number;
  uid: string;
  login: string;
  email: string;
  name: string;
  permission: TeamPermission;
  external: boolean;
}

export interface TeamRecord {
  id: number;
  uid: string;
  resourceUid: string;
  organizationId: number;
  title: string;
  email: string;
  provisioned: boolean;
  externalUid: string;
  externalGroups: string[];
  labels: Record<string, string>;
  annotations: Record<string, string>;
  resourceVersion: string;
  generation: number;
  createdAt: string;
  updatedAt: string;
  members: TeamMember[];
}

export interface TeamResourceInput {
  title: string;
  email?: string;
  provisioned?: boolean;
  externalUID?: string;
  externalGroups?: string[];
  members?: Array<{ kind: string; name: string; permission?: string; external?: boolean }>;
}

export { TeamStoreError } from '../error-definitions.js';

interface StoredTeamRow {
  id: number;
  uid: string;
  resource_uid: string;
  organization_id: number;
  title: string;
  email: string;
  provisioned: number;
  external_uid: string;
  external_groups_json: string;
  labels_json: string;
  annotations_json: string;
  resource_version: number;
  generation: number;
  created_at: string;
  updated_at: string;
}

interface StoredMemberRow {
  team_id?: number;
  user_id: number;
  uid: string;
  login: string;
  email: string;
  name: string;
  permission: TeamPermission;
  external: number;
}

interface TeamMetadataInput {
  name?: string;
  generateName?: string;
  resourceVersion?: string;
  labels?: unknown;
  annotations?: unknown;
}

interface TeamSpecValues {
  title: string;
  email: string;
  provisioned: boolean;
  externalUid: string;
  externalGroups: string[];
  members: Array<{ userId: number; permission: TeamPermission; external: boolean }>;
}

const teamSchema = `
  CREATE TABLE grafana_team_revision (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE grafana_team (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uid TEXT NOT NULL,
    resource_uid TEXT NOT NULL,
    organization_id INTEGER NOT NULL REFERENCES grafana_org(id) ON DELETE CASCADE,
    title TEXT NOT NULL COLLATE NOCASE,
    email TEXT NOT NULL DEFAULT '',
    provisioned INTEGER NOT NULL DEFAULT 0 CHECK (provisioned IN (0, 1)),
    external_uid TEXT NOT NULL DEFAULT '',
    external_groups_json TEXT NOT NULL DEFAULT '[]',
    labels_json TEXT NOT NULL DEFAULT '{}',
    annotations_json TEXT NOT NULL DEFAULT '{}',
    resource_version INTEGER NOT NULL,
    generation INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (organization_id, uid),
    UNIQUE (organization_id, title)
  );

  CREATE TABLE grafana_team_member (
    team_id INTEGER NOT NULL REFERENCES grafana_team(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES grafana_user(id) ON DELETE CASCADE,
    permission TEXT NOT NULL CHECK (permission IN ('admin', 'member')),
    external INTEGER NOT NULL DEFAULT 0 CHECK (external IN (0, 1)),
    created_at TEXT NOT NULL,
    PRIMARY KEY (team_id, user_id)
  );

  CREATE INDEX grafana_team_org_title_idx ON grafana_team(organization_id, title COLLATE NOCASE, id);
  CREATE INDEX grafana_team_member_user_id_idx ON grafana_team_member(user_id, team_id);

  CREATE TRIGGER grafana_team_member_org_cleanup
  AFTER DELETE ON grafana_org_user
  BEGIN
    INSERT INTO grafana_team_revision (created_at)
      SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE EXISTS (
        SELECT 1 FROM grafana_team_member AS tm
        JOIN grafana_team AS t ON t.id = tm.team_id
        WHERE tm.user_id = OLD.user_id AND t.organization_id = OLD.organization_id
      );
    UPDATE grafana_team
      SET resource_version = (SELECT MAX(id) FROM grafana_team_revision),
          generation = generation + 1,
          updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE organization_id = OLD.organization_id
        AND id IN (
          SELECT team_id FROM grafana_team_member WHERE user_id = OLD.user_id
        );
    DELETE FROM grafana_team_member
      WHERE user_id = OLD.user_id
        AND team_id IN (SELECT id FROM grafana_team WHERE organization_id = OLD.organization_id);
  END;
`;

const teamSelect = `
  SELECT id, uid, resource_uid, organization_id, title, email, provisioned, external_uid,
    external_groups_json, labels_json, annotations_json, resource_version, generation,
    created_at, updated_at
  FROM grafana_team
`;

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function invalid(message: string, field?: string): never {
  throw new TeamStoreError(400, "Invalid", message, field ? { field } : undefined);
}

function cleanString(value: unknown, field: string, required = false, maximum = 255): string {
  if (value === undefined && !required) {
    return "";
  }
  if (typeof value !== "string") {
    invalid(`${field} must be a string`, field);
  }
  const normalized = value.trim();
  if (required && !normalized) {
    invalid(`${field} is required`, field);
  }
  if (normalized.length > maximum) {
    invalid(`${field} must contain at most ${maximum} characters`, field);
  }
  return normalized;
}

function stringMap(value: unknown, field: string): Record<string, string> {
  if (value === undefined) {
    return {};
  }
  const source = record(value);
  if (!source) {
    invalid(`${field} must be an object`, field);
  }
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(source)) {
    if (typeof entry !== "string") {
      invalid(`${field}.${key} must be a string`, `${field}.${key}`);
    }
    result[key] = entry;
  }
  return result;
}

function normalizedExternalGroups(value: unknown): string[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    invalid("spec.externalGroups must be an array of strings", "spec.externalGroups");
  }
  return [...new Set(value.map((entry) => (entry as string).trim().toLowerCase()).filter(Boolean))].sort();
}

function teamUid(metadata: TeamMetadataInput): string {
  const requestedName = metadata.name ?? (metadata.generateName ? `${metadata.generateName}${randomBytes(6).toString("hex")}` : randomBytes(8).toString("base64url"));
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(requestedName)) {
    invalid("metadata.name must contain 1 to 40 letters, numbers, underscores, or hyphens", "metadata.name");
  }
  return requestedName;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export class TeamStore {
  constructor(private readonly database: SqliteDatabase) {
    this.applyMigration();
  }

  createTeam(organizationId: number, spec: TeamResourceInput, metadata: TeamMetadataInput = {}): TeamRecord {
    const uid = teamUid(metadata);
    const values = this.cleanSpec(organizationId, spec);
    const labels = stringMap(metadata.labels, "metadata.labels");
    const annotations = stringMap(metadata.annotations, "metadata.annotations");
    const now = new Date().toISOString();
    try {
      const id = this.database.transaction(() => {
        const revision = this.nextRevision(now);
        const inserted = this.database.run(
          `INSERT INTO grafana_team
            (uid, resource_uid, organization_id, title, email, provisioned, external_uid,
             external_groups_json, labels_json, annotations_json, resource_version, generation, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
          uid,
          randomUUID(),
          organizationId,
          values.title,
          values.email,
          values.provisioned ? 1 : 0,
          values.externalUid,
          JSON.stringify(values.externalGroups),
          JSON.stringify(labels),
          JSON.stringify(annotations),
          revision,
          now,
          now,
        );
        const teamId = Number(inserted.lastInsertRowid);
        this.replaceMembers(teamId, values.members, now);
        return teamId;
      });
      return this.getTeamById(organizationId, id)!;
    } catch (error) {
      if (error instanceof TeamStoreError) {
        throw error;
      }
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        throw new TeamStoreError(409, "AlreadyExists", `A team named ${values.title} already exists`, { title: values.title });
      }
      throw error;
    }
  }

  replaceTeam(
    organizationId: number,
    uid: string,
    spec: TeamResourceInput,
    metadata: TeamMetadataInput = {},
  ): { team: TeamRecord; created: boolean } {
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(uid)) {
      invalid("metadata.name must contain 1 to 40 letters, numbers, underscores, or hyphens", "metadata.name");
    }
    if (metadata.name !== undefined && metadata.name !== uid) {
      invalid("metadata.name must match the team UID in the URL", "metadata.name");
    }
    const values = this.cleanSpec(organizationId, spec);
    const labels = stringMap(metadata.labels, "metadata.labels");
    const annotations = stringMap(metadata.annotations, "metadata.annotations");
    try {
      const result = this.database.transaction(() => {
        const existing = this.database.get<StoredTeamRow>(
          `${teamSelect} WHERE organization_id = ? AND uid = ?`,
          organizationId,
          uid,
        );
        if (!existing) {
          if (metadata.resourceVersion !== undefined) {
            throw new TeamStoreError(409, "Conflict", `Team ${uid} does not exist`, { name: uid });
          }
          const now = new Date().toISOString();
          const revision = this.nextRevision(now);
          const inserted = this.database.run(
            `INSERT INTO grafana_team
              (uid, resource_uid, organization_id, title, email, provisioned, external_uid,
               external_groups_json, labels_json, annotations_json, resource_version, generation, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
            uid,
            randomUUID(),
            organizationId,
            values.title,
            values.email,
            values.provisioned ? 1 : 0,
            values.externalUid,
            JSON.stringify(values.externalGroups),
            JSON.stringify(labels),
            JSON.stringify(annotations),
            revision,
            now,
            now,
          );
          this.replaceMembers(Number(inserted.lastInsertRowid), values.members, now);
          return { created: true, id: Number(inserted.lastInsertRowid) };
        }

        if (metadata.resourceVersion !== undefined && metadata.resourceVersion !== String(existing.resource_version)) {
          throw new TeamStoreError(409, "Conflict", `Team ${uid} has changed`, {
            name: uid,
            expectedResourceVersion: metadata.resourceVersion,
            actualResourceVersion: String(existing.resource_version),
          });
        }
        const currentMembers = this.memberSpec(existing.id);
        const previousSpec = {
          title: existing.title,
          email: existing.email,
          provisioned: existing.provisioned === 1,
          externalUID: existing.external_uid,
          externalGroups: JSON.parse(existing.external_groups_json) as string[],
          members: currentMembers,
        };
        const nextSpec = {
          title: values.title,
          email: values.email,
          provisioned: values.provisioned,
          externalUID: values.externalUid,
          externalGroups: values.externalGroups,
          members: values.members.map((member) => ({
            kind: "user",
            name: this.userUid(member.userId),
            permission: member.permission,
            external: member.external,
          })),
        };
        const membersChanged = stableJson(currentMembers) !== stableJson(nextSpec.members);
        const specChanged = stableJson(previousSpec) !== stableJson(nextSpec);
        const labelsChanged = stableJson(JSON.parse(existing.labels_json)) !== stableJson(labels);
        const annotationsChanged = stableJson(JSON.parse(existing.annotations_json)) !== stableJson(annotations);
        if (!specChanged && !labelsChanged && !annotationsChanged) {
          return { created: false, id: existing.id };
        }
        const now = new Date().toISOString();
        const revision = this.nextRevision(now);
        this.database.run(
          `UPDATE grafana_team SET title = ?, email = ?, provisioned = ?, external_uid = ?,
            external_groups_json = ?, labels_json = ?, annotations_json = ?, resource_version = ?,
            generation = ?, updated_at = ? WHERE id = ?`,
          values.title,
          values.email,
          values.provisioned ? 1 : 0,
          values.externalUid,
          JSON.stringify(values.externalGroups),
          JSON.stringify(labels),
          JSON.stringify(annotations),
          revision,
          existing.generation + (specChanged ? 1 : 0),
          now,
          existing.id,
        );
        if (membersChanged) {
          this.replaceMembers(existing.id, values.members, now);
        }
        return { created: false, id: existing.id };
      });
      const team = this.getTeamById(organizationId, result.id);
      if (!team) {
        throw new Error(`Updated team ${uid} could not be read from the database`);
      }
      return { team, created: result.created };
    } catch (error) {
      if (error instanceof TeamStoreError) {
        throw error;
      }
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        throw new TeamStoreError(409, "AlreadyExists", `A team named ${values.title} already exists`, { title: values.title });
      }
      throw error;
    }
  }

  getTeamById(organizationId: number, id: number): TeamRecord | null {
    const row = this.database.get<StoredTeamRow>(
      `${teamSelect} WHERE organization_id = ? AND id = ?`,
      organizationId,
      id,
    );
    return row ? this.toTeam(row) : null;
  }

  getTeamByUid(organizationId: number, uid: string): TeamRecord | null {
    const row = this.database.get<StoredTeamRow>(
      `${teamSelect} WHERE organization_id = ? AND uid = ?`,
      organizationId,
      uid,
    );
    return row ? this.toTeam(row) : null;
  }

  getTeamByTitle(organizationId: number, title: string): TeamRecord | null {
    const row = this.database.get<StoredTeamRow>(
      `${teamSelect} WHERE organization_id = ? AND title = ? COLLATE NOCASE`,
      organizationId,
      title.trim(),
    );
    return row ? this.toTeam(row) : null;
  }

  listTeams(
    organizationId: number,
    options: { query?: string; name?: string; sort?: string; memberUserId?: number; offset?: number; limit?: number } = {},
  ): { teams: TeamRecord[]; totalCount: number } {
    const query = options.query?.trim() ?? "";
    const name = options.name?.trim() ?? "";
    const search = `%${query.replaceAll("!", "!!").replaceAll("%", "!%").replaceAll("_", "!_")}%`;
    const where = ["organization_id = ?"];
    const parameters: unknown[] = [organizationId];
    if (name) {
      where.push("title = ? COLLATE NOCASE");
      parameters.push(name);
    } else if (query) {
      where.push("title LIKE ? ESCAPE '!' COLLATE NOCASE");
      parameters.push(search);
    }
    if (options.memberUserId !== undefined) {
      where.push("id IN (SELECT team_id FROM grafana_team_member WHERE user_id = ?)");
      parameters.push(options.memberUserId);
    }
    const sortFields: Record<string, string> = {
      "name-asc": "title COLLATE NOCASE ASC, id ASC",
      "name-desc": "title COLLATE NOCASE DESC, id DESC",
      "email-asc": "email COLLATE NOCASE ASC, title COLLATE NOCASE ASC, id ASC",
      "email-desc": "email COLLATE NOCASE DESC, title COLLATE NOCASE ASC, id ASC",
      "memberCount-asc": "(SELECT COUNT(*) FROM grafana_team_member WHERE team_id = grafana_team.id) ASC, title COLLATE NOCASE ASC, id ASC",
      "memberCount-desc": "(SELECT COUNT(*) FROM grafana_team_member WHERE team_id = grafana_team.id) DESC, title COLLATE NOCASE ASC, id ASC",
      title: "title COLLATE NOCASE ASC, id ASC",
      "-title": "title COLLATE NOCASE DESC, id DESC",
      email: "email COLLATE NOCASE ASC, title COLLATE NOCASE ASC, id ASC",
      "-email": "email COLLATE NOCASE DESC, title COLLATE NOCASE ASC, id ASC",
    };
    const sort = options.sort?.trim() ?? "name-asc";
    const orderBy = sortFields[sort];
    if (!orderBy) {
      throw new TeamStoreError(400, "BadRequest", "sort contains an unsupported option", { sort });
    }
    const whereSql = where.join(" AND ");
    const totalCount = this.database.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM grafana_team WHERE ${whereSql}`,
      ...parameters,
    )?.count ?? 0;
    const rows = this.database.all<StoredTeamRow>(
      `${teamSelect} WHERE ${whereSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
      ...parameters,
      options.limit ?? 1_000,
      options.offset ?? 0,
    );
    const membersByTeamId = new Map<number, TeamMember[]>();
    for (let start = 0; start < rows.length; start += 500) {
      const batch = rows.slice(start, start + 500);
      const memberRows = this.database.all<StoredMemberRow>(
        `SELECT tm.team_id, u.id AS user_id, u.uid, u.login, u.email, u.name, tm.permission, tm.external
         FROM grafana_team_member AS tm
         JOIN grafana_user AS u ON u.id = tm.user_id
         WHERE tm.team_id IN (${batch.map(() => "?").join(",")})
         ORDER BY tm.team_id, u.login COLLATE NOCASE, u.id`,
        ...batch.map((team) => team.id),
      );
      for (const member of memberRows) {
        const teamMembers = membersByTeamId.get(member.team_id!) ?? [];
        teamMembers.push(this.toMember(member));
        membersByTeamId.set(member.team_id!, teamMembers);
      }
    }
    return {
      teams: rows.map((row) => this.toTeam(row, membersByTeamId.get(row.id) ?? [])),
      totalCount,
    };
  }

  listTeamsForUser(organizationId: number, userId: number): TeamRecord[] {
    return this.listTeams(organizationId, { memberUserId: userId, limit: 1_000 }).teams;
  }

  listTeamUIDsForUser(organizationId: number, userId: number): string[] {
    return this.database.all<{ uid: string }>(
      `SELECT t.uid
        FROM grafana_team AS t
        JOIN grafana_team_member AS tm ON tm.team_id = t.id
        WHERE t.organization_id = ? AND tm.user_id = ?
        ORDER BY t.uid`,
      organizationId,
      userId,
    ).map(({ uid }) => uid);
  }

  hasMember(teamId: number, userId: number): boolean {
    return this.database.get<{ team_id: number }>(
      "SELECT team_id FROM grafana_team_member WHERE team_id = ? AND user_id = ?",
      teamId,
      userId,
    ) !== undefined;
  }

  userBelongsToOrganization(organizationId: number, userId: number): boolean {
    return this.database.get<{ user_id: number }>(
      "SELECT user_id FROM grafana_org_user WHERE organization_id = ? AND user_id = ?",
      organizationId,
      userId,
    ) !== undefined;
  }

  listMembers(organizationId: number, teamUid: string): TeamMember[] {
    const team = this.database.get<{ id: number }>(
      "SELECT id FROM grafana_team WHERE organization_id = ? AND uid = ?",
      organizationId,
      teamUid,
    );
    if (!team) {
      throw new TeamStoreError(404, "NotFound", `Team ${teamUid} was not found`, { uid: teamUid });
    }
    return this.membersForTeam(team.id);
  }

  addMember(organizationId: number, teamUid: string, userId: number, permission: TeamPermission = "member"): TeamRecord {
    const team = this.requireTeamByUid(organizationId, teamUid);
    const now = new Date().toISOString();
    this.database.transaction(() => {
      this.ensureUserInOrganization(userId, organizationId);
      const existing = this.database.get<{ permission: TeamPermission; external: number }>(
        "SELECT permission, external FROM grafana_team_member WHERE team_id = ? AND user_id = ?",
        team.id,
        userId,
      );
      if (existing && (existing.permission === permission || (existing.permission === "admin" && permission === "member"))) {
        return;
      }
      this.database.run(
        `INSERT INTO grafana_team_member (team_id, user_id, permission, external, created_at)
          VALUES (?, ?, ?, 0, ?)
          ON CONFLICT(team_id, user_id) DO UPDATE SET permission = excluded.permission, external = 0`,
        team.id,
        userId,
        permission,
        now,
      );
      this.touchTeam(team.id, true, now);
    });
    return this.getTeamById(organizationId, team.id)!;
  }

  addMemberByIdentity(organizationId: number, teamUid: string, identity: string, permission: TeamPermission = "member"): TeamRecord {
    const userId = this.resolveOrganizationUser(identity, organizationId);
    if (userId === null) {
      throw new TeamStoreError(404, "NotFound", `User ${identity} was not found in organization ${organizationId}`, { user: identity });
    }
    return this.addMember(organizationId, teamUid, userId, permission);
  }

  removeMember(organizationId: number, teamUid: string, userId: number): TeamRecord {
    const team = this.requireTeamByUid(organizationId, teamUid);
    const removed = this.database.transaction(() => {
      const result = this.database.run(
        "DELETE FROM grafana_team_member WHERE team_id = ? AND user_id = ?",
        team.id,
        userId,
      );
      if (result.changes > 0) {
        this.touchTeam(team.id, true, new Date().toISOString());
      }
      return result.changes;
    });
    if (removed === 0) {
      throw new TeamStoreError(404, "NotFound", `User ${userId} is not a member of team ${teamUid}`, { userId, teamUid });
    }
    return this.getTeamById(organizationId, team.id)!;
  }

  replaceLegacyMembers(organizationId: number, teamUid: string, members: string[], admins: string[]): TeamRecord {
    const team = this.requireTeamByUid(organizationId, teamUid);
    const memberIds = members.map((identity) => this.requiredOrganizationUser(identity, organizationId));
    const adminIds = admins.map((identity) => this.requiredOrganizationUser(identity, organizationId));
    const permissionById = new Map<number, TeamPermission>();
    for (const userId of memberIds) {
      permissionById.set(userId, "member");
    }
    for (const userId of adminIds) {
      permissionById.set(userId, "admin");
    }
    this.database.transaction(() => {
      const now = new Date().toISOString();
      const existing = this.database.all<{ user_id: number }>(
        "SELECT user_id FROM grafana_team_member WHERE team_id = ? AND external = 0",
        team.id,
      );
      const unchanged = existing.length === permissionById.size && existing.every(({ user_id }) => {
        const current = this.database.get<{ permission: TeamPermission }>(
          "SELECT permission FROM grafana_team_member WHERE team_id = ? AND user_id = ?",
          team.id,
          user_id,
        );
        return current?.permission === permissionById.get(user_id);
      });
      if (unchanged) {
        return;
      }
      this.database.run("DELETE FROM grafana_team_member WHERE team_id = ? AND external = 0", team.id);
      for (const [userId, permission] of permissionById) {
        this.database.run(
          `INSERT INTO grafana_team_member (team_id, user_id, permission, external, created_at)
            VALUES (?, ?, ?, 0, ?)`,
          team.id,
          userId,
          permission,
          now,
        );
      }
      this.touchTeam(team.id, true, now);
    });
    return this.getTeamById(organizationId, team.id)!;
  }

  addExternalGroup(organizationId: number, teamUid: string, groupId: string): TeamRecord {
    const team = this.requireTeamByUid(organizationId, teamUid);
    const normalized = cleanString(groupId, "groupId", true, 512).toLowerCase();
    if (team.externalGroups.includes(normalized)) {
      throw new TeamStoreError(400, "BadRequest", "Group is already added to this team", { groupId: normalized });
    }
    return this.replaceTeam(organizationId, teamUid, {
      title: team.title,
      email: team.email,
      provisioned: team.provisioned,
      externalUID: team.externalUid,
      externalGroups: [...team.externalGroups, normalized],
      members: team.members.map((member) => ({
        kind: "user",
        name: member.uid,
        permission: member.permission,
        external: member.external,
      })),
    }, {
      name: team.uid,
      resourceVersion: team.resourceVersion,
      labels: team.labels,
      annotations: team.annotations,
    }).team;
  }

  removeExternalGroup(organizationId: number, teamUid: string, groupId: string): TeamRecord {
    const team = this.requireTeamByUid(organizationId, teamUid);
    const normalized = cleanString(groupId, "groupId", true, 512).toLowerCase();
    if (!team.externalGroups.includes(normalized)) {
      throw new TeamStoreError(404, "NotFound", `Group ${normalized} was not found on team ${teamUid}`, { groupId: normalized });
    }
    return this.replaceTeam(organizationId, teamUid, {
      title: team.title,
      email: team.email,
      provisioned: team.provisioned,
      externalUID: team.externalUid,
      externalGroups: team.externalGroups.filter((group) => group !== normalized),
      members: team.members.map((member) => ({
        kind: "user",
        name: member.uid,
        permission: member.permission,
        external: member.external,
      })),
    }, {
      name: team.uid,
      resourceVersion: team.resourceVersion,
      labels: team.labels,
      annotations: team.annotations,
    }).team;
  }

  deleteTeam(organizationId: number, identifier: number | string): TeamRecord {
    const team = typeof identifier === "number"
      ? this.getTeamById(organizationId, identifier)
      : this.getTeamByUid(organizationId, identifier);
    if (!team) {
      throw new TeamStoreError(404, "NotFound", `Team ${identifier} was not found`, { teamId: identifier });
    }
    this.database.transaction(() => {
      this.database.run("DELETE FROM grafana_team WHERE organization_id = ? AND id = ?", organizationId, team.id);
      this.nextRevision(new Date().toISOString());
    });
    return team;
  }

  latestResourceVersion(): string {
    return String(this.database.get<{ version: number }>(
      "SELECT COALESCE(MAX(id), 0) AS version FROM grafana_team_revision",
    )?.version ?? 0);
  }

  private cleanSpec(organizationId: number, spec: TeamResourceInput): TeamSpecValues {
    const source = record(spec);
    if (!source) {
      invalid("spec must be an object", "spec");
    }
    const title = cleanString(source.title, "spec.title", true, 190);
    const email = cleanString(source.email, "spec.email", false, 320);
    const provisioned = source.provisioned ?? false;
    if (typeof provisioned !== "boolean") {
      invalid("spec.provisioned must be a boolean", "spec.provisioned");
    }
    const externalUid = cleanString(source.externalUID, "spec.externalUID", false, 255);
    const externalGroups = normalizedExternalGroups(source.externalGroups);
    const requestedMembers = source.members ?? [];
    if (!Array.isArray(requestedMembers)) {
      invalid("spec.members must be an array", "spec.members");
    }
    const memberByUser = new Map<number, { userId: number; permission: TeamPermission; external: boolean }>();
    for (const [index, entry] of requestedMembers.entries()) {
      const member = record(entry);
      if (!member || member.kind !== "user" || typeof member.name !== "string" || !member.name.trim()) {
        invalid(`spec.members[${index}] must reference a user UID`, `spec.members[${index}]`);
      }
      const permission = member.permission ?? "member";
      if (permission !== "admin" && permission !== "member") {
        invalid(`spec.members[${index}].permission must be admin or member`, `spec.members[${index}].permission`);
      }
      if (member.external !== undefined && typeof member.external !== "boolean") {
        invalid(`spec.members[${index}].external must be a boolean`, `spec.members[${index}].external`);
      }
      const userId = this.resolveOrganizationUser(member.name, organizationId);
      if (userId === null) {
        throw new TeamStoreError(400, "Invalid", `User ${member.name} is not a member of organization ${organizationId}`, {
          field: `spec.members[${index}].name`,
        });
      }
      memberByUser.set(userId, { userId, permission, external: member.external === true });
    }
    return { title, email, provisioned, externalUid, externalGroups, members: [...memberByUser.values()] };
  }

  private replaceMembers(teamId: number, members: TeamSpecValues["members"], now: string): void {
    this.database.run("DELETE FROM grafana_team_member WHERE team_id = ?", teamId);
    for (const member of members) {
      this.database.run(
        `INSERT INTO grafana_team_member (team_id, user_id, permission, external, created_at)
          VALUES (?, ?, ?, ?, ?)`,
        teamId,
        member.userId,
        member.permission,
        member.external ? 1 : 0,
        now,
      );
    }
  }

  private memberSpec(teamId: number): Array<{ kind: string; name: string; permission: TeamPermission; external: boolean }> {
    return this.membersForTeam(teamId).map((member) => ({
      kind: "user",
      name: member.uid,
      permission: member.permission,
      external: member.external,
    }));
  }

  private userUid(userId: number): string {
    const row = this.database.get<{ uid: string }>("SELECT uid FROM grafana_user WHERE id = ?", userId);
    if (!row) {
      throw new TeamStoreError(404, "NotFound", `User ${userId} was not found`, { userId });
    }
    return row.uid;
  }

  private resolveOrganizationUser(identity: string, organizationId: number): number | null {
    const row = this.database.get<{ id: number }>(
      `SELECT u.id FROM grafana_user AS u
       JOIN grafana_org_user AS ou ON ou.user_id = u.id AND ou.organization_id = ?
       WHERE u.uid = ? OR u.login = ? COLLATE NOCASE OR u.email = ? COLLATE NOCASE`,
      organizationId,
      identity.trim(),
      identity.trim(),
      identity.trim(),
    );
    return row?.id ?? null;
  }

  private requiredOrganizationUser(identity: string, organizationId: number): number {
    const userId = this.resolveOrganizationUser(identity, organizationId);
    if (userId === null) {
      throw new TeamStoreError(404, "NotFound", `User ${identity} was not found in organization ${organizationId}`, { user: identity });
    }
    return userId;
  }

  private ensureUserInOrganization(userId: number, organizationId: number): void {
    if (!this.database.get<{ user_id: number }>(
      "SELECT user_id FROM grafana_org_user WHERE user_id = ? AND organization_id = ?",
      userId,
      organizationId,
    )) {
      throw new TeamStoreError(404, "NotFound", `User ${userId} was not found in organization ${organizationId}`, {
        userId,
        organizationId,
      });
    }
  }

  private requireTeamByUid(organizationId: number, uid: string): TeamRecord {
    const team = this.getTeamByUid(organizationId, uid);
    if (!team) {
      throw new TeamStoreError(404, "NotFound", `Team ${uid} was not found`, { uid });
    }
    return team;
  }

  private membersForTeam(teamId: number): TeamMember[] {
    return this.database.all<StoredMemberRow>(
      `SELECT tm.team_id, u.id AS user_id, u.uid, u.login, u.email, u.name, tm.permission, tm.external
       FROM grafana_team_member AS tm
       JOIN grafana_user AS u ON u.id = tm.user_id
       WHERE tm.team_id = ? ORDER BY u.login COLLATE NOCASE, u.id`,
      teamId,
    ).map((row) => this.toMember(row));
  }

  private toMember(row: StoredMemberRow): TeamMember {
    return {
      userId: row.user_id,
      uid: row.uid,
      login: row.login,
      email: row.email,
      name: row.name,
      permission: row.permission,
      external: row.external === 1,
    };
  }

  private toTeam(row: StoredTeamRow, members?: TeamMember[]): TeamRecord {
    return {
      id: row.id,
      uid: row.uid,
      resourceUid: row.resource_uid,
      organizationId: row.organization_id,
      title: row.title,
      email: row.email,
      provisioned: row.provisioned === 1,
      externalUid: row.external_uid,
      externalGroups: JSON.parse(row.external_groups_json) as string[],
      labels: JSON.parse(row.labels_json) as Record<string, string>,
      annotations: JSON.parse(row.annotations_json) as Record<string, string>,
      resourceVersion: String(row.resource_version),
      generation: row.generation,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      members: members ?? this.membersForTeam(row.id),
    };
  }

  private touchTeam(teamId: number, specChanged: boolean, updatedAt: string): void {
    const team = this.database.get<{ generation: number }>("SELECT generation FROM grafana_team WHERE id = ?", teamId);
    if (!team) {
      return;
    }
    const revision = this.nextRevision(updatedAt);
    this.database.run(
      "UPDATE grafana_team SET resource_version = ?, generation = ?, updated_at = ? WHERE id = ?",
      revision,
      team.generation + (specChanged ? 1 : 0),
      updatedAt,
      teamId,
    );
  }

  private nextRevision(createdAt: string): number {
    return Number(this.database.run(
      "INSERT INTO grafana_team_revision (created_at) VALUES (?)",
      createdAt,
    ).lastInsertRowid);
  }

  private applyMigration(): void {
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS grafana_team_schema_migration (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);
    const version = this.database.get<{ version: number }>(
      "SELECT MAX(version) AS version FROM grafana_team_schema_migration",
    )?.version ?? 0;
    if (version < 1) {
      this.database.transaction(() => {
        this.database.exec(teamSchema);
        this.database.run(
          "INSERT INTO grafana_team_schema_migration (version, applied_at) VALUES (?, ?)",
          1,
          new Date().toISOString(),
        );
      });
    }
  }
}
