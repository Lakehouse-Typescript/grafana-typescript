import type { DataSourceStore } from "../datasources/store.js";
import type { SqliteDatabase } from "../database/sqlite-database.js";
import { UserStoreError } from "./user-store.js";
import type { UserStore } from "./user-store.js";
import type { ResourceStore } from "../resources/resource-store.js";

export type LegacyQuotaScope = "global" | "org" | "user";

export interface LegacyQuotaDTO {
  org_id?: number;
  user_id?: number;
  target: string;
  limit: number;
  used: number;
}

interface QuotaDefinition {
  target: string;
  defaultLimit: number;
  used: () => number;
}

interface StoredQuotaOverride {
  target: string;
  quota_limit: number;
}

export class LegacyQuotaStore {
  constructor(private readonly database: SqliteDatabase) {
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS grafana_legacy_quota (
        scope TEXT NOT NULL CHECK (scope IN ('org', 'user')),
        scope_id INTEGER NOT NULL CHECK (scope_id > 0),
        target TEXT NOT NULL,
        quota_limit INTEGER NOT NULL CHECK (quota_limit >= -1),
        updated_at TEXT NOT NULL,
        PRIMARY KEY (scope, scope_id, target)
      );
    `);
  }

  listOverrides(scope: Exclude<LegacyQuotaScope, "global">, scopeId: number): Map<string, number> {
    return new Map(this.database.all<StoredQuotaOverride>(
      "SELECT target, quota_limit FROM grafana_legacy_quota WHERE scope = ? AND scope_id = ?",
      scope,
      scopeId,
    ).map((row) => [row.target, row.quota_limit]));
  }

  setOverride(scope: Exclude<LegacyQuotaScope, "global">, scopeId: number, target: string, limit: number): void {
    this.database.run(
      `INSERT INTO grafana_legacy_quota (scope, scope_id, target, quota_limit, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(scope, scope_id, target) DO UPDATE SET
          quota_limit = excluded.quota_limit,
          updated_at = excluded.updated_at`,
      scope,
      scopeId,
      target,
      limit,
      new Date().toISOString(),
    );
  }
}

export class LegacyQuotaService {
  constructor(
    private readonly enabled: boolean,
    private readonly store: LegacyQuotaStore,
    private readonly users: UserStore,
    private readonly resources?: ResourceStore,
    private readonly dataSources?: DataSourceStore,
  ) {}

  getOrganizationQuotas(organizationId: number): LegacyQuotaDTO[] {
    if (!this.users.hasOrganization(organizationId)) {
      throw new UserStoreError(404, "NotFound", `Organization ${organizationId} was not found`, { orgId: organizationId });
    }
    return this.list("org", organizationId);
  }

  getUserQuotas(userId: number): LegacyQuotaDTO[] {
    if (!this.users.getById(userId)) {
      throw new UserStoreError(404, "NotFound", `User ${userId} was not found`, { userId });
    }
    return this.list("user", userId);
  }

  updateOrganizationQuota(organizationId: number, target: string, limit: number): void {
    this.update("org", organizationId, target, limit);
  }

  updateUserQuota(userId: number, target: string, limit: number): void {
    this.update("user", userId, target, limit);
  }

  assertOrganizationQuotaAvailable(organizationId: number, target: string): void {
    this.assertQuotaAvailable("org", organizationId, target);
  }

  assertUserQuotaAvailable(userId: number, target: string): void {
    this.assertQuotaAvailable("user", userId, target);
  }

  assertGlobalQuotaAvailable(target: string): void {
    this.assertQuotaAvailable("global", 0, target);
  }

  private list(scope: LegacyQuotaScope, scopeId: number): LegacyQuotaDTO[] {
    this.assertEnabled();
    const definitions = this.definitions(scope, scopeId);
    const overrides = scope === "global" ? new Map<string, number>() : this.store.listOverrides(scope, scopeId);
    return definitions.map((definition) => ({
      ...(scope === "org" ? { org_id: scopeId } : {}),
      ...(scope === "user" ? { user_id: scopeId } : {}),
      target: definition.target,
      limit: overrides.get(definition.target) ?? definition.defaultLimit,
      used: definition.used(),
    }));
  }

  private update(scope: Exclude<LegacyQuotaScope, "global">, scopeId: number, target: string, limit: number): void {
    this.assertEnabled();
    if (scope === "org" && !this.users.hasOrganization(scopeId)) {
      throw new UserStoreError(404, "NotFound", `Organization ${scopeId} was not found`, { orgId: scopeId });
    }
    if (scope === "user" && !this.users.getById(scopeId)) {
      throw new UserStoreError(404, "NotFound", `User ${scopeId} was not found`, { userId: scopeId });
    }
    if (!Number.isSafeInteger(limit) || limit < -1) {
      throw new UserStoreError(400, "BadRequest", "limit must be a safe integer greater than or equal to -1", { field: "limit" });
    }
    const definition = this.definitions(scope, scopeId).find((entry) => entry.target === target);
    if (!definition) {
      throw new UserStoreError(400, "BadRequest", `Quota target ${target} is not available for ${scope} scope`, { target, scope });
    }
    this.store.setOverride(scope, scopeId, target, limit);
  }

  private assertQuotaAvailable(scope: LegacyQuotaScope, scopeId: number, target: string): void {
    if (!this.enabled) {
      return;
    }
    const definition = this.definitions(scope, scopeId).find((entry) => entry.target === target);
    if (!definition) {
      return;
    }
    const overrides = scope === "global" ? new Map<string, number>() : this.store.listOverrides(scope, scopeId);
    const limit = overrides.get(target) ?? definition.defaultLimit;
    if (limit >= 0 && definition.used() >= limit) {
      throw new UserStoreError(403, "Forbidden", `Quota reached for ${target}`, {
        target,
        limit,
        used: definition.used(),
      });
    }
  }

  private definitions(scope: LegacyQuotaScope, scopeId: number): QuotaDefinition[] {
    if (scope === "global") {
      return [
        { target: "org", defaultLimit: -1, used: () => this.users.listOrganizations().totalCount },
        { target: "user", defaultLimit: -1, used: () => this.users.listUsers().totalCount },
      ];
    }
    if (scope === "user") {
      return [{
        target: "org",
        defaultLimit: 10,
        used: () => this.users.getOrganizationsForUser(scopeId).length,
      }];
    }

    const namespace = scopeId === 1 ? "default" : `org-${scopeId}`;
    return [
      { target: "user", defaultLimit: 10, used: () => this.users.listOrganizationUsers(scopeId).length },
      {
        target: "dashboard",
        defaultLimit: 100,
        used: () => this.resources?.count("dashboard.grafana.app", "dashboards", namespace) ?? 0,
      },
      {
        target: "data_source",
        defaultLimit: 10,
        used: () => this.dataSources?.list(scopeId).length ?? 0,
      },
      {
        target: "api_key",
        defaultLimit: 10,
        used: () => 0,
      },
      {
        target: "alert_rule",
        defaultLimit: 100,
        used: () => this.resources?.count("rules.alerting.grafana.app", "alertrules", namespace) ?? 0,
      },
    ];
  }

  private assertEnabled(): void {
    if (!this.enabled) {
      throw new UserStoreError(403, "Forbidden", "Quotas not enabled");
    }
  }
}
