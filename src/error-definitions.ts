export class ResourceStoreError extends Error {
  constructor(
    readonly statusCode: number,
    readonly reason: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ResourceStoreError';
  }
}

export class ServiceAccountStoreError extends Error {
  constructor(
    readonly statusCode: number,
    readonly reason: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ServiceAccountStoreError';
  }
}

export class TeamStoreError extends Error {
  constructor(
    readonly statusCode: number,
    readonly reason: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'TeamStoreError';
  }
}

export class UserStoreError extends Error {
  constructor(
    readonly statusCode: number,
    readonly reason: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'UserStoreError';
  }
}

export class DataSourceStoreError extends Error {
  constructor(
    readonly statusCode: number,
    readonly reason: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'DataSourceStoreError';
  }
}

/** Match ResourceStoreError and optionally narrow its statusCode. */
export function isResourceStoreError<
  Value extends ResourceStoreError['statusCode'],
>(
  error: unknown, status: Value, ...others: Value[]
): error is ResourceStoreError & { readonly statusCode: Value };
export function isResourceStoreError(
  error: unknown, ...statuses: ResourceStoreError['statusCode'][]
): error is ResourceStoreError;
export function isResourceStoreError(
  error: unknown, ...statuses: ResourceStoreError['statusCode'][]
): error is ResourceStoreError {
  return error instanceof ResourceStoreError &&
    (statuses.length === 0 || statuses.includes(error.statusCode));
}
