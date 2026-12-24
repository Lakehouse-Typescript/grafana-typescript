import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { link, lstat, mkdir, open, readdir, realpath, readFile, rename, rmdir, stat, unlink } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import { DEFAULT_PROVISIONING_MAX_FILE_SIZE_BYTES } from "../config.js";
import { classicDashboardToV2Spec } from "./classic-dashboard.js";
import { ensureNestingDepth } from "./nesting.js";
import type { ProvisioningActionContext, ProvisioningActionProvider } from "./provisioning.js";
import { provisioningGroup, provisioningResourceDefinitions } from "./provisioning.js";
import { ResourceStoreError, type ApiResource, type ResourceDefinition, type ResourceStore } from "./resource-store.js";

interface LocalRepositoryContext {
  name: string;
  namespace: string;
  root: string;
  title: string;
  syncEnabled: boolean;
}

interface LocalProvisioningResourceTools {
  resolveDefinition(apiVersion: string, kind: string): ResourceDefinition | undefined;
  authorizeResource(
    identity: ProvisioningActionContext["identity"],
    definition: ResourceDefinition,
    namespace: string,
    name: string,
    action: "read" | "write",
    folderUids?: readonly string[],
  ): void;
  validateResource(
    namespace: string,
    body: Record<string, unknown>,
    definition: ResourceDefinition,
    currentName?: string,
    skipFolderReferenceValidation?: boolean,
  ): void;
}

interface PreparedFolderDocument {
  path: string;
  document: Record<string, unknown>;
  definition: ResourceDefinition;
  data: Buffer;
}

interface PreparedFolderHierarchy {
  leafUid: string | undefined;
  folderUids: string[];
  documents: PreparedFolderDocument[];
  rollback(): Promise<void>;
}

interface ParsedRepositoryResource {
  document: Record<string, unknown>;
  fileDocument: Record<string, unknown>;
  classicDashboard?: Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function pathIsWithin(root: string, candidate: string): boolean {
  const pathFromRoot = relative(root, candidate);
  return pathFromRoot === "" || (
    pathFromRoot !== ".." &&
    !pathFromRoot.startsWith(`..${sep}`) &&
    !isAbsolute(pathFromRoot)
  );
}

function sanitiseFolderName(value: string): string {
  let output = "";
  let lastHyphen = false;
  for (const character of value.toLowerCase()) {
    if (/^[a-z0-9.-]$/.test(character)) {
      if (!lastHyphen || character !== "-") {
        output += character;
        lastHyphen = character === "-";
      }
    } else if ((character === "_" || character === "/") && !lastHyphen) {
      output += "-";
      lastHyphen = true;
    }
    if (output.length === 40) {
      break;
    }
  }
  return output.replace(/^[.-]+|[.-]+$/g, "");
}

function pathBasedFolderUid(repositoryName: string, folderPath: string): string {
  const normalizedPath = folderPath.replace(/\/+$/, "");
  const folderTitle = normalizedPath.split("/").at(-1) ?? "";
  let prefix = sanitiseFolderName(folderTitle);
  const hash = sanitiseFolderName(createHash("sha256")
    .update(`${repositoryName}/${normalizedPath}`, "utf8")
    .update(prefix, "utf8")
    .digest("base64url"));
  if (prefix.length > 31) {
    prefix = prefix.slice(0, 31);
  }
  const suffixLength = Math.max(0, 39 - prefix.length);
  return sanitiseFolderName(`${prefix}-${hash.slice(0, suffixLength)}`);
}

function parseResourceDocument(filePath: string, data: Buffer | string): Record<string, unknown> {
  let value: unknown;
  try {
    const source = typeof data === "string" ? data : data.toString("utf8");
    value = parseYaml(source);
  } catch {
    throw new ResourceStoreError(400, "BadRequest", `Repository file ${filePath} is not valid JSON or YAML`, { path: filePath });
  }
  const document = asRecord(value);
  if (!document || typeof document.apiVersion !== "string" || typeof document.kind !== "string" ||
      !asRecord(document.metadata) || !asRecord(document.spec)) {
    throw new ResourceStoreError(400, "BadRequest", `Repository file ${filePath} must contain a resource object`, { path: filePath });
  }
  return document;
}

function isClassicDashboardDocument(value: Record<string, unknown>): boolean {
  return !Object.hasOwn(value, "apiVersion") &&
    value.panels !== undefined && value.panels !== null &&
    value.schemaVersion !== undefined && value.schemaVersion !== null &&
    value.tags !== undefined && value.tags !== null;
}

function parsedRepositoryResource(filePath: string, value: unknown): ParsedRepositoryResource {
  ensureNestingDepth(value);
  const input = asRecord(value);
  if (input && isClassicDashboardDocument(input)) {
    return classicDashboardResource(filePath, input);
  }
  const document = requireResourceDocument(filePath, value);
  const classicSpec = asRecord(document.spec);
  if (
    document.apiVersion === "dashboard.grafana.app/v0alpha1" &&
    document.kind === "Dashboard" &&
    classicSpec &&
    isClassicDashboardDocument(classicSpec)
  ) {
    return classicDashboardResource(filePath, classicSpec, document);
  }
  return { document, fileDocument: document };
}

function classicDashboardResource(
  filePath: string,
  classicDashboard: Record<string, unknown>,
  sourceDocument?: Record<string, unknown>,
): ParsedRepositoryResource {
  const sourceMetadata = asRecord(sourceDocument?.metadata);
  const name = typeof sourceMetadata?.name === "string" && sourceMetadata.name
    ? sourceMetadata.name
    : typeof classicDashboard.uid === "string" && classicDashboard.uid
      ? classicDashboard.uid
      : undefined;
  if (!name) {
    throw new ResourceStoreError(400, "BadRequest", `Classic dashboard file ${filePath} must specify uid`, {
      field: "uid",
      path: filePath,
    });
  }
  const fileDocument = sourceDocument
    ? structuredClone(sourceDocument)
    : {
      apiVersion: "dashboard.grafana.app/v0alpha1",
      kind: "Dashboard",
      metadata: { name },
      spec: structuredClone(classicDashboard),
    };
  const metadata = { ...(asRecord(fileDocument.metadata) ?? {}), name };
  fileDocument.metadata = metadata;
  return {
    document: {
      apiVersion: "dashboard.grafana.app/v2",
      kind: "Dashboard",
      metadata: structuredClone(metadata),
      spec: classicDashboardToV2Spec(classicDashboard),
    },
    fileDocument,
    classicDashboard: structuredClone(classicDashboard),
  };
}

function requireResourceDocument(filePath: string, value: unknown): Record<string, unknown> {
  const document = asRecord(value);
  if (!document || typeof document.apiVersion !== "string" || typeof document.kind !== "string" ||
      !asRecord(document.metadata) || !asRecord(document.spec)) {
    throw new ResourceStoreError(400, "BadRequest", `Repository file ${filePath} must contain a resource object`, { path: filePath });
  }
  return document;
}

function parseRepositoryResource(filePath: string, data: Buffer | string): ParsedRepositoryResource {
  let value: unknown;
  try {
    const source = typeof data === "string" ? data : data.toString("utf8");
    value = parseYaml(source);
  } catch {
    throw new ResourceStoreError(400, "BadRequest", `Repository file ${filePath} is not valid JSON or YAML`, { path: filePath });
  }
  return parsedRepositoryResource(filePath, value);
}

function serializeResourceDocument(filePath: string, document: Record<string, unknown>): Buffer {
  const cleaned = cleanResourceDocument(document, filePath);
  const source = extname(filePath).toLowerCase() === ".json"
    ? `${JSON.stringify(cleaned, null, 2)}\n`
    : stringifyYaml(cleaned);
  return Buffer.from(source, "utf8");
}

function resourceName(document: Record<string, unknown>, filePath: string): string {
  const metadata = asRecord(document.metadata);
  if (typeof metadata?.name !== "string" || !metadata.name) {
    throw new ResourceStoreError(400, "BadRequest", `Repository file ${filePath} must specify metadata.name`, {
      field: "metadata.name",
      path: filePath,
    });
  }
  return metadata.name;
}

function assignGeneratedResourceName(document: Record<string, unknown>, filePath: string): void {
  const metadata = asRecord(document.metadata);
  if (!metadata || (typeof metadata.name === "string" && metadata.name)) {
    return;
  }
  if (typeof metadata.generateName !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(metadata.generateName)) {
    throw new ResourceStoreError(400, "BadRequest", `Repository file ${filePath} must specify metadata.name`, {
      field: "metadata.name",
      path: filePath,
    });
  }
  metadata.name = `${metadata.generateName}${randomBytes(4).toString("hex")}`;
  delete metadata.generateName;
}

function isSafeRepositoryPath(filePath: string, readable: boolean): boolean {
  if (
    filePath.length > 1024 ||
    filePath.includes("%") ||
    filePath.includes("\\") ||
    filePath.includes("//") ||
    !/^[a-zA-Z0-9 /_.-]*$/.test(filePath) ||
    isAbsolute(filePath)
  ) {
    return false;
  }
  const isDirectory = filePath === "" || filePath.endsWith("/");
  const normalized = isDirectory ? filePath.replace(/\/$/, "") : filePath;
  const parts = normalized === "" ? [] : normalized.split("/");
  if (parts.length > 8 || parts.some((part) => part === "" || part === "." || part === ".." || part.startsWith(".") || part.length > 255)) {
    return false;
  }
  if (isDirectory) {
    return true;
  }
  const extension = extname(filePath).toLowerCase();
  return readable
    ? [".json", ".yaml", ".yml", ".md"].includes(extension)
    : [".json", ".yaml", ".yml"].includes(extension);
}

function isFolderMetadataFile(filePath: string): boolean {
  return filePath.split("/").at(-1) === "_folder.json";
}

function isFolderScopedResource(definition: ResourceDefinition): boolean {
  return (
    definition.group === "folder.grafana.app" ||
    definition.group === "dashboard.grafana.app" && ["dashboards", "notebooks", "variables"].includes(definition.resource) ||
    definition.group === "rules.alerting.grafana.app" ||
    definition.group === "notifications.alerting.grafana.app" ||
    definition.group === "annotation.grafana.app" ||
    definition.group === "librarypanels.grafana.app" ||
    definition.group === "logsdrilldown.grafana.app"
  );
}

function cleanResourceDocument(document: Record<string, unknown>, filePath = ""): Record<string, unknown> {
  const cleaned = structuredClone(document);
  delete cleaned.status;
  const metadata = asRecord(cleaned.metadata);
  if (metadata) {
    const name = typeof metadata.name === "string" ? metadata.name : undefined;
    const annotations = asRecord(metadata.annotations);
    const userAnnotations = Object.fromEntries(Object.entries(annotations ?? {}).flatMap(([key, value]) => {
      if (isFolderMetadataFile(filePath)) {
        return [];
      }
      const lowerKey = key.toLowerCase();
      const domain = lowerKey.split("/")[0];
      const isGrafanaMetadata = lowerKey.includes("grafana.app") && key !== "grafana.app/useCrossDashboardVariables";
      const isGrafanaDomain = domain === "grafana.com" || domain?.endsWith(".grafana.com");
      if (isGrafanaMetadata || isGrafanaDomain || (value !== null && typeof value !== "string")) {
        return [];
      }
      return [[key, value ?? ""]];
    }));
    cleaned.metadata = {
      ...(name ? { name } : {}),
      ...(Object.keys(userAnnotations).length ? { annotations: userAnnotations } : {}),
    };
  } else {
    delete cleaned.metadata;
  }
  if (isFolderMetadataFile(filePath)) {
    const manifestMetadata = asRecord(cleaned.metadata);
    if (manifestMetadata) {
      cleaned.metadata = typeof manifestMetadata.name === "string" ? { name: manifestMetadata.name } : {};
    }
  }
  return cleaned;
}

function resourceType(definition: ResourceDefinition, classic?: "dashboard"): Record<string, string> {
  return {
    group: definition.group,
    version: classic ? "v0alpha1" : definition.version,
    kind: definition.kind,
    resource: definition.resource,
    ...(classic ? { classic } : {}),
  };
}

export class LocalProvisioningActionProvider implements ProvisioningActionProvider {
  private lastWrite: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly allowedPaths: readonly string[],
    private readonly store?: ResourceStore,
    private readonly fallback?: ProvisioningActionProvider,
    private readonly resourceTools?: LocalProvisioningResourceTools,
    private readonly maxFileSizeBytes = DEFAULT_PROVISIONING_MAX_FILE_SIZE_BYTES,
  ) {}

