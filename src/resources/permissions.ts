import type { AuthenticatedIdentity } from "../identity/authentication.js";
import type { TeamStore } from "../identity/team-store.js";
import type { ApiResource, ResourceAccessGrant, ResourceDefinition, ResourceStore } from "./resource-store.js";

export type ResourcePermissionAction = "read" | "write" | "admin";
export type EffectivePermissionLevel = 0 | 1 | 2 | 4;

const folderAnnotation = "grafana.app/folder";
const generalFolderUid = "general";

interface PermissionSource {
  grants(definition: ResourceDefinition, name: string): readonly ResourceAccessGrant[];
  parentFolderUid(folderUid: string): string | undefined;
  userTeamIds(): ReadonlySet<number>;
}

function rolePermission(identity: AuthenticatedIdentity): EffectivePermissionLevel {
  if (identity.user.serverAdmin || identity.user.organizationRole === "Admin") {
    return 4;
  }
  if (identity.user.organizationRole === "None") {
    return 0;
  }
  return identity.user.organizationRole === "Editor" ? 2 : 1;
}

/** A resource at the top level has no folder annotation, or one that names the General folder. */
function namedFolderUid(folderUid: string | undefined): string | undefined {
  return folderUid && folderUid !== generalFolderUid ? folderUid : undefined;
}

/** The folder whose permissions a resource inherits. Dashboards outside any folder inherit from General. */
function inheritedFolderUids(definition: ResourceDefinition, resource: ApiResource | null): string[] {
  const isDashboard = definition.group === "dashboard.grafana.app" && definition.resource === "dashboards";
  const folderUid = namedFolderUid(resource?.metadata.annotations[folderAnnotation]) ?? (isDashboard ? generalFolderUid : undefined);
  return folderUid ? [folderUid] : [];
}

function folderUidsNearestFirst(
  startUids: readonly string[],
  parentFolderUid: (folderUid: string) => string | undefined,
): string[] {
  const visited = new Set(startUids);
  let current = startUids.at(-1);
  while (current) {
    current = namedFolderUid(parentFolderUid(current));
    if (!current || visited.has(current)) {
      break;
    }
    visited.add(current);
  }
  return [...visited];
}

function grantedPermission(
  grants: readonly ResourceAccessGrant[],
  identity: AuthenticatedIdentity,
  source: PermissionSource,
  defaultLevel: EffectivePermissionLevel,
): EffectivePermissionLevel {
  const isUser = identity.method !== "service-account";
  let level = defaultLevel;
  for (const grant of grants) {
    const matches = grant.subjectKind === "role"
      ? grant.subjectId === identity.user.organizationRole
      : grant.subjectKind === "user"
        ? isUser && grant.subjectId === identity.user.id
        : isUser && source.userTeamIds().has(grant.subjectId);
    if (matches && grant.permission > level) {
      level = grant.permission;
    }
  }
  return level;
}

interface AccessGrants {
  own: readonly ResourceAccessGrant[];
  inherited: readonly ResourceAccessGrant[];
  /** Whether the organization role gives access too. */
  roleDefaultsApply: boolean;
}

/**
 * Grants add up along the folder chain. The access that comes with the organization role belongs to the
 * top of the chain, and grants that are stored there replace it. The top is the outermost folder, or the
 * resource itself when it is in no folder. A dashboard outside any folder shares the top with General.
 */
function collectAccessGrants(
  source: Pick<PermissionSource, "grants" | "parentFolderUid">,
  definition: ResourceDefinition,
  folderDefinition: ResourceDefinition,
  name: string,
  folderUids: readonly string[],
): AccessGrants {
  const own = source.grants(definition, name);
  const grantsByFolder = folderUidsNearestFirst(folderUids, (uid) => source.parentFolderUid(uid))
    .map((uid) => source.grants(folderDefinition, uid));
  const isOutsideFolders = folderUids.length === 0 || folderUids[0] === generalFolderUid;
  return {
    own,
    inherited: grantsByFolder.flat(),
    roleDefaultsApply: !grantsByFolder.at(-1)?.length && (!isOutsideFolders || own.length === 0),
  };
}

