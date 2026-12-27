import type { AuthenticatedIdentity } from "../identity/authentication.js";
import type { UserStore } from "../identity/user-store.js";
import {
  configDefinition,
  validateAlertingConfigStatus,
} from "./alerting.js";
import type { ApiResource, ResourceStore } from "./resource-store.js";
import { ResourceStoreError } from "./resource-store.js";

const syncConditionType = "ExternalRulerSynced";
const defaultPollIntervalMs = 5 * 60 * 1_000;
const baselinePollIntervalMs = 10_000;

export interface ExternalRulerSyncResult {
  lastAppliedHash?: string;
  rootFolderUid?: string;
}

export interface ExternalRulerSyncProvider {
  validateDatasourceUid?(context: {
    namespace: string;
    uid: string;
    identity: AuthenticatedIdentity;
  }): void | Promise<void>;
  sync(context: {
    namespace: string;
    datasourceUid: string;
    origin: "api" | "ini";
    config: ApiResource;
  }): ExternalRulerSyncResult | Promise<ExternalRulerSyncResult>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function configuredDatasourceUid(config: ApiResource | null): string {
  const spec = asRecord(config?.spec);
  const sync = asRecord(spec?.externalRulerSync);
  return typeof sync?.datasourceUid === "string" ? sync.datasourceUid : "";
}

function configuredPollInterval(config: ApiResource | null): number {
  const spec = asRecord(config?.spec);
  const sync = asRecord(spec?.externalRulerSync);
  const raw = sync?.pollInterval;
  if (typeof raw !== "string" || raw === "") {
    return defaultPollIntervalMs;
  }
  const units: Record<string, number> = {
    y: 365 * 24 * 60 * 60 * 1_000,
    w: 7 * 24 * 60 * 60 * 1_000,
    d: 24 * 60 * 60 * 1_000,
    h: 60 * 60 * 1_000,
    m: 60 * 1_000,
    s: 1_000,
  };
  let milliseconds = 0;
  for (const match of raw.matchAll(/(\d+)(y|w|d|h|m|s)/g)) {
    milliseconds += Number(match[1]) * (units[match[2]!] ?? 0);
  }
  return milliseconds || defaultPollIntervalMs;
}

function namespaceForOrganization(id: number): string {
  return id === 1 ? "default" : `org-${id}`;
}

function previousHash(status: Record<string, unknown>): string | undefined {
  const previous = asRecord(status.externalRulerSync);
  if (typeof previous?.lastAppliedHash !== "string") {
    return undefined;
  }
  return previous.lastAppliedHash;
}

function previousRootFolder(status: Record<string, unknown>, uid: string): string | undefined {
  const previous = asRecord(status.externalRulerSync);
  if (previous?.datasourceUid !== uid || typeof previous.rootFolderUid !== "string") {
    return undefined;
  }
  return previous.rootFolderUid;
}

function conditionFor(
  status: Record<string, unknown>,
  conditionStatus: "True" | "False" | "Unknown",
  reason: string,
  message: string | undefined,
  generation: number,
): Record<string, unknown> {
  const existing = Array.isArray(status.conditions)
    ? status.conditions.find((candidate) => asRecord(candidate)?.type === syncConditionType)
    : undefined;
  const previous = asRecord(existing);
  const transitionTime = previous?.status === conditionStatus && typeof previous.lastTransitionTime === "string"
    ? previous.lastTransitionTime
    : new Date().toISOString();
  return {
    type: syncConditionType,
    status: conditionStatus,
    lastTransitionTime: transitionTime,
    reason,
    observedGeneration: generation,
    ...(message ? { message } : {}),
  };
}

function statusWithCondition(
  config: ApiResource,
  conditionStatus: "True" | "False" | "Unknown",
  reason: string,
  message?: string,
  datasourceUid?: string,
  origin?: "api" | "ini",
  result?: ExternalRulerSyncResult,
): Record<string, unknown> {
  const status = { ...(config.status ?? {}) };
  const conditions = Array.isArray(status.conditions) ? [...status.conditions] : [];
  const nextCondition = conditionFor(status, conditionStatus, reason, message, config.metadata.generation);
  const conditionIndex = conditions.findIndex((candidate) => asRecord(candidate)?.type === syncConditionType);
  if (conditionIndex >= 0) {
    conditions[conditionIndex] = nextCondition;
  } else {
    conditions.push(nextCondition);
  }
  status.conditions = conditions;
  status.observedGeneration = config.metadata.generation;

  if (datasourceUid && origin) {
    const priorHash = previousHash(status);
    const priorRootFolderUid = previousRootFolder(status, datasourceUid);
    status.externalRulerSync = {
      datasourceUid,
      origin,
      ...(result?.lastAppliedHash !== undefined
        ? (result.lastAppliedHash ? { lastAppliedHash: result.lastAppliedHash } : {})
        : priorHash !== undefined ? { lastAppliedHash: priorHash } : {}),
      ...(result?.rootFolderUid !== undefined
        ? (result.rootFolderUid ? { rootFolderUid: result.rootFolderUid } : {})
        : priorRootFolderUid !== undefined ? { rootFolderUid: priorRootFolderUid } : {}),
    };
  }
  return status;
}

function storeStatusWhenChanged(store: ResourceStore, namespace: string, config: ApiResource, status: Record<string, unknown>): void {
  if (JSON.stringify(config.status ?? {}) === JSON.stringify(status)) {
    return;
  }
  validateAlertingConfigStatus(status);
  store.updateStatus(configDefinition, namespace, config.metadata.name, status, config.metadata.resourceVersion);
}

export class AlertingConfigSyncWorker {
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly running = new Set<string>();
  private readonly pending = new Set<string>();
  private readonly nextSyncAt = new Map<string, { datasourceUid: string; pollIntervalMs: number; at: number }>();

