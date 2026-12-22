import type { FastifyInstance, FastifyRequest } from "fastify";

interface ApiGroupVersion {
  version: string;
  preferred: boolean;
}

interface ApiGroupDefinition {
  name: string;
  versions: ApiGroupVersion[];
}

interface ApiResourceListItem {
  name: string;
  singularName?: string;
  namespaced?: boolean;
  kind?: string;
  verbs?: string[];
  shortNames?: string[];
  categories?: string[];
}

interface ApiResourceListBody {
  resources?: ApiResourceListItem[];
}

export interface ApiDiscoveryOptions {
  resourceApisAvailable: boolean;
  identityApisAvailable: boolean;
  dataSourceApiAvailable: boolean;
  dataSourcePluginTypes?: string[];
  globalSearchAvailable?: boolean;
  globalHybridSearchAvailable?: boolean;
  historianApiAvailable?: boolean;
  provisioningApiAvailable?: boolean;
  liveApiAvailable?: boolean;
}

function configuredGroups(options: ApiDiscoveryOptions): ApiGroupDefinition[] {
  const groups: ApiGroupDefinition[] = [];
  if (options.resourceApisAvailable) {
    groups.push(
      { name: "advisor.grafana.app", versions: [{ version: "v0alpha1", preferred: true }] },
      { name: "annotation.grafana.app", versions: [{ version: "v1beta1", preferred: true }, { version: "v0alpha1", preferred: false }] },
      { name: "collections.grafana.app", versions: [{ version: "v1alpha1", preferred: true }] },
      { name: "correlations.grafana.app", versions: [{ version: "v0alpha1", preferred: true }] },
      { name: "dashboard.grafana.app", versions: [{ version: "v2", preferred: true }, { version: "v2beta1", preferred: false }, { version: "v2alpha1", preferred: false }, { version: "v1beta1", preferred: false }, { version: "v0alpha1", preferred: false }] },
      { name: "folder.grafana.app", versions: [{ version: "v1", preferred: true }, { version: "v1beta1", preferred: false }] },
      { name: "investigations.grafana.app", versions: [{ version: "v0alpha1", preferred: true }] },
      { name: "logsdrilldown.grafana.app", versions: [{ version: "v1beta1", preferred: true }, { version: "v1alpha1", preferred: false }] },
      { name: "notifications.alerting.grafana.app", versions: [{ version: "v1beta1", preferred: true }, { version: "v0alpha1", preferred: false }] },
      { name: "playlist.grafana.app", versions: [{ version: "v1", preferred: true }, { version: "v0alpha1", preferred: false }] },
      { name: "plugins.grafana.app", versions: [{ version: "v0alpha1", preferred: true }] },
      { name: "preferences.grafana.app", versions: [{ version: "v1", preferred: true }, { version: "v1alpha1", preferred: false }] },
      { name: "quotas.grafana.app", versions: [{ version: "v0alpha1", preferred: true }] },
      { name: "rules.alerting.grafana.app", versions: [{ version: "v1beta1", preferred: true }, { version: "v0alpha1", preferred: false }] },
      { name: "shorturl.grafana.app", versions: [{ version: "v1beta1", preferred: true }] },
      { name: "userstorage.grafana.app", versions: [{ version: "v0alpha1", preferred: true }] },
    );
    if (options.historianApiAvailable) {
      groups.push({ name: "historian.alerting.grafana.app", versions: [{ version: "v0alpha1", preferred: true }] });
    }
    if (options.globalSearchAvailable || options.globalHybridSearchAvailable) {
      groups.push({ name: "search.grafana.app", versions: [{ version: "v0alpha1", preferred: true }] });
    }
  }
  if (options.provisioningApiAvailable) {
    groups.push({
      name: "provisioning.grafana.app",
      versions: [{ version: "v1beta1", preferred: true }, { version: "v0alpha1", preferred: false }],
    });
  }
  if (options.identityApisAvailable) {
    groups.push({ name: "iam.grafana.app", versions: [{ version: "v0alpha1", preferred: true }] });
  }
  if (options.dataSourceApiAvailable) {
    groups.push({ name: "datasource.grafana.app", versions: [{ version: "v0alpha1", preferred: true }] });
    for (const pluginType of options.dataSourcePluginTypes ?? []) {
      groups.push({
        name: `${pluginType}.datasource.grafana.app`,
        versions: [{ version: "v0alpha1", preferred: true }],
      });
    }
  }
  if (options.liveApiAvailable) {
    groups.push({ name: "live.grafana.app", versions: [{ version: "v1alpha1", preferred: true }] });
  }
  return groups.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
}

function groupDocument(group: ApiGroupDefinition): Record<string, unknown> {
  const versions = group.versions.map(({ version }) => ({
    groupVersion: `${group.name}/${version}`,
    version,
  }));
  const preferred = group.versions.find((version) => version.preferred) ?? group.versions[0]!;
  return {
    apiVersion: "v1",
    kind: "APIGroup",
    name: group.name,
    versions,
    preferredVersion: {
      groupVersion: `${group.name}/${preferred.version}`,
      version: preferred.version,
    },
  };
}

