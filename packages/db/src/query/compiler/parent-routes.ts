import { filter, join as joinOperator, map } from '@tanstack/db-ivm'
import { getParentContextIdentity } from '../equality-value-identity.js'
import {
  compilerIdentity,
  opaqueCompilerValue,
  readCompilerValue,
} from './compiler-provenance.js'
import { sourceMetadataIdentity } from './route-metadata.js'
import type { ValueIdentity } from '../equality-value-identity.js'
import type { OpaqueCompilerValue } from './compiler-provenance.js'
import type { RowMetadata } from './route-metadata.js'
import type { KeyedStream } from '../../types.js'

/** Hide source payloads before the unchanged route-crossing boundary. */
export function opaqueParentRouteInput(
  input: KeyedStream,
  identity: ValueIdentity,
  parentContexts = false,
): KeyedStream {
  return input.pipe(
    // A nullish correlation key matches no row under query equality. Its route
    // still activates the parent's empty bucket, but it crosses no source row.
    filter(([key]) => !parentContexts || key != null),
    map(([key, value, metadata]: [unknown, unknown, unknown?]) => [
      identity.exact(key),
      opaqueCompilerValue([key, value, metadata], identity, [
        identity.exact(key),
        parentContexts
          ? getParentContextIdentity(value)
          : compilerIdentity(value, identity),
        sourceMetadataIdentity(metadata as RowMetadata | undefined, identity),
      ]),
    ]),
  ) as KeyedStream
}

export function readParentRouteInput(
  value: unknown,
): [unknown, unknown, unknown?] {
  return readCompilerValue(
    value as OpaqueCompilerValue<[unknown, unknown, unknown?]>,
  )
}

const PARENT_ROUTE_CROSS_KEY = `__tanstack_parent_route_cross__`

export function crossJoinParentRoutes(
  input: KeyedStream,
  parentKeyStream: KeyedStream,
  assemble: (
    rowKey: unknown,
    row: unknown,
    correlationKey: unknown,
    parentContext: unknown,
    callbackValue?: unknown,
  ) => [unknown, unknown],
): KeyedStream {
  // Recursive sources need their route before a correlation field is always
  // available. The constant key intentionally creates one copy of each input
  // row per active route; callers filter those copies once the field is visible.
  const rows: any = input.pipe(
    map(([rowKey, row, callbackValue]: [unknown, unknown, unknown?]) => [
      PARENT_ROUTE_CROSS_KEY,
      [rowKey, row, callbackValue],
    ]),
  )
  const routes: any = parentKeyStream.pipe(
    map(([correlationKey, parentContext]) => [
      PARENT_ROUTE_CROSS_KEY,
      [correlationKey, parentContext],
    ]),
  )

  return rows.pipe(
    joinOperator(routes, `inner`),
    filter(([, [rowSide, routeSide]]: any) =>
      Boolean(rowSide != null && routeSide != null),
    ),
    map(([, [rowSide, routeSide]]: any) => {
      const [rowKey, row, callbackValue] = rowSide
      const [correlationKey, parentContext] = routeSide
      return assemble(rowKey, row, correlationKey, parentContext, callbackValue)
    }),
  ) as KeyedStream
}