  async execute(context: ProvisioningActionContext) {
    if (
      context.operation === "getRepositoryRefs" ||
      context.operation === "getRepositoryHistory" ||
      context.operation === "getRepositoryHistoryWithPath"
    ) {
      const storedRepository = asRecord(this.getStoredRepositoryResource(context, false));
      const spec = asRecord(storedRepository?.spec);
      if (spec?.type === "local") {
        const message = context.operation === "getRepositoryRefs"
          ? "repository does not support versioned operations"
          : "this repository does not support history";
        throw new ResourceStoreError(400, "BadRequest", message);
      }
    }
    if (context.operation === "createRepositoryTest") {
      const repository = asRecord(context.body);
      let spec = asRecord(repository?.spec);
      if (context.body === undefined || (repository && Object.keys(repository).length === 0)) {
        const storedRepository = asRecord(this.getStoredRepositoryResource(context, false));
        const storedSpec = asRecord(storedRepository?.spec);
        if (storedSpec?.type === "local") {
          spec = storedSpec;
        }
      }
      if (spec?.type === "local") {
        return { body: await this.testLocalRepository(context, spec) };
      }
    }
    const isLocalFileOperation = context.operation === "getRepositoryFiles" ||
      context.operation === "getRepositoryFilesWithPath" ||
      context.operation === "createRepositoryFilesWithPath" ||
      context.operation === "replaceRepositoryFilesWithPath" ||
      context.operation === "deleteRepositoryFilesWithPath";
    if (isLocalFileOperation) {
      const repository = await this.getStoredLocalRepository(context);
      if (repository) {
        if (context.query.get("ref")) {
          throw new ResourceStoreError(400, "BadRequest", "Local repositories do not support refs", { field: "ref" });
        }
        if (context.operation === "getRepositoryFiles") {
          return { body: await this.listRepositoryFiles(context, repository) };
        }
        if (context.operation === "getRepositoryFilesWithPath") {
          return { body: await this.readRepositoryFile(context, repository, context.params.path ?? "") };
        }
        return { body: await this.serializeWrite(() => this.writeRepository(context, repository)) };
      }
    }
    if (this.fallback) {
      return this.fallback.execute(context);
    }
    throw new ResourceStoreError(503, "ServiceUnavailable", "No provider is configured for this Provisioning action");
  }

  /** Files share folders and repository roots can overlap, so writes run one at a time instead of per file. */
  private serializeWrite<Result>(operation: () => Promise<Result>): Promise<Result> {
    const result = this.lastWrite.then(operation);
    this.lastWrite = result.catch(() => undefined);
    return result;
  }

  private async writeRepository(
    context: ProvisioningActionContext,
    repository: LocalRepositoryContext,
  ): Promise<Record<string, unknown>> {
    const filePath = context.params.path ?? "";
    if (context.operation === "createRepositoryFilesWithPath") {
      const originalPath = context.query.get("originalPath") ?? "";
      if (originalPath) {
        if (originalPath.endsWith("/") !== filePath.endsWith("/")) {
          throw new ResourceStoreError(400, "BadRequest", "A move cannot change a file into a directory or a directory into a file", {
            field: "originalPath",
          });
        }
        if (originalPath.endsWith("/")) {
          throw new ResourceStoreError(405, "MethodNotAllowed", "Directory moves are not available for the configured repository path");
        }
        return this.moveRepositoryFile(context, repository, filePath, originalPath);
      }
      return filePath.endsWith("/")
        ? this.createRepositoryDirectory(context, repository, filePath)
        : this.createRepositoryFile(context, repository);
    }
    if (context.operation === "replaceRepositoryFilesWithPath") {
      return filePath.endsWith("/")
        ? this.replaceRepositoryDirectory(context, repository)
        : this.replaceRepositoryFile(context, repository);
    }
    if (filePath.endsWith("/")) {
      throw new ResourceStoreError(405, "MethodNotAllowed", "Directory delete operations are not available for the configured repository path");
    }
    return this.deleteRepositoryFile(context, repository);
  }

