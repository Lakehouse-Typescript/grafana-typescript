export interface HealthResponse {
  database: "ok" | "failing";
  version?: string;
  commit?: string;
  enterpriseCommit?: string;
}
