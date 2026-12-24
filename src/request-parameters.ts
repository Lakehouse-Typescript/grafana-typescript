import type { FastifyRequest } from "fastify";

declare module "fastify" {
  interface FastifyContextConfig {
    /** Set on routes that hand the query to a plugin, which has to see repeated parameters as they came. */
    keepRepeatedQueryParameters?: boolean;
  }
}

/** The query parameters that hold a list. */
const LIST_QUERY_PARAMETERS: ReadonlySet<string> = new Set([
  "dashboardIds",
  "dashboardUID",
  "dashboardUIDs",
  "folderIds",
  "folderUIDs",
  "scope",
  "tag",
  "tags",
  "teamId",
  "uid",
]);

/**
 * Reduces every repeated query parameter that is not a list to its first value, as Grafana does. The
 * parser returns an array for those, which a handler that expects a string would fail on.
 */
export async function useFirstQueryValues(request: FastifyRequest): Promise<void> {
  if (request.routeOptions.config.keepRepeatedQueryParameters) {
    return;
  }
  const query = request.query as Record<string, unknown>;
  for (const [name, value] of Object.entries(query)) {
    if (Array.isArray(value) && !LIST_QUERY_PARAMETERS.has(name)) {
      query[name] = value[0];
    }
  }
}

/**
 * Returns the part of the path that the route's `*` matched. The router ignores a trailing slash, but in a
 * repository or plugin path it can mean a directory, so this puts it back.
 */
export function wildcardPath(request: FastifyRequest): string {
  const path = (request.params as { "*"?: string })["*"] ?? "";
  const requestPath = (request.raw.url ?? "").split("?", 1)[0]!;
  return path && !path.endsWith("/") && requestPath.endsWith("/") ? `${path}/` : path;
}