  private async testLocalRepository(
    context: ProvisioningActionContext,
    spec: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const local = asRecord(spec.local);
    const repositoryPath = local?.path;
    const error = typeof repositoryPath !== "string" || repositoryPath.trim() === ""
      ? "Set spec.local.path to an existing directory under an allowed local repository path."
      : await this.validateLocalPath(repositoryPath);
    return {
      apiVersion: `${provisioningGroup}/${context.version}`,
      kind: "TestResults",
      code: error ? 400 : 200,
      success: error === undefined,
      ...(error ? { errors: [{ type: "FieldValueInvalid", field: "spec.local.path", detail: error }] } : {}),
    };
  }

  private async validateLocalPath(repositoryPath: string): Promise<string | undefined> {
    return await this.resolveLocalPath(repositoryPath)
      ? undefined
      : "The path must resolve to an existing directory under an allowed local repository path.";
  }

  private async getStoredLocalRepository(context: ProvisioningActionContext): Promise<LocalRepositoryContext | undefined> {
    const storedRepository = asRecord(this.getStoredRepositoryResource(context, false));
    if (!storedRepository) {
      return undefined;
    }
    const spec = asRecord(storedRepository.spec);
    if (spec?.type !== "local") {
      return undefined;
    }
    const local = asRecord(spec.local);
    if (typeof local?.path !== "string" || local.path.trim() === "") {
      throw new ResourceStoreError(400, "BadRequest", "Set spec.local.path to an allowed directory", { field: "spec.local.path" });
    }
    const root = await this.resolveLocalPath(local.path);
    if (!root) {
      throw new ResourceStoreError(400, "BadRequest", "The local repository path is outside the configured allow-list", {
        field: "spec.local.path",
      });
    }
    return {
      name: context.params.name ?? "",
      namespace: context.namespace,
      root,
      title: typeof spec.title === "string" ? spec.title : context.params.name ?? "",
      syncEnabled: asRecord(spec.sync)?.enabled === true,
    };
  }

  private getStoredRepositoryResource(context: ProvisioningActionContext, required = true): unknown {
    if (!this.store) {
      return undefined;
    }
    const definition = provisioningResourceDefinitions.find((candidate) =>
      candidate.version === context.version && candidate.resource === "repositories",
    );
    if (!definition) {
      throw new ResourceStoreError(500, "InternalError", "The Provisioning repository definition was not found");
    }
    const name = context.params.name;
    if (!name) {
      throw new ResourceStoreError(400, "BadRequest", "A repository name is required", { field: "name" });
    }
    const repository = this.store.get(definition, context.namespace, name);
    if (!repository) {
      if (!required) {
        return undefined;
      }
      throw new ResourceStoreError(404, "NotFound", `Repository ${name} was not found`, { name });
    }
    return repository;
  }

  private async listRepositoryFiles(
    context: ProvisioningActionContext,
    repository: LocalRepositoryContext,
  ): Promise<Record<string, unknown>> {
    const items: Array<{ path: string; size: number; hash: string }> = [];
    const visit = async (directory: string, prefix: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch {
        throw new ResourceStoreError(500, "InternalError", "The local repository directory could not be read");
      }
      for (const entry of entries) {
        const filePath = prefix ? `${prefix}/${entry.name}` : entry.name;
        const isDirectory = entry.isDirectory();
        if (isIgnoredLocalPath(filePath, isDirectory) || entry.isSymbolicLink()) {
          continue;
        }
        const absolutePath = join(directory, entry.name);
        if (isDirectory) {
          await visit(absolutePath, filePath);
          continue;
        }
        if (!entry.isFile()) {
          continue;
        }
        let resolvedPath: string;
        let info;
        let hash: string;
        try {
          resolvedPath = await realpath(absolutePath);
          if (!pathIsWithin(repository.root, resolvedPath)) {
            continue;
          }
          info = await stat(resolvedPath);
          hash = await this.hashFile(resolvedPath);
        } catch {
          continue;
        }
        items.push({
          path: filePath,
          size: info.size,
          hash,
        });
      }
    };
    await visit(repository.root, "");
    items.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
    return {
      apiVersion: `${provisioningGroup}/${context.version}`,
      kind: "FileList",
      metadata: {},
      items,
    };
  }

  private async readRepositoryFile(
    context: ProvisioningActionContext,
    repository: LocalRepositoryContext,
    filePath: string,
  ): Promise<Record<string, unknown>> {
    if (filePath.endsWith("/")) {
      throw new ResourceStoreError(400, "BadRequest", "Folder navigation is not supported", { field: "path" });
    }
    const absolutePath = await this.resolveRepositoryPath(repository, filePath, false);
    const data = await this.readRegularFile(repository, absolutePath, filePath);
    const info = await stat(absolutePath);
    const hash = createHash("sha1").update(data).digest("hex");
    if (extname(filePath).toLowerCase() === ".md") {
      const folderUids = await this.folderUidsForDocument(repository, filePath);
      const folderUid = folderUids.at(-1);
      if (folderUid) {
        const folderDefinition = this.resourceTools?.resolveDefinition("folder.grafana.app/v1", "Folder");
        if (folderDefinition) {
          this.resourceTools?.authorizeResource(context.identity, folderDefinition, repository.namespace, folderUid, "read", folderUids);
        }
      }
      return this.resourceWrapper(context, repository, filePath, hash, {
        type: {},
        file: { content: data.toString("utf8") },
      }, info.mtime.toISOString());
    }

    const parsed = parseRepositoryResource(filePath, data);
    const document = parsed.document;
    assignGeneratedResourceName(document, filePath);
    const definition = this.resolveDocumentDefinition(document, repository.namespace, filePath);
    const folderUids = await this.folderUidsForDocument(repository, filePath);
    const folderUid = folderUids.at(-1);
    this.prepareResourceDocument(repository, filePath, document, definition, folderUid, hash);
    this.authorizeResourceDocument(context, repository, document, definition, "read", folderUid, folderUids);
    this.validateResourceDocument(repository, document, definition);
    const fileDocument = structuredClone(parsed.fileDocument);
    this.prepareResourceDocument(repository, filePath, fileDocument, definition, folderUid, hash);
    return this.resourceWrapper(context, repository, filePath, hash, {
      type: resourceType(definition, parsed.classicDashboard ? "dashboard" : undefined),
      file: fileDocument,
    }, info.mtime.toISOString());
  }

  private async createRepositoryFile(
    context: ProvisioningActionContext,
    repository: LocalRepositoryContext,
  ): Promise<Record<string, unknown>> {
    const filePath = context.params.path ?? "";
    this.validateWritableFilePath(filePath);
    if (isFolderMetadataFile(filePath)) {
      throw new ResourceStoreError(403, "Forbidden", "Folder metadata is managed by the system");
    }
    const absolutePath = await this.resolveRepositoryPath(repository, filePath, true);
    if (await this.pathExists(absolutePath)) {
      throw new ResourceStoreError(409, "AlreadyExists", `Repository file ${filePath} already exists`, { path: filePath });
    }
    const parsed = this.resourceDocumentFromBody(filePath, context.body);
    const document = parsed.document;
    const definition = this.resolveDocumentDefinition(document, repository.namespace, filePath);
    const parentPath = dirname(filePath) === "." ? "" : dirname(filePath).replaceAll(sep, "/");
    const preparedFolders = await this.prepareFolderHierarchy(repository, parentPath);
    let fileCreated = false;
    try {
      const data = serializeResourceDocument(filePath, cleanResourceDocument(parsed.fileDocument));
      const responseDocument = structuredClone(document);
      const responseFileDocument = structuredClone(parsed.fileDocument);
      this.prepareResourceDocument(repository, filePath, responseDocument, definition, preparedFolders.leafUid, createHash("sha1").update(data).digest("hex"));
      this.prepareResourceDocument(repository, filePath, responseFileDocument, definition, preparedFolders.leafUid, createHash("sha1").update(data).digest("hex"));
      this.authorizeResourceDocument(context, repository, responseDocument, definition, "write", preparedFolders.leafUid, preparedFolders.folderUids);
      this.validateResourceDocument(repository, responseDocument, definition);
      const action = this.store?.get(definition, repository.namespace, resourceName(responseDocument, filePath)) ? "update" : "create";
      await this.writeFileAtomically(absolutePath, data, true);
      fileCreated = true;
      let stored: ApiResource | undefined;
      if (repository.syncEnabled) {
        stored = this.storeSyncedDocuments(repository, preparedFolders.documents, {
          path: filePath,
          document: responseDocument,
          definition,
          data,
        }, undefined, context.identity, parsed.classicDashboard);
      }
      return this.resourceWrapper(context, repository, filePath, createHash("sha1").update(data).digest("hex"), {
        type: resourceType(definition, parsed.classicDashboard ? "dashboard" : undefined),
        file: responseFileDocument,
        action,
        ...(stored ? { upsert: stored } : {}),
      });
    } catch (error) {
      if (fileCreated) {
        await this.removeFileIfPresent(absolutePath);
      }
      await preparedFolders.rollback();
      throw error;
    }
  }

