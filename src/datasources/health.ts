import type { DataSourceRecord } from "./store.js";

export interface DataSourceHealthCheckContext {
  dataSource: DataSourceRecord;
  secureJsonData: Record<string, string>;
}

export interface DataSourceHealthCheckResult {
  status: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface DataSourceHealthChecker {
  check(context: DataSourceHealthCheckContext): Promise<DataSourceHealthCheckResult> | DataSourceHealthCheckResult;
}

export class DataSourceHealthRegistry {
  private readonly checkers = new Map<string, DataSourceHealthChecker>();

  register(dataSourceType: string, checker: DataSourceHealthChecker): this {
    const type = dataSourceType.trim();
    if (!type) {
      throw new TypeError("A data-source type is required");
    }
    if (this.checkers.has(type)) {
      throw new Error(`A health checker is already registered for data-source type ${type}`);
    }
    this.checkers.set(type, checker);
    return this;
  }

  get(dataSourceType: string): DataSourceHealthChecker | undefined {
    return this.checkers.get(dataSourceType.trim());
  }
}

const testDataHealthChecker: DataSourceHealthChecker = {
  check: () => ({ status: "OK", message: "Data source is working" }),
};

export function createDefaultDataSourceHealthRegistry(): DataSourceHealthRegistry {
  return new DataSourceHealthRegistry()
    .register("grafana-testdata-datasource", testDataHealthChecker)
    .register("testdata", testDataHealthChecker);
}
