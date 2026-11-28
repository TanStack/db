import { TanStackDBError } from '@tanstack/db'

/* @__NO_SIDE_EFFECTS__ */
export function devBuild(): boolean {
  try {
    return process.env.NODE_ENV !== `production`
  } catch {
    return false
  }
}

// Query Collection Errors
export class QueryCollectionError extends TanStackDBError {
  constructor(message: string) {
    super(message)
    this.name = `QueryCollectionError`
  }
}

export class QueryKeyRequiredError extends QueryCollectionError {
  constructor() {
    super(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `[QueryCollection] queryKey must be provided.`
        : `QueryKeyRequiredError`,
    )
    this.name = `QueryKeyRequiredError`
  }
}

export class QueryFnRequiredError extends QueryCollectionError {
  constructor() {
    super(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `[QueryCollection] queryFn must be provided.`
        : `QueryFnRequiredError`,
    )
    this.name = `QueryFnRequiredError`
  }
}

export class QueryClientRequiredError extends QueryCollectionError {
  constructor() {
    super(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `[QueryCollection] queryClient must be provided.`
        : `QueryClientRequiredError`,
    )
    this.name = `QueryClientRequiredError`
  }
}

export class GetKeyRequiredError extends QueryCollectionError {
  constructor() {
    super(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `[QueryCollection] getKey must be provided.`
        : `GetKeyRequiredError`,
    )
    this.name = `GetKeyRequiredError`
  }
}

export class InitialDataInOnDemandModeError extends QueryCollectionError {
  constructor() {
    super(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `[QueryCollection] initialData and initialDataUpdatedAt are only supported when syncMode is 'eager'. Seed or hydrate the exact Query cache key for on-demand subsets instead.`
        : `InitialDataInOnDemandModeError`,
    )
    this.name = `InitialDataInOnDemandModeError`
  }
}

export class InvalidQueryResultError extends QueryCollectionError {
  constructor(message: string) {
    super(message)
    this.name = `InvalidQueryResultError`
  }
}

export class SyncNotInitializedError extends QueryCollectionError {
  constructor() {
    super(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `Collection must be in 'ready' state for manual sync operations. Sync not initialized yet.`
        : `SyncNotInitializedError`,
    )
    this.name = `SyncNotInitializedError`
  }
}

export class InvalidItemStructureError extends QueryCollectionError {
  constructor(message: string) {
    super(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `Invalid item structure: ${message}`
        : message,
    )
    this.name = `InvalidItemStructureError`
  }
}

export class ItemNotFoundError extends QueryCollectionError {
  constructor(key: string | number) {
    super(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `Item with key '${key}' does not exist.`
        : `ItemNotFoundError(${key})`,
    )
    this.name = `ItemNotFoundError`
  }
}

export class DuplicateKeyInBatchError extends QueryCollectionError {
  constructor(key: string | number) {
    super(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `Duplicate key '${key}' found within batch operations`
        : `DuplicateKeyInBatchError(${key})`,
    )
    this.name = `DuplicateKeyInBatchError`
  }
}

export class UpdateOperationItemNotFoundError extends QueryCollectionError {
  constructor(key: string | number) {
    super(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `Update operation: Item with key '${key}' does not exist`
        : `UpdateOperationItemNotFoundError(${key})`,
    )
    this.name = `UpdateOperationItemNotFoundError`
  }
}

export class DeleteOperationItemNotFoundError extends QueryCollectionError {
  constructor(key: string | number) {
    super(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `Delete operation: Item with key '${key}' does not exist`
        : `DeleteOperationItemNotFoundError(${key})`,
    )
    this.name = `DeleteOperationItemNotFoundError`
  }
}

export class InvalidSyncOperationError extends QueryCollectionError {
  constructor(message: string) {
    super(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `Invalid sync operation: ${message}`
        : message,
    )
    this.name = `InvalidSyncOperationError`
  }
}

export class UnknownOperationTypeError extends QueryCollectionError {
  constructor(type: string) {
    super(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `Unknown operation type: ${type}`
        : `UnknownOperationTypeError(${type})`,
    )
    this.name = `UnknownOperationTypeError`
  }
}

export class MissingKeyFieldError extends QueryCollectionError {
  constructor(operation: string, message: string) {
    super(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `${operation} item must contain the key field: ${message}`
        : `${operation}: ${message}`,
    )
    this.name = `MissingKeyFieldError`
  }
}