  private async replaceRepositoryFile(
    context: ProvisioningActionContext,
    repository: LocalRepositoryContext,
  ): Promise<Record<string, unknown>> {
    const filePath = context.params.path ?? "";
    this.validateWritableFilePath(filePath);
    if (isFolderMetadataFile(filePath)) {
      throw new ResourceStoreError(403, "Forbidden", "Folder metadata is managed by the system");
    }
    const absolutePath = await this.resolveRepositoryPath(repository, filePath, false);
    const originalData = await this.readRegularFile(repository, absolutePath, filePath);
    const parsed = this.resourceDocumentFromBody(filePath, context.body);
    const document = parsed.document;
    const definition = this.resolveDocumentDefinition(document, repository.namespace, filePath);
    const previous = this.tryParseRepositoryResource(filePath, originalData);
    const parentPath = dirname(filePath) === "." ? "" : dirname(filePath).replaceAll(sep, "/");
    const preparedFolders = await this.prepareFolderHierarchy(repository, parentPath);
    let fileReplaced = false;
    try {
      const data = serializeResourceDocument(filePath, cleanResourceDocument(parsed.fileDocument));
      const responseDocument = structuredClone(document);
      const responseFileDocument = structuredClone(parsed.fileDocument);
      this.prepareResourceDocument(repository, filePath, responseDocument, definition, preparedFolders.leafUid, createHash("sha1").update(data).digest("hex"));
      this.prepareResourceDocument(repository, filePath, responseFileDocument, definition, preparedFolders.leafUid, createHash("sha1").update(data).digest("hex"));
      this.authorizeResourceDocument(context, repository, responseDocument, definition, "write", preparedFolders.leafUid, preparedFolders.folderUids);
      if (previous) {
        const previousDefinition = this.resolveDocumentDefinition(previous.document, repository.namespace, filePath);
        this.authorizeResourceDocument(context, repository, previous.document, previousDefinition, "write", preparedFolders.leafUid, preparedFolders.folderUids);
      }
      this.validateResourceDocument(repository, responseDocument, definition);
      const action = this.store?.get(definition, repository.namespace, resourceName(responseDocument, filePath)) ? "update" : "create";
      await this.writeFileAtomically(absolutePath, data, false);
      fileReplaced = true;
      let stored: ApiResource | undefined;
      if (repository.syncEnabled) {
        stored = this.storeSyncedDocuments(repository, preparedFolders.documents, {
          path: filePath,
          document: responseDocument,
          definition,
          data,
        }, previous ? { path: filePath, document: previous.document } : undefined, context.identity, parsed.classicDashboard);
      }
      return this.resourceWrapper(context, repository, filePath, createHash("sha1").update(data).digest("hex"), {
        type: resourceType(definition, parsed.classicDashboard ? "dashboard" : undefined),
        file: responseFileDocument,
        action,
        ...(stored ? { upsert: stored } : {}),
      });
    } catch (error) {
      if (fileReplaced) {
        await this.writeFileAtomically(absolutePath, originalData, false);
      }
      await preparedFolders.rollback();
      throw error;
    }
  }

  private async deleteRepositoryFile(
    context: ProvisioningActionContext,
    repository: LocalRepositoryContext,
  ): Promise<Record<string, unknown>> {
    const filePath = context.params.path ?? "";
    this.validateWritableFilePath(filePath);
    if (isFolderMetadataFile(filePath)) {
      throw new ResourceStoreError(403, "Forbidden", "Folder metadata is managed by the system");
    }
    const absolutePath = await this.resolveRepositoryPath(repository, filePath, false);
    const data = await this.readRegularFile(repository, absolutePath, filePath);
    const parsed = parseRepositoryResource(filePath, data);
    const document = parsed.document;
    assignGeneratedResourceName(document, filePath);
    const definition = this.resolveDocumentDefinition(document, repository.namespace, filePath);
    const folderUids = await this.folderUidsForDocument(repository, filePath);
    const folderUid = folderUids.at(-1);
    this.prepareResourceDocument(repository, filePath, document, definition, folderUid, createHash("sha1").update(data).digest("hex"));
    const fileDocument = structuredClone(parsed.fileDocument);
    this.prepareResourceDocument(repository, filePath, fileDocument, definition, folderUid, createHash("sha1").update(data).digest("hex"));
    this.authorizeResourceDocument(context, repository, document, definition, "write", folderUid, folderUids);
    this.validateResourceDocument(repository, document, definition);
    const temporaryPath = join(dirname(absolutePath), `.grafana-delete-${randomUUID()}`);
    await rename(absolutePath, temporaryPath);
    try {
      let deleted: ApiResource | undefined;
      if (repository.syncEnabled) {
        deleted = this.deleteSyncedDocument(repository, definition, document);
      }
      await this.removeFileIfPresent(temporaryPath).catch(() => undefined);
      return this.resourceWrapper(context, repository, filePath, createHash("sha1").update(data).digest("hex"), {
        type: resourceType(definition, parsed.classicDashboard ? "dashboard" : undefined),
        file: fileDocument,
        action: "delete",
        ...(deleted ? { existing: deleted } : {}),
      });
    } catch (error) {
      await rename(temporaryPath, absolutePath);
      throw error;
    }
  }

  private async moveRepositoryFile(
    context: ProvisioningActionContext,
    repository: LocalRepositoryContext,
    filePath: string,
    originalPath: string,
  ): Promise<Record<string, unknown>> {
    this.validateWritableFilePath(filePath);
    this.validateWritableFilePath(originalPath);
    if (isFolderMetadataFile(filePath) || isFolderMetadataFile(originalPath)) {
      throw new ResourceStoreError(403, "Forbidden", "Folder metadata is managed by the system");
    }
    const sourcePath = await this.resolveRepositoryPath(repository, originalPath, false);
    const destinationPath = await this.resolveRepositoryPath(repository, filePath, true);
    if (await this.pathExists(destinationPath)) {
      throw new ResourceStoreError(409, "AlreadyExists", `Repository file ${filePath} already exists`, { path: filePath });
    }
    const originalData = await this.readRegularFile(repository, sourcePath, originalPath);
    const sourceParsed = parseRepositoryResource(originalPath, originalData);
    const sourceDocument = sourceParsed.document;
    assignGeneratedResourceName(sourceDocument, originalPath);
    const sourceDefinition = this.resolveDocumentDefinition(sourceDocument, repository.namespace, originalPath);
    const sourceFolderUids = await this.folderUidsForDocument(repository, originalPath);
    const sourceFolderUid = sourceFolderUids.at(-1);
    this.prepareResourceDocument(repository, originalPath, sourceDocument, sourceDefinition, sourceFolderUid, createHash("sha1").update(originalData).digest("hex"));
    this.authorizeResourceDocument(context, repository, sourceDocument, sourceDefinition, "write", sourceFolderUid, sourceFolderUids);
    const destinationParsed = context.body === undefined
      ? {
        document: structuredClone(sourceDocument),
        fileDocument: structuredClone(sourceParsed.fileDocument),
        ...(sourceParsed.classicDashboard ? { classicDashboard: sourceParsed.classicDashboard } : {}),
      }
      : this.resourceDocumentFromBody(filePath, context.body);
    const destinationDocument = destinationParsed.document;
    const destinationDefinition = this.resolveDocumentDefinition(destinationDocument, repository.namespace, filePath);
    const parentPath = dirname(filePath) === "." ? "" : dirname(filePath).replaceAll(sep, "/");
    const preparedFolders = await this.prepareFolderHierarchy(repository, parentPath);
    const stagedSource = join(dirname(sourcePath), `.grafana-move-${randomUUID()}`);
    let destinationCreated = false;
    try {
      const destinationData = serializeResourceDocument(filePath, cleanResourceDocument(destinationParsed.fileDocument));
      const responseDocument = structuredClone(destinationDocument);
      const responseFileDocument = structuredClone(destinationParsed.fileDocument);
      this.prepareResourceDocument(
        repository,
        filePath,
        responseDocument,
        destinationDefinition,
        preparedFolders.leafUid,
        createHash("sha1").update(destinationData).digest("hex"),
      );
      this.prepareResourceDocument(
        repository,
        filePath,
        responseFileDocument,
        destinationDefinition,
        preparedFolders.leafUid,
        createHash("sha1").update(destinationData).digest("hex"),
      );
      this.authorizeResourceDocument(context, repository, responseDocument, destinationDefinition, "write", preparedFolders.leafUid, preparedFolders.folderUids);
      this.validateResourceDocument(repository, responseDocument, destinationDefinition);
      await this.writeFileAtomically(destinationPath, destinationData, true);
      destinationCreated = true;
      await rename(sourcePath, stagedSource);
      let stored: ApiResource | undefined;
      if (repository.syncEnabled) {
        stored = this.storeSyncedDocuments(repository, preparedFolders.documents, {
          path: filePath,
          document: responseDocument,
          definition: destinationDefinition,
          data: destinationData,
        }, { path: originalPath, document: sourceDocument, definition: sourceDefinition }, context.identity, destinationParsed.classicDashboard, context.body === undefined);
      }
      await this.removeFileIfPresent(stagedSource).catch(() => undefined);
      return this.resourceWrapper(context, repository, filePath, createHash("sha1").update(destinationData).digest("hex"), {
        type: resourceType(destinationDefinition, destinationParsed.classicDashboard ? "dashboard" : undefined),
        file: responseFileDocument,
        action: "move",
        ...(stored ? { upsert: stored } : {}),
      });
    } catch (error) {
      if (destinationCreated) {
        await this.removeFileIfPresent(destinationPath);
      }
      try {
        await rename(stagedSource, sourcePath);
      } catch (restoreError) {
        if ((restoreError as NodeJS.ErrnoException).code !== "ENOENT") {
          throw restoreError;
        }
      }
      await preparedFolders.rollback();
      throw error;
    }
  }