function resolvePermission(
  source: PermissionSource,
  identity: AuthenticatedIdentity,
  definition: ResourceDefinition,
  folderDefinition: ResourceDefinition,
  name: string,
  folderUids: () => readonly string[],
): EffectivePermissionLevel {
  const roleLevel = rolePermission(identity);
  if (roleLevel === 4) {
    return roleLevel;
  }
  const { own, inherited, roleDefaultsApply } = collectAccessGrants(source, definition, folderDefinition, name, folderUids());
  return grantedPermission([...own, ...inherited], identity, source, roleDefaultsApply ? roleLevel : 0);
}

function storedPermissionSource(
  store: ResourceStore,
  folderDefinition: ResourceDefinition,
  namespace: string,
  organizationId: number,
): Pick<PermissionSource, "grants" | "parentFolderUid"> {
  return {
    grants: (definition, name) => store.listAccessGrants(definition, namespace, name, organizationId),
    parentFolderUid: (folderUid) =>
      store.get(folderDefinition, namespace, folderUid)?.metadata.annotations[folderAnnotation],
  };
}

export function resourceAccessGrants(
  store: ResourceStore,
  definition: ResourceDefinition,
  folderDefinition: ResourceDefinition,
  resource: ApiResource,
  organizationId: number,
): AccessGrants {
  const source = storedPermissionSource(store, folderDefinition, resource.metadata.namespace, organizationId);
  return collectAccessGrants(source, definition, folderDefinition, resource.metadata.name, inheritedFolderUids(definition, resource));
}

function teamIdsForIdentity(teams: TeamStore | undefined, identity: AuthenticatedIdentity): ReadonlySet<number> {
  return new Set(teams?.listTeamsForUser(identity.user.organizationId, identity.user.id).map((team) => team.id) ?? []);
}

/**
 * `folderUids` lists the folders of a repository file from the outermost to the innermost. It takes
 * the place of the folder that is stored on the resource.
 */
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
): EffectivePermissionLevel {
  let userTeamIds = precomputedUserTeamIds;
  const source: PermissionSource = {
    ...storedPermissionSource(store, folderDefinition, namespace, identity.user.organizationId),
    userTeamIds: () => userTeamIds ??= teamIdsForIdentity(teams, identity),
  };
  return resolvePermission(source, identity, definition, folderDefinition, name, () => folderUids?.length
    ? folderUids.toReversed()
    : inheritedFolderUids(definition, store.get(definition, namespace, name)));
}

export type ResourcePermissionResolver = (definition: ResourceDefinition, resource: ApiResource) => EffectivePermissionLevel;

/**
 * Gives the same answers as `effectiveResourcePermission` for resources that are already loaded, and
 * reads the grants, folder parents and teams once. Use one resolver per request.
 */
export function createResourcePermissionResolver(
  store: ResourceStore,
  teams: TeamStore | undefined,
  identity: AuthenticatedIdentity,
  folderDefinition: ResourceDefinition,
  namespace: string,
): ResourcePermissionResolver {
  let grantsByResource: Map<string, ResourceAccessGrant[]> | undefined;
  let folderParents: Map<string, string> | undefined;
  let userTeamIds: ReadonlySet<number> | undefined;
  const resourceKey = (group: string, resource: string, name: string) => `${group}/${resource}/${name}`;
  const loadGrants = () => {
    const grouped = new Map<string, ResourceAccessGrant[]>();
    for (const grant of store.listNamespaceAccessGrants(namespace, identity.user.organizationId)) {
      const key = resourceKey(grant.group, grant.resource, grant.name);
      const grants = grouped.get(key);
      if (grants) {
        grants.push(grant);
      } else {
        grouped.set(key, [grant]);
      }
    }
    return grouped;
  };
  const source: PermissionSource = {
    grants: (definition, name) =>
      (grantsByResource ??= loadGrants()).get(resourceKey(definition.group, definition.resource, name)) ?? [],
    parentFolderUid: (folderUid) => (folderParents ??= store.listFolderParents(namespace)).get(folderUid),
    userTeamIds: () => userTeamIds ??= teamIdsForIdentity(teams, identity),
  };
  return (definition, resource) => resolvePermission(
    source,
    identity,
    definition,
    folderDefinition,
    resource.metadata.name,
    () => inheritedFolderUids(definition, resource),
  );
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
