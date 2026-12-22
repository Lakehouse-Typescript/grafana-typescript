const pluginIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$/;

export class DataSourcePluginRegistry {
  private readonly pluginIds = new Set<string>();

  register(pluginId: string): this {
    const id = pluginId.trim();
    if (!pluginIdPattern.test(id)) {
      throw new TypeError("A data-source plugin ID must be a valid URL-safe identifier");
    }
    if (this.pluginIds.has(id)) {
      throw new Error(`Data-source plugin ${id} is already registered`);
    }
    this.pluginIds.add(id);
    return this;
  }

  has(pluginId: string): boolean {
    return this.pluginIds.has(pluginId);
  }

  list(): string[] {
    return [...this.pluginIds].sort((left, right) => left.localeCompare(right));
  }
}

export function createDefaultDataSourcePluginRegistry(): DataSourcePluginRegistry {
  return new DataSourcePluginRegistry().register("grafana-testdata-datasource");
}