  private async createRepositoryDirectory(
    context: ProvisioningActionContext,
    repository: LocalRepositoryContext,
    filePath: string,
  ): Promise<Record<string, unknown>> {
    const directory = filePath.replace(/\/$/, "");
    const parentDirectory = dirname(directory);
    const parentFolderUids = await this.folderUidsForDirectory(repository, parentDirectory);
    const parentUid = parentFolderUids.at(-1);
    this.authorizeFolderAccess(context, repository, parentUid, "write", parentFolderUids);
    const preparedFolders = await this.prepareFolderHierarchy(repository, filePath, true);
    const leaf = preparedFolders.documents.at(-1);
    if (!leaf) {
      await preparedFolders.rollback();
      throw new ResourceStoreError(409, "AlreadyExists", "The repository root already exists");
    }
    try {
      const stored = repository.syncEnabled
        ? this.storeSyncedFolderDocuments(repository, preparedFolders.documents)
        : undefined;
      const hash = createHash("sha1").update(leaf.data).digest("hex");
      return this.resourceWrapper(context, repository, filePath, hash, {
        type: resourceType(leaf.definition),
        file: leaf.document,
        action: "create",
        ...(stored ? { upsert: stored } : {}),
      });
    } catch (error) {
      await preparedFolders.rollback();
      throw error;
    }
  }

  private async replaceRepositoryDirectory(
    context: ProvisioningActionContext,
    repository: LocalRepositoryContext,
  ): Promise<Record<string, unknown>> {
    const filePath = context.params.path ?? "";
    if (!isSafeRepositoryPath(filePath, false) || !filePath.endsWith("/")) {
      throw new ResourceStoreError(400, "BadRequest", "The repository folder path is not supported", { field: "path" });
    }
    const directoryPath = await this.resolveRepositoryPath(repository, filePath, true);
    const manifestPath = join(directoryPath, "_folder.json");
    const originalData = await this.readRegularFile(repository, manifestPath, `${filePath}_folder.json`);
    const originalDocument = parseResourceDocument("_folder.json", originalData);
    const submitted = this.resourceDocumentFromBody("_folder.json", context.body).document;
    const submittedDefinition = this.resolveDocumentDefinition(submitted, repository.namespace, `${filePath}_folder.json`);
    const definition = this.resolveDocumentDefinition(originalDocument, repository.namespace, `${filePath}_folder.json`);
    if (
      submittedDefinition.group !== "folder.grafana.app" || submittedDefinition.kind !== "Folder" ||
      definition.group !== "folder.grafana.app" || definition.kind !== "Folder"
    ) {
      throw new ResourceStoreError(400, "Invalid", "Folder metadata must contain a Folder resource");
    }
    const oldName = resourceName(originalDocument, `${filePath}_folder.json`);
    const directory = filePath.replace(/\/$/, "");
    const parentFolderUids = await this.folderUidsForDirectory(repository, dirname(directory));
    const parentUid = parentFolderUids.at(-1);
    const folderDocumentForAccess = structuredClone(originalDocument);
    this.prepareResourceDocument(repository, `${filePath}_folder.json`, folderDocumentForAccess, definition, parentUid, createHash("sha1").update(originalData).digest("hex"));
    this.authorizeResourceDocument(context, repository, folderDocumentForAccess, definition, "write", parentUid, parentFolderUids);
    const submittedName = asRecord(submitted.metadata)?.name;
    if (typeof submittedName === "string" && submittedName !== oldName) {
      throw new ResourceStoreError(400, "BadRequest", "Folder ID change is not allowed", { field: "metadata.name" });
    }
    const submittedSpec = asRecord(submitted.spec);
    if (!submittedSpec || typeof submittedSpec.title !== "string" || !submittedSpec.title.trim()) {
      throw new ResourceStoreError(400, "BadRequest", "Folder title must not be empty", { field: "spec.title" });
    }
    const folderDocument = {
      apiVersion: originalDocument.apiVersion,
      kind: originalDocument.kind,
      metadata: { ...asRecord(originalDocument.metadata), name: oldName },
      spec: { ...asRecord(originalDocument.spec), title: submittedSpec.title, ...(submittedSpec.description !== undefined ? { description: submittedSpec.description } : {}) },
    } as Record<string, unknown>;
    const responseDocument = structuredClone(folderDocument);
    this.prepareResourceDocument(repository, `${filePath}_folder.json`, responseDocument, definition, parentUid, "");
    this.validateResourceDocument(repository, responseDocument, definition);
    const data = serializeResourceDocument("_folder.json", cleanResourceDocument(folderDocument));
    await this.writeFileAtomically(manifestPath, data, false);
    try {
      const stored = repository.syncEnabled
        ? this.storeSyncedDocuments(repository, [], {
          path: `${filePath}_folder.json`,
          document: responseDocument,
          definition,
          data,
        })
        : undefined;
      return this.resourceWrapper(context, repository, filePath, createHash("sha1").update(data).digest("hex"), {
        type: resourceType(definition),
        file: responseDocument,
        action: "update",
        ...(stored ? { upsert: stored } : {}),
      });
    } catch (error) {
      await this.writeFileAtomically(manifestPath, originalData, false);
      throw error;
    }
  }

  private resourceDocumentFromBody(filePath: string, body: unknown): ParsedRepositoryResource {
    if (body === undefined) {
      throw new ResourceStoreError(400, "BadRequest", "A resource document is required", { field: "body" });
    }
    if (typeof body === "string") {
      const parsed = parseRepositoryResource(filePath, body);
      const document = parsed.document;
      assignGeneratedResourceName(document, filePath);
      return parsed;
    }
    const value = asRecord(body);
    if (!value) {
      throw new ResourceStoreError(400, "BadRequest", "The request body must contain a resource document", { field: "body" });
    }
    if (typeof value.content === "string" && typeof value.apiVersion !== "string" && typeof value.kind !== "string") {
      const parsed = parseRepositoryResource(filePath, value.content);
      const document = parsed.document;
      assignGeneratedResourceName(document, filePath);
      return parsed;
    }
    const parsed = parsedRepositoryResource(filePath, structuredClone(value));
    assignGeneratedResourceName(parsed.document, filePath);
    return parsed;
  }

