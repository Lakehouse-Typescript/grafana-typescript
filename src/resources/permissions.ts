import type { AuthenticatedIdentity } from "../identity/authentication.js";
import type { TeamStore } from "../identity/team-store.js";
import type { ResourceDefinition, ResourceStore } from "./resource-store.js";

export type ResourcePermissionAction = "read" | "write" | "admin";

function rolePermission(identity: AuthenticatedIdentity): 0 | 1 | 2 | 4 {
  if (identity.user.serverAdmin || identity.user.organizationRole === "Admin") {
    return 4;
  }
  if (identity.user.organizationRole === "None") {
    return 0;
  }
  return identity.user.organizationRole === "Editor" ? 2 : 1;
}

export function effectiveResourcePermission(
  store: ResourceStore,
  teams: TeamStore | undefined,
  identity: AuthenticatedIdentity,
  definition: ResourceDefinition,
  folderDefinition: ResourceDefinition,
  namespace: string,
  name: string,
  precomputedUserTeamIds?: ReadonlySet<number>,
  folderUids?: readonly string[],
): 0 | 1 | 2 | 4 {
  let level: 0 | 1 | 2 | 4 = rolePermission(identity);
  const isUser = identity.method !== "service-account";
  const userTeamIds = isUser
    ? precomputedUserTeamIds ?? new Set(teams?.listTeamsForUser(identity.user.organizationId, identity.user.id).map((team) => team.id) ?? [])
    : new Set<number>();
  const applyGrants = (grantDefinition: ResourceDefinition, grantName: string) => {
    for (const grant of store.listAccessGrants(
      grantDefinition,
      namespace,
      grantName,
      identity.user.organizationId,
    )) {
      const matches = grant.subjectKind === "role"
        ? grant.subjectId === identity.user.organizationRole
        : grant.subjectKind === "user"
          ? isUser && grant.subjectId === identity.user.id
          : isUser && userTeamIds.has(grant.subjectId);
      if (matches && grant.permission > level) {
        level = grant.permission;
      }
    }
  };

  applyGrants(definition, name);

  const isFolder = definition.group === folderDefinition.group && definition.resource === folderDefinition.resource;
  const isDashboard = definition.group === "dashboard.grafana.app" && definition.resource === "dashboards";
  let folderUid: string | undefined = isFolder
    ? name
    : folderUids?.length
      ? undefined
      : store.get(definition, namespace, name)?.metadata.annotations["grafana.app/folder"] || (isDashboard ? "general" : undefined);
  const visited = new Set<string>();
  while (folderUid && !visited.has(folderUid)) {
    visited.add(folderUid);
    applyGrants(folderDefinition, folderUid);
    folderUid = store.get(folderDefinition, namespace, folderUid)?.metadata.annotations["grafana.app/folder"];
  }
  for (const pathFolderUid of folderUids ?? []) {
    folderUid = pathFolderUid;
    while (folderUid && !visited.has(folderUid)) {
      visited.add(folderUid);
      applyGrants(folderDefinition, folderUid);
      folderUid = store.get(folderDefinition, namespace, folderUid)?.metadata.annotations["grafana.app/folder"];
    }
  }
  return level;
}

export function permissionAllows(level: number, action: ResourcePermissionAction): boolean {
  return level >= (action === "read" ? 1 : action === "write" ? 2 : 4);
}

export function dashboardAccessInfo(level: number, title: string, uid: string): Record<string, unknown> {
  const slug = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || "dashboard";
  const canEdit = permissionAllows(level, "write");
  return {
    slug,
    url: `/d/${uid}/${slug}`,
    isPublic: false,
    canSave: canEdit,
    canEdit,
    canAdmin: permissionAllows(level, "admin"),
    canStar: true,
    canDelete: canEdit,
    annotationsPermissions: { dashboard: { canAdd: canEdit, canEdit, canDelete: canEdit } },
  };
}
