export interface DataSourceProxyRouteRule {
  method: string;
  path: string;
  exact?: boolean;
}

function normalizedPath(value: string): string {
  return value.replace(/^\/+|\/+$/g, "");
}

export class DataSourceProxyRegistry {
  private readonly routes = new Map<string, DataSourceProxyRouteRule[]>();

  register(dataSourceType: string, routes: DataSourceProxyRouteRule[]): this {
    const type = dataSourceType.trim();
    if (!type) {
      throw new TypeError("A data-source type is required");
    }
    if (this.routes.has(type)) {
      throw new Error(`Proxy routes are already registered for data-source type ${type}`);
    }
    if (!Array.isArray(routes)) {
      throw new TypeError("Proxy routes must be an array");
    }
    const normalized = routes.map((route) => {
      const method = route.method.trim().toUpperCase();
      const path = normalizedPath(route.path.trim());
      if (!method || !/^[A-Z]+$/.test(method)) {
        throw new TypeError("Proxy route methods must contain letters only");
      }
      if (/[?#\\\0]/.test(path) || path.split("/").some((part) => part === "." || part === "..")) {
        throw new TypeError("Proxy route paths must be relative paths without query, fragment, or traversal segments");
      }
      return { method, path, ...(route.exact ? { exact: true } : {}) };
    });
    this.routes.set(type, normalized);
    return this;
  }

  hasConfiguredRoutes(dataSourceType: string): boolean {
    return (this.routes.get(dataSourceType.trim())?.length ?? 0) > 0;
  }

  allows(dataSourceType: string, method: string, path: string): boolean {
    const normalizedMethod = method.trim().toUpperCase();
    if (["GET", "HEAD", "OPTIONS"].includes(normalizedMethod)) {
      return true;
    }
    const normalizedRequestPath = normalizedPath(path.trim());
    return (this.routes.get(dataSourceType.trim()) ?? []).some((route) =>
      route.method === normalizedMethod && (
        route.exact
          ? route.path === normalizedRequestPath
          : normalizedRequestPath === route.path || normalizedRequestPath.startsWith(`${route.path}/`)
      ));
  }
}

export function createDefaultDataSourceProxyRegistry(): DataSourceProxyRegistry {
  return new DataSourceProxyRegistry()
    .register("prometheus", [
      { method: "POST", path: "api/v1/query" },
      { method: "POST", path: "api/v1/query_range" },
      { method: "POST", path: "api/v1/series" },
      { method: "POST", path: "api/v1/labels" },
      { method: "POST", path: "api/v1/label" },
      { method: "POST", path: "api/v1/metadata" },
    ])
    .register("loki", [
      { method: "POST", path: "loki/api/v1/query" },
      { method: "POST", path: "loki/api/v1/query_range" },
      { method: "POST", path: "loki/api/v1/series" },
      { method: "POST", path: "loki/api/v1/labels" },
      { method: "POST", path: "loki/api/v1/label" },
    ])
    .register("elasticsearch", [
      { method: "POST", path: "_msearch", exact: true },
    ]);
}