  private resolveDocumentDefinition(
    document: Record<string, unknown>,
    namespace: string,
    filePath: string,
  ): ResourceDefinition {
    const apiVersion = document.apiVersion;
    const kind = document.kind;
    if (typeof apiVersion !== "string" || typeof kind !== "string") {
      throw new ResourceStoreError(400, "BadRequest", `Repository file ${filePath} must identify apiVersion and kind`, { path: filePath });
    }
    const definition = this.resourceTools?.resolveDefinition(apiVersion, kind);
    if (!definition) {
      throw new ResourceStoreError(400, "BadRequest", `No resource definition matches ${apiVersion} ${kind}`, {
        apiVersion,
        kind,
        path: filePath,
      });
    }
    const metadata = asRecord(document.metadata);
    if (metadata?.namespace !== undefined && metadata.namespace !== namespace) {
      throw new ResourceStoreError(400, "BadRequest", "The resource namespace does not match the repository namespace", {
        field: "metadata.namespace",
      });
    }
    return definition;
  }

  private tryParseRepositoryResource(filePath: string, data: Buffer): ParsedRepositoryResource | undefined {
    try {
      return parseRepositoryResource(filePath, data);
    } catch {
      return undefined;
    }
  }

  private validateResourceDocument(
    repository: LocalRepositoryContext,
    document: Record<string, unknown>,
    definition: ResourceDefinition,
  ): void {
    this.resourceTools?.validateResource(
      repository.namespace,
      document,
      definition,
      resourceName(document, "resource"),
      true,
    );
  }

  private authorizeResourceDocument(
    context: ProvisioningActionContext,
    repository: LocalRepositoryContext,
    document: Record<string, unknown>,
    definition: ResourceDefinition,
    action: "read" | "write",
    folderUid?: string,
    folderUids?: readonly string[],
  ): void {
    const name = resourceName(document, "resource");
    this.resourceTools?.authorizeResource(context.identity, definition, repository.namespace, name, action, folderUids);
    if (folderUid && (definition.group === "folder.grafana.app" || isFolderScopedResource(definition))) {
      const folderDefinition = this.resourceTools?.resolveDefinition("folder.grafana.app/v1", "Folder");
      if (folderDefinition) {
        this.resourceTools?.authorizeResource(context.identity, folderDefinition, repository.namespace, folderUid, action, folderUids);
      }
    }
    const dashboardUid = definition.group === "annotation.grafana.app" ? asRecord(document.spec)?.dashboardUID : undefined;
    if (typeof dashboardUid === "string" && dashboardUid) {
      const dashboardDefinition = this.resourceTools?.resolveDefinition("dashboard.grafana.app/v2", "Dashboard");
      if (dashboardDefinition) {
        this.resourceTools?.authorizeResource(context.identity, dashboardDefinition, repository.namespace, dashboardUid, action);
      }
    }
  }

  private authorizeFolderAccess(
    context: ProvisioningActionContext,
    repository: LocalRepositoryContext,
    folderUid: string | undefined,
    action: "read" | "write",
    folderUids?: readonly string[],
  ): void {
    if (!folderUid) {
      return;
    }
    const folderDefinition = this.resourceTools?.resolveDefinition("folder.grafana.app/v1", "Folder");
    if (folderDefinition) {
      this.resourceTools?.authorizeResource(context.identity, folderDefinition, repository.namespace, folderUid, action, folderUids);
    }
  }

  private prepareResourceDocument(
    repository: LocalRepositoryContext,
    filePath: string,
    document: Record<string, unknown>,
    definition: ResourceDefinition,
    folderUid: string | undefined,
    sourceChecksum: string,
  ): void {
    delete document.status;
    const metadata = asRecord(document.metadata);
    if (!metadata) {
      throw new ResourceStoreError(400, "BadRequest", "Resource metadata must be an object", { field: "metadata" });
    }
    if (metadata.namespace !== undefined && metadata.namespace !== repository.namespace) {
      throw new ResourceStoreError(400, "BadRequest", "The resource namespace does not match the repository namespace", {
        field: "metadata.namespace",
      });
    }
    metadata.namespace = repository.namespace;
    const annotations = { ...(asRecord(metadata.annotations) ?? {}) };
    if (definition.group === "folder.grafana.app") {
      if (folderUid) {
        annotations["grafana.app/folder"] = folderUid;
      } else {
        delete annotations["grafana.app/folder"];
      }
    } else if (isFolderScopedResource(definition) && folderUid) {
      annotations["grafana.app/folder"] = folderUid;
    }
    metadata.annotations = {
      ...annotations,
      "grafana.app/managedBy": "repo",
      "grafana.app/managerId": repository.name,
      "grafana.app/sourcePath": filePath,
      ...(sourceChecksum ? { "grafana.app/sourceChecksum": sourceChecksum } : {}),
    };
  }

  private storeSyncedDocuments(
    repository: LocalRepositoryContext,
    folders: readonly PreparedFolderDocument[],
    current: PreparedFolderDocument,
    previous?: { path: string; document: Record<string, unknown>; definition?: ResourceDefinition },
    identity?: ProvisioningActionContext["identity"],
    classicDashboard?: Record<string, unknown>,
    preserveClassicDashboardSnapshot = false,
  ): ApiResource {
    if (!this.store || !this.resourceTools) {
      throw new ResourceStoreError(503, "ServiceUnavailable", "Resource synchronization is not configured");
    }
    const store = this.store;
    return store.withTransaction(() => {
      for (const folder of folders) {
        this.upsertSyncedResource(repository, folder.path, folder.document, folder.definition);
      }
      if (previous) {
        const previousDefinition = previous.definition ?? this.resolveDocumentDefinition(previous.document, repository.namespace, previous.path);
        const previousName = resourceName(previous.document, previous.path);
        const newName = resourceName(current.document, current.path);
        if (previousDefinition.group !== current.definition.group || previousDefinition.resource !== current.definition.resource || previousName !== newName) {
          const existing = store.get(previousDefinition, repository.namespace, previousName);
          if (existing && this.isManagedByAnotherRepository(existing, repository)) {
            throw new ResourceStoreError(403, "Forbidden", `${previousDefinition.kind} ${previousName} is managed by another repository`, { name: previousName });
          }
          if (existing) {
            store.delete(previousDefinition, repository.namespace, previousName);
          }
        }
      }
      const stored = this.upsertSyncedResource(repository, current.path, current.document, current.definition);
      if (identity && current.definition.group === "dashboard.grafana.app" && current.definition.resource === "dashboards") {
        const existingSnapshot = store.getClassicDashboardSnapshot(repository.namespace, stored.metadata.name);
        const snapshotData = classicDashboard
          ? {
            ...structuredClone(classicDashboard),
            uid: stored.metadata.name,
            version: stored.metadata.generation,
          }
          : preserveClassicDashboardSnapshot && existingSnapshot && existingSnapshot.data.__dashboardFormat !== "dashboard.grafana.app/v2"
            ? {
              ...existingSnapshot.data,
              uid: stored.metadata.name,
              version: stored.metadata.generation,
            }
          : { __dashboardFormat: "dashboard.grafana.app/v2" };
        const dashboardId = store.saveClassicDashboardSnapshot(
          repository.namespace,
          stored.metadata.name,
          stored.metadata.generation,
          snapshotData,
          existingSnapshot?.id,
        );
        store.recordDashboardVersion(
          repository.namespace,
          stored.metadata.name,
          stored.metadata.generation,
          stored.spec,
          {
            dashboardId,
            apiVersion: stored.apiVersion,
            createdBy: identity.user.login,
            message: stored.metadata.annotations["grafana.app/message"] ?? "",
          },
        );
      }
      return stored;
    });
  }

  private storeSyncedFolderDocuments(
    repository: LocalRepositoryContext,
    folders: readonly PreparedFolderDocument[],
  ): ApiResource | undefined {
    if (!this.store || !this.resourceTools) {
      throw new ResourceStoreError(503, "ServiceUnavailable", "Resource synchronization is not configured");
    }
    let last: ApiResource | undefined;
    this.store.withTransaction(() => {
      for (const folder of folders) {
        last = this.upsertSyncedResource(repository, folder.path, folder.document, folder.definition);
      }
    });
    return last;
  }