function acceptedAggregatedDiscovery(request: FastifyRequest): boolean {
  const accept = request.headers.accept;
  if (typeof accept !== "string") {
    return false;
  }
  return accept.split(",").some((entry) => {
    const [mediaType, ...rawParameters] = entry.split(";").map((part) => part.trim());
    if (mediaType?.toLowerCase() !== "application/json") {
      return false;
    }
    const parameters = new Map<string, string>();
    for (const parameter of rawParameters) {
      const separator = parameter.indexOf("=");
      if (separator < 0) {
        continue;
      }
      const name = parameter.slice(0, separator).trim().toLowerCase();
      const value = parameter.slice(separator + 1).trim().replace(/^"|"$/g, "");
      parameters.set(name, value);
    }
    const quality = Number(parameters.get("q") ?? "1");
    return parameters.get("g") === "apidiscovery.k8s.io" &&
      parameters.get("v") === "v2" &&
      parameters.get("as") === "APIGroupDiscoveryList" &&
      Number.isFinite(quality) && quality > 0;
  });
}

function discoveryResource(
  item: ApiResourceListItem,
): Record<string, unknown> {
  return {
    resource: item.name,
    ...(item.kind ? { responseKind: { kind: item.kind } } : {}),
    scope: item.namespaced === false ? "Cluster" : "Namespaced",
    singularResource: item.singularName ?? "",
    verbs: item.verbs ?? [],
    shortNames: item.shortNames ?? [],
    categories: item.categories ?? [],
  };
}

function resourcesForDiscovery(
  items: ApiResourceListItem[],
): Record<string, unknown>[] {
  const resources = new Map<string, Record<string, unknown>>();
  const subresources = new Map<string, Array<Record<string, unknown>>>();
  for (const item of items) {
    const separator = item.name.indexOf("/");
    if (separator < 0) {
      resources.set(item.name, discoveryResource(item));
      continue;
    }
    const parentName = item.name.slice(0, separator);
    const subresourceName = item.name.slice(separator + 1);
    const entries = subresources.get(parentName) ?? [];
    entries.push({
      subresource: subresourceName,
      ...(item.kind ? { responseKind: { kind: item.kind } } : {}),
      verbs: item.verbs ?? [],
    });
    subresources.set(parentName, entries);
  }
  for (const [name, entries] of subresources) {
    let resource = resources.get(name);
    if (!resource) {
      resource = {
        resource: name,
        scope: "Namespaced",
        verbs: [],
        shortNames: [],
        categories: [],
      };
      resources.set(name, resource);
    }
    resource.subresources = entries;
  }
  return [...resources.values()].sort((left, right) => String(left.resource).localeCompare(String(right.resource)));
}

export function registerApiDiscovery(app: FastifyInstance, options: ApiDiscoveryOptions): void {
  const groups = configuredGroups(options);
  const byName = new Map(groups.map((group) => [group.name, group]));
  let aggregatedDiscovery: Promise<Record<string, unknown>> | undefined;

  const buildAggregatedDiscovery = (): Promise<Record<string, unknown>> => {
    aggregatedDiscovery ??= Promise.all(groups.map(async (group) => {
      const versions = await Promise.all(group.versions.map(async ({ version }) => {
        const response = await app.inject({ method: "GET", url: `/apis/${group.name}/${version}/` });
        if (response.statusCode !== 200) {
          throw new Error(`API discovery for ${group.name}/${version} returned HTTP ${response.statusCode}`);
        }
        const body = response.json() as ApiResourceListBody;
        return {
          version,
          freshness: "Current",
          resources: resourcesForDiscovery(Array.isArray(body.resources) ? body.resources : []),
        };
      }));
      return {
        metadata: { name: group.name },
        versions,
      };
    })).then((items) => ({
      apiVersion: "apidiscovery.k8s.io/v2",
      kind: "APIGroupDiscoveryList",
      metadata: {},
      items,
    })).catch((error: unknown) => {
      aggregatedDiscovery = undefined;
      throw error;
    });
    return aggregatedDiscovery;
  };

  app.get("/apis", async (request, reply) => {
    reply.header("Vary", "Accept");
    if (acceptedAggregatedDiscovery(request)) {
      const document = await buildAggregatedDiscovery();
      return reply
        .header("Content-Type", "application/json;g=apidiscovery.k8s.io;v=v2;as=APIGroupDiscoveryList")
        .send(document);
    }
    return reply.send({ apiVersion: "v1", kind: "APIGroupList", groups: groups.map(groupDocument) });
  });

  app.get<{ Params: { group: string } }>("/apis/:group", async (request, reply) => {
    const group = byName.get(request.params.group ?? "");
    if (!group) {
      return reply.code(404).send({
        kind: "Status",
        apiVersion: "v1",
        metadata: {},
        status: "Failure",
        reason: "NotFound",
        code: 404,
        message: `API group ${request.params.group} was not found`,
      });
    }
    return reply.send(groupDocument(group));
  });
}
