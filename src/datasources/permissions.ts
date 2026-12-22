import type { AuthenticatedIdentity } from "../identity/authentication.js";
import type { TeamStore } from "../identity/team-store.js";
import type { DataSourcePermission, DataSourceRecord, DataSourceStore } from "./store.js";

export type DataSourceAccessAction = "read" | "query" | "write" | "delete" | "permissionsRead" | "permissionsWrite";

export const dataSourcePermissionRank: Record<DataSourcePermission, number> = { Query: 1, Edit: 2, Admin: 3 };

export function dataSourcePermissionActions(permission: DataSourcePermission | ""): string[] {
  if (permission === "") return [];
  const actions = ["datasources:read", "datasources:query"];
  if (dataSourcePermissionRank[permission] >= dataSourcePermissionRank.Edit) {
    actions.push("datasources:write", "datasources:delete");
  }
  if (permission === "Admin") {
    actions.push("datasources.permissions:read", "datasources.permissions:write");
  }
  return actions;
}

export function effectiveDataSourcePermission(
  dataSources: DataSourceStore,
  teams: TeamStore | undefined,
  identity: AuthenticatedIdentity,
  dataSource: DataSourceRecord,
): number {
  if (identity.user.serverAdmin || identity.user.organizationRole === "Admin") {
    return dataSourcePermissionRank.Admin;
  }
  const grants = dataSources.listAccessGrants(dataSource.uid, dataSource.organizationId, dataSource.type);
  const roleGrant = grants.find((grant) => grant.subjectKind === "role" && grant.subjectId === identity.user.organizationRole);
  let rank = roleGrant
    ? roleGrant.permission === "" ? 0 : dataSourcePermissionRank[roleGrant.permission]
    : identity.user.organizationRole === "Editor" || identity.user.organizationRole === "Viewer" ? dataSourcePermissionRank.Query : 0;
  const userTeamIds = identity.method === "service-account"
    ? new Set<number>()
    : new Set(teams?.listTeamsForUser(identity.user.organizationId, identity.user.id).map((team) => team.id) ?? []);

  for (const grant of grants) {
    const matchesUser = grant.subjectKind === "user" && identity.method !== "service-account" && grant.subjectId === identity.user.id;
    const matchesServiceAccount = grant.subjectKind === "serviceAccount" && identity.method === "service-account" && grant.subjectId === identity.user.id;
    const matchesTeam = grant.subjectKind === "team" && userTeamIds.has(grant.subjectId);
    if ((matchesUser || matchesServiceAccount || matchesTeam) && grant.permission && dataSourcePermissionRank[grant.permission] > rank) {
      rank = dataSourcePermissionRank[grant.permission];
    }
  }
  return rank;
}

export function dataSourceAccessAllowed(
  dataSources: DataSourceStore,
  teams: TeamStore | undefined,
  identity: AuthenticatedIdentity,
  dataSource: DataSourceRecord,
  action: DataSourceAccessAction,
): boolean {
  const level = effectiveDataSourcePermission(dataSources, teams, identity, dataSource);
  const required = action === "read" || action === "query" ? 1
    : action === "write" || action === "delete" ? 2 : 3;
  return level >= required;
}