  private upsertSyncedResource(
    repository: LocalRepositoryContext,
    filePath: string,
    document: Record<string, unknown>,
    definition: ResourceDefinition,
  ): ApiResource {
    if (!this.store || !this.resourceTools) {
      throw new ResourceStoreError(503, "ServiceUnavailable", "Resource synchronization is not configured");
    }
    const name = resourceName(document, filePath);
    const current = this.store.get(definition, repository.namespace, name);
    if (current && this.isManagedByAnotherRepository(current, repository)) {
      throw new ResourceStoreError(403, "Forbidden", `${definition.kind} ${name} is managed by another repository`, { name });
    }
    const metadata = asRecord(document.metadata);
    if (!metadata) {
      throw new ResourceStoreError(400, "BadRequest", "Resource metadata must be an object", { field: "metadata" });
    }
    metadata.namespace = repository.namespace;
    if (current) {
      metadata.resourceVersion = current.metadata.resourceVersion;
      metadata.uid = current.metadata.uid;
    } else {
      delete metadata.resourceVersion;
      delete metadata.uid;
    }
    this.resourceTools.validateResource(repository.namespace, document, definition, current ? name : undefined);
    return current
      ? this.store.replace(definition, repository.namespace, name, document).resource
      : this.store.create(definition, repository.namespace, document);
  }

  private deleteSyncedDocument(
    repository: LocalRepositoryContext,
    definition: ResourceDefinition,
    document: Record<string, unknown>,
  ): ApiResource | undefined {
    if (!this.store) {
      throw new ResourceStoreError(503, "ServiceUnavailable", "Resource synchronization is not configured");
    }
    const name = resourceName(document, "resource");
    const current = this.store.get(definition, repository.namespace, name);
    if (!current) {
      return undefined;
    }
    if (this.isManagedByAnotherRepository(current, repository)) {
      throw new ResourceStoreError(403, "Forbidden", `${definition.kind} ${name} is managed by another repository`, { name });
    }
    return this.store.withTransaction(() => this.store!.delete(definition, repository.namespace, name));
  }

  private isManagedByAnotherRepository(resource: ApiResource, repository: LocalRepositoryContext): boolean {
    const managerKind = resource.metadata.annotations["grafana.app/managedBy"];
    const managerId = resource.metadata.annotations["grafana.app/managerId"];
    return Boolean(managerKind && (managerKind !== "repo" || managerId !== repository.name));
  }

  private resourceWrapper(
    context: ProvisioningActionContext,
    repository: LocalRepositoryContext,
    filePath: string,
    hash: string,
    resource: Record<string, unknown>,
    timestamp?: string,
  ): Record<string, unknown> {
    return {
      apiVersion: `${provisioningGroup}/${context.version}`,
      kind: "ResourceWrapper",
      path: filePath,
      ref: "",
      hash,
      repository: {
        type: "local",
        title: repository.title,
        namespace: repository.namespace,
        name: repository.name,
      },
      ...(timestamp ? { timestamp } : {}),
      resource,
    };
  }

  private validateWritableFilePath(filePath: string): void {
    if (!isSafeRepositoryPath(filePath, false) || filePath.endsWith("/")) {
      throw new ResourceStoreError(400, "BadRequest", "The repository file path is not supported", { field: "path" });
    }
  }