  constructor(
    private readonly store: ResourceStore,
    private readonly users: UserStore,
    private readonly provider: ExternalRulerSyncProvider,
    private readonly operatorDatasourceUid = "",
  ) {}

  start(): void {
    if (this.timer) {
      return;
    }
    void this.poll();
    this.timer = setInterval(() => void this.poll(), baselinePollIntervalMs);
    this.timer.unref();
  }

  /** Calls `stop()` at the end of a `using` scope. */
  [Symbol.dispose](): void {
    this.stop();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async validateConfigWrite(
    namespace: string,
    identity: AuthenticatedIdentity,
    body: Record<string, unknown>,
    previous: ApiResource | null,
  ): Promise<void> {
    const candidate = {
      apiVersion: `${configDefinition.group}/${configDefinition.version}`,
      kind: configDefinition.kind,
      metadata: asRecord(body.metadata) ?? {},
      spec: asRecord(body.spec) ?? {},
    } as unknown as ApiResource;
    const newUid = configuredDatasourceUid(candidate);
    const oldUid = configuredDatasourceUid(previous);
    if (!newUid || newUid === oldUid) {
      return;
    }
    if (this.operatorDatasourceUid) {
      throw new ResourceStoreError(400, "BadRequest", "external ruler UID is managed by the server configuration");
    }
    try {
      await this.provider.validateDatasourceUid?.({ namespace, uid: newUid, identity });
    } catch (error) {
      if (error instanceof ResourceStoreError) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new ResourceStoreError(400, "BadRequest", `externalRulerSync.datasourceUid: ${message}`);
    }
  }

  configWritten(namespace: string, previous: ApiResource | null, current: ApiResource): void {
    if (configuredDatasourceUid(previous) !== configuredDatasourceUid(current) ||
        configuredPollInterval(previous) !== configuredPollInterval(current)) {
      void this.syncNamespace(namespace);
    }
  }

  async syncNamespace(namespace: string): Promise<void> {
    if (this.running.has(namespace)) {
      this.pending.add(namespace);
      return;
    }
    this.running.add(namespace);
    try {
      await this.syncNamespaceOnce(namespace);
    } catch {
      // Provider and storage failures are reflected in Config.status when the
      // resource remains available to receive the result.
    } finally {
      this.running.delete(namespace);
      if (this.pending.delete(namespace)) {
        queueMicrotask(() => void this.syncNamespace(namespace));
      }
    }
  }

  private async syncNamespaceOnce(namespace: string): Promise<void> {
    let config = this.store.get(configDefinition, namespace, "default");
    if (!config && !this.operatorDatasourceUid) {
      return;
    }
    if (!config) {
      config = this.store.create(configDefinition, namespace, {
        apiVersion: `${configDefinition.group}/${configDefinition.version}`,
        kind: configDefinition.kind,
        metadata: { name: "default" },
        spec: {},
      });
    }

    const datasourceUid = this.operatorDatasourceUid || configuredDatasourceUid(config);
    if (!datasourceUid) {
      const status = statusWithCondition(config, "Unknown", "NotConfigured", undefined);
      storeStatusWhenChanged(this.store, namespace, config, status);
      this.nextSyncAt.set(namespace, { datasourceUid: "", pollIntervalMs: defaultPollIntervalMs, at: Date.now() + defaultPollIntervalMs });
      return;
    }

    const origin = this.operatorDatasourceUid ? "ini" : "api";
    const pollIntervalMs = this.operatorDatasourceUid ? defaultPollIntervalMs : configuredPollInterval(config);
    let result: ExternalRulerSyncResult | undefined;
    let failure: unknown;
    try {
      result = await this.provider.sync({ namespace, datasourceUid, origin, config });
    } catch (error) {
      failure = error;
    }

    const latest = this.store.get(configDefinition, namespace, config.metadata.name);
    if (!latest) {
      this.nextSyncAt.delete(namespace);
      return;
    }
    const latestUid = this.operatorDatasourceUid || configuredDatasourceUid(latest);
    if (latestUid !== datasourceUid || latest.metadata.generation !== config.metadata.generation) {
      this.nextSyncAt.set(namespace, { datasourceUid: latestUid, pollIntervalMs, at: Date.now() });
      return;
    }

    const message = failure instanceof Error ? failure.message : failure === undefined ? undefined : String(failure);
    const status = statusWithCondition(
      latest,
      failure === undefined ? "True" : "False",
      failure === undefined ? "SyncSucceeded" : "SyncFailed",
      message,
      datasourceUid,
      origin,
      result,
    );
    storeStatusWhenChanged(this.store, namespace, latest, status);
    this.nextSyncAt.set(namespace, { datasourceUid, pollIntervalMs, at: Date.now() + pollIntervalMs });
  }

  private async poll(): Promise<void> {
    try {
      const pageSize = 1_000;
      const totalCount = this.users.listOrganizations({ perPage: pageSize, page: 0 }).totalCount;
      const pageCount = Math.ceil(totalCount / pageSize);
      const namespaces: string[] = [];
      for (let page = 0; page < pageCount; page += 1) {
        namespaces.push(...this.users.listOrganizations({ perPage: pageSize, page }).organizations.map(({ id }) => namespaceForOrganization(id)));
      }
      for (let index = 0; index < namespaces.length; index += 8) {
        await Promise.all(namespaces.slice(index, index + 8).map(async (namespace) => {
          const config = this.store.get(configDefinition, namespace, "default");
          if (!config && !this.operatorDatasourceUid) {
            return;
          }
          const datasourceUid = this.operatorDatasourceUid || configuredDatasourceUid(config);
          if (!datasourceUid) {
            const scheduled = this.nextSyncAt.get(namespace);
            if (config && (!scheduled || scheduled.datasourceUid !== "" || scheduled.at <= Date.now())) {
              await this.syncNamespace(namespace);
            }
            return;
          }
          const pollIntervalMs = this.operatorDatasourceUid ? defaultPollIntervalMs : configuredPollInterval(config);
          const scheduled = this.nextSyncAt.get(namespace);
          if (!scheduled || scheduled.datasourceUid !== datasourceUid || scheduled.pollIntervalMs !== pollIntervalMs || scheduled.at <= Date.now()) {
            await this.syncNamespace(namespace);
          }
        }));
      }
    } catch {
      // The next baseline tick retries organization lookup and sync work.
    }
  }
}
