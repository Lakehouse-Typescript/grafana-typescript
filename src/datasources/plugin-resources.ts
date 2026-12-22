import type { DataSourceRecord } from "./store.js";

export interface DataSourceResourceRequestContext {
  dataSource: DataSourceRecord;
  method: string;
  path: string;
  query: Record<string, unknown>;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
  secureJsonData: Record<string, string>;
}

export interface DataSourceResourceResponse {
  status?: number;
  headers?: Record<string, string | string[]>;
  body?: unknown;
}

export interface DataSourceResourceHandler {
  call(context: DataSourceResourceRequestContext): Promise<DataSourceResourceResponse> | DataSourceResourceResponse;
}

export class DataSourceResourceRegistry {
  private readonly handlers = new Map<string, DataSourceResourceHandler>();

  register(dataSourceType: string, handler: DataSourceResourceHandler): this {
    const type = dataSourceType.trim();
    if (!type) {
      throw new TypeError("A data-source type is required");
    }
    if (this.handlers.has(type)) {
      throw new Error(`A resource handler is already registered for data-source type ${type}`);
    }
    this.handlers.set(type, handler);
    return this;
  }

  get(dataSourceType: string): DataSourceResourceHandler | undefined {
    return this.handlers.get(dataSourceType.trim());
  }
}