  private async resolveRepositoryPath(
    repository: LocalRepositoryContext,
    filePath: string,
    allowMissing: boolean,
  ): Promise<string> {
    if (!isSafeRepositoryPath(filePath, true)) {
      throw new ResourceStoreError(400, "BadRequest", "The repository file path is not supported", { field: "path" });
    }
    const relativePath = filePath.endsWith("/") ? filePath.slice(0, -1) : filePath;
    const candidate = resolve(repository.root, relativePath);
    if (!pathIsWithin(repository.root, candidate)) {
      throw new ResourceStoreError(400, "BadRequest", "The repository file path escapes its root", { field: "path" });
    }
    const parts = relativePath ? relativePath.split("/") : [];
    let current = repository.root;
    let missingAncestor = false;
    for (const [index, part] of parts.entries()) {
      current = join(current, part);
      if (missingAncestor) {
        continue;
      }
      let info;
      try {
        info = await lstat(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT" && allowMissing) {
          missingAncestor = true;
          continue;
        }
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          throw new ResourceStoreError(404, "NotFound", `Repository path ${filePath} was not found`, { path: filePath });
        }
        throw error;
      }
      if (info.isSymbolicLink()) {
        throw new ResourceStoreError(400, "BadRequest", "Symbolic links are not allowed in repository paths", { field: "path" });
      }
      const resolvedPath = await realpath(current);
      if (!pathIsWithin(repository.root, resolvedPath)) {
        throw new ResourceStoreError(400, "BadRequest", "The repository file path escapes its root", { field: "path" });
      }
      const finalSegment = index === parts.length - 1;
      const expectsDirectory = filePath.endsWith("/");
      if (!finalSegment && !info.isDirectory()) {
        throw new ResourceStoreError(400, "BadRequest", "A repository path segment is not a directory", { field: "path" });
      }
      if (finalSegment && expectsDirectory && !info.isDirectory()) {
        throw new ResourceStoreError(400, "BadRequest", "The repository path must name a directory", { field: "path" });
      }
      if (finalSegment && !expectsDirectory && !info.isFile()) {
        throw new ResourceStoreError(400, "BadRequest", "The repository path must name a file", { field: "path" });
      }
    }
    return candidate;
  }

  private async pathExists(path: string): Promise<boolean> {
    try {
      await lstat(path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return false;
      }
      throw error;
    }
  }

  private async readRegularFile(repository: LocalRepositoryContext, absolutePath: string, displayPath: string): Promise<Buffer> {
    try {
      const info = await lstat(absolutePath);
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new ResourceStoreError(400, "BadRequest", "The repository path must name a regular file", { path: displayPath });
      }
      const resolvedPath = await realpath(absolutePath);
      if (!pathIsWithin(repository.root, resolvedPath)) {
        throw new ResourceStoreError(400, "BadRequest", "The repository file path escapes its root", { field: "path" });
      }
      this.ensureFileSize(info.size);
      const data = await readFile(resolvedPath);
      this.ensureFileSize(data.byteLength);
      return data;
    } catch (error) {
      if (error instanceof ResourceStoreError) {
        throw error;
      }
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new ResourceStoreError(404, "NotFound", `Repository file ${displayPath} was not found`, { path: displayPath });
      }
      throw error;
    }
  }

  private async writeFileAtomically(path: string, data: Buffer, createOnly: boolean): Promise<void> {
    this.ensureFileSize(data.byteLength);
    const temporaryPath = `${dirname(path)}/.grafana-write-${randomUUID()}`;
    let handle;
    try {
      handle = await open(temporaryPath, "wx", 0o600);
      await handle.writeFile(data);
      await handle.sync();
      await handle.close();
      handle = undefined;
      if (createOnly) {
        try {
          await link(temporaryPath, path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            throw new ResourceStoreError(409, "AlreadyExists", `Repository file ${path} already exists`, { path });
          }
          throw error;
        }
        await unlink(temporaryPath);
      } else {
        await rename(temporaryPath, path);
      }
    } catch (error) {
      if (handle) {
        await handle.close().catch(() => undefined);
      }
      await this.removeFileIfPresent(temporaryPath);
      throw error;
    }
  }

  private ensureFileSize(sizeBytes: number): void {
    if (this.maxFileSizeBytes > 0 && sizeBytes > this.maxFileSizeBytes) {
      throw new ResourceStoreError(
        413,
        "RequestEntityTooLarge",
        `The repository file is ${sizeBytes} bytes, above the configured ${this.maxFileSizeBytes}-byte limit`,
        { maxBytes: this.maxFileSizeBytes, actualBytes: sizeBytes },
      );
    }
  }

  private async hashFile(filePath: string): Promise<string> {
    const hash = createHash("sha1");
    for await (const chunk of createReadStream(filePath)) {
      hash.update(chunk);
    }
    return hash.digest("hex");
  }

  private async removeFileIfPresent(path: string): Promise<void> {
    try {
      await unlink(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  }

  private async prepareFolderHierarchy(
    repository: LocalRepositoryContext,
    folderPath: string,
    createFinal = false,
  ): Promise<PreparedFolderHierarchy> {
    const normalizedPath = folderPath.replace(/\/$/, "");
    if (!normalizedPath) {
      return { leafUid: undefined, folderUids: [], documents: [], async rollback() {} };
    }
    if (!isSafeRepositoryPath(`${normalizedPath}/`, false)) {
      throw new ResourceStoreError(400, "BadRequest", "The repository folder path is not supported", { field: "path" });
    }

    const createdDirectories: string[] = [];
    const createdMetadataFiles: string[] = [];
    const documents: PreparedFolderDocument[] = [];
    const folderUids: string[] = [];
    const parts = normalizedPath.split("/");
    let currentDirectory = repository.root;
    let parentUid: string | undefined;
    const rollback = async () => {
      for (const metadataPath of createdMetadataFiles.reverse()) {
        await this.removeFileIfPresent(metadataPath).catch(() => undefined);
      }
      for (const directoryPath of createdDirectories.reverse()) {
        await rmdir(directoryPath).catch(() => undefined);
      }
    };

    try {
      for (const [index, part] of parts.entries()) {
        const finalSegment = index === parts.length - 1;
        const relativeFolderPath = parts.slice(0, index + 1).join("/");
        const directoryPath = join(currentDirectory, part);
        const existed = await this.pathExists(directoryPath);
        if (existed) {
          const info = await lstat(directoryPath);
          if (info.isSymbolicLink() || !info.isDirectory()) {
            throw new ResourceStoreError(400, "BadRequest", "A repository folder path segment is not a directory", { field: "path" });
          }
          const resolvedPath = await realpath(directoryPath);
          if (!pathIsWithin(repository.root, resolvedPath)) {
            throw new ResourceStoreError(400, "BadRequest", "The repository folder path escapes its root", { field: "path" });
          }
          if (finalSegment && createFinal) {
            throw new ResourceStoreError(409, "AlreadyExists", `Repository folder ${folderPath} already exists`, { path: folderPath });
          }
        } else {
          await mkdir(directoryPath, { mode: 0o700 });
          createdDirectories.push(directoryPath);
        }
        currentDirectory = directoryPath;

        const manifestPath = join(directoryPath, "_folder.json");
        const manifestExists = await this.pathExists(manifestPath);
        if (manifestExists) {
          const manifestData = await this.readRegularFile(repository, manifestPath, `${relativeFolderPath}/_folder.json`);
          const document = parseResourceDocument("_folder.json", manifestData);
          const definition = this.resolveDocumentDefinition(document, repository.namespace, `${relativeFolderPath}/_folder.json`);
          if (definition.group !== "folder.grafana.app" || definition.kind !== "Folder") {
            throw new ResourceStoreError(400, "BadRequest", "Folder metadata must contain a Folder resource", { path: `${relativeFolderPath}/_folder.json` });
          }
          const uid = resourceName(document, `${relativeFolderPath}/_folder.json`);
          this.prepareResourceDocument(
            repository,
            `${relativeFolderPath}/_folder.json`,
            document,
            definition,
            parentUid,
            createHash("sha1").update(manifestData).digest("hex"),
          );
          if (repository.syncEnabled) {
            documents.push({ path: `${relativeFolderPath}/_folder.json`, document, definition, data: manifestData });
          }
          parentUid = uid;
          folderUids.push(uid);
          continue;
        }

        if (existed && !createFinal) {
          const uid = pathBasedFolderUid(repository.name, relativeFolderPath);
          if (repository.syncEnabled) {
            const definition = this.resourceTools?.resolveDefinition("folder.grafana.app/v1", "Folder");
            if (!definition) {
              throw new ResourceStoreError(503, "ServiceUnavailable", "The Folder resource definition is not configured");
            }
            const document: Record<string, unknown> = {
              apiVersion: `${definition.group}/${definition.version}`,
              kind: definition.kind,
              metadata: {
                name: uid,
                ...(parentUid ? { annotations: { "grafana.app/folder": parentUid } } : {}),
              },
              spec: { title: part },
            };
            this.prepareResourceDocument(repository, relativeFolderPath, document, definition, parentUid, "");
            documents.push({
              path: relativeFolderPath,
              document,
              definition,
              data: serializeResourceDocument("_folder.json", document),
            });
          }
          parentUid = uid;
          folderUids.push(uid);
          continue;
        }
        const uid = randomBytes(7).toString("base64url").slice(0, 9);
        const definition = this.resourceTools?.resolveDefinition("folder.grafana.app/v1", "Folder");
        if (!definition) {
          throw new ResourceStoreError(503, "ServiceUnavailable", "The Folder resource definition is not configured");
        }
        const document: Record<string, unknown> = {
          apiVersion: `${definition.group}/${definition.version}`,
          kind: definition.kind,
          metadata: {
            name: uid,
            ...(parentUid ? { annotations: { "grafana.app/folder": parentUid } } : {}),
          },
          spec: { title: part },
        };
        const data = serializeResourceDocument("_folder.json", document);
        await this.writeFileAtomically(manifestPath, data, true);
        createdMetadataFiles.push(manifestPath);
        this.prepareResourceDocument(
          repository,
          `${relativeFolderPath}/_folder.json`,
          document,
          definition,
          parentUid,
          createHash("sha1").update(data).digest("hex"),
        );
        documents.push({ path: `${relativeFolderPath}/_folder.json`, document, definition, data });
        parentUid = uid;
        folderUids.push(uid);
      }
      return { leafUid: parentUid, folderUids, documents, rollback };
    } catch (error) {
      await rollback();
      throw error;
    }
  }

  private async folderUidsForDocument(repository: LocalRepositoryContext, filePath: string): Promise<string[]> {
    let directory = dirname(filePath);
    if (isFolderMetadataFile(filePath)) {
      directory = dirname(directory);
    }
    return this.folderUidsForDirectory(repository, directory);
  }

  private async folderUidsForDirectory(repository: LocalRepositoryContext, directoryPath: string): Promise<string[]> {
    const normalizedPath = directoryPath.replaceAll(sep, "/").replace(/^\.\//, "").replace(/\/$/, "");
    if (!normalizedPath || normalizedPath === ".") {
      return [];
    }
    if (!isSafeRepositoryPath(`${normalizedPath}/`, false)) {
      throw new ResourceStoreError(400, "BadRequest", "The repository folder path is not supported", { field: "path" });
    }

    const folderUids: string[] = [];
    const parts = normalizedPath.split("/");
    for (let index = 0; index < parts.length; index += 1) {
      const relativeFolderPath = parts.slice(0, index + 1).join("/");
      const folderMetadataPath = `${relativeFolderPath}/_folder.json`;
      const absolutePath = resolve(repository.root, folderMetadataPath);
      if (pathIsWithin(repository.root, absolutePath) && await this.pathExists(absolutePath)) {
        const data = await this.readRegularFile(repository, absolutePath, folderMetadataPath);
        const document = parseResourceDocument("_folder.json", data);
        const definition = this.resolveDocumentDefinition(document, repository.namespace, folderMetadataPath);
        if (definition.group !== "folder.grafana.app" || definition.kind !== "Folder") {
          throw new ResourceStoreError(400, "BadRequest", "Folder metadata must contain a Folder resource", { path: folderMetadataPath });
        }
        folderUids.push(resourceName(document, folderMetadataPath));
      } else {
        folderUids.push(pathBasedFolderUid(repository.name, relativeFolderPath));
      }
    }
    return folderUids;
  }

  private async resolveLocalPath(repositoryPath: string): Promise<string | undefined> {
    for (const allowedPath of this.allowedPaths) {
      let allowedRoot: string;
      try {
        allowedRoot = await realpath(allowedPath);
      } catch {
        continue;
      }
      const configuredRoot = resolve(allowedPath);
      const requestedPath = isAbsolute(repositoryPath)
        ? resolve(repositoryPath)
        : resolve(allowedRoot, repositoryPath);
      const candidate = isAbsolute(repositoryPath) && pathIsWithin(configuredRoot, requestedPath)
        ? resolve(allowedRoot, relative(configuredRoot, requestedPath))
        : requestedPath;
      if (!pathIsWithin(allowedRoot, candidate)) {
        continue;
      }
      try {
        const resolvedCandidate = await realpath(candidate);
        if (pathIsWithin(allowedRoot, resolvedCandidate) && (await stat(resolvedCandidate)).isDirectory()) {
          return resolvedCandidate;
        }
      } catch {
        continue;
      }
    }
    return undefined;
  }
}

function isIgnoredLocalPath(path: string, isDirectory = false): boolean {
  const parts = path.split(/[\\/]/);
  if (!isDirectory && parts.at(-1) === ".keep") {
    parts.pop();
  }
  return parts.some((part) => part.startsWith("."));
}
