export interface HealthDatabase {
  ping(): void | Promise<void>;
  close?(): void | Promise<void>;
}
