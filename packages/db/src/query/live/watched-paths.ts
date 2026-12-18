import { sameRowValue } from '../../utils.js'

/**
 * Normalized set of row property paths read by a query or union of queries.
 * Single-segment paths live in `flatKeys`; deeper paths live in `nestedPaths`
 * with any path subsumed by a watched ancestor removed.
 */
export interface WatchedPaths {
  readonly flatKeys: ReadonlyArray<string>
  readonly nestedPaths: ReadonlyArray<ReadonlyArray<string>>
}

/**
 * Deduplicates property paths using length-prefixed keys (so `\0` or `.` inside
 * property names cannot collide) and drops nested paths already covered by a
 * watched ancestor path.
 */
export function normalizeWatchedPaths(
  rawPaths: Array<ReadonlyArray<string>>,
): WatchedPaths {
  rawPaths.sort((a, b) => a.length - b.length)
  const flatSet = new Set<string>()
  const nestedSeen = new Set<string>()
  const nestedPaths: Array<ReadonlyArray<string>> = []

  for (const path of rawPaths) {
    if (path.length === 1) {
      flatSet.add(path[0]!)
    } else if (path.length > 1) {
      const first = path[0]!
      if (flatSet.has(first)) continue
      let subsumed = false
      let prefix = `${first.length}:${first}`
      for (let j = 1; j < path.length - 1; j++) {
        const segment = path[j]!
        prefix += `/${segment.length}:${segment}`
        if (nestedSeen.has(prefix)) {
          subsumed = true
          break
        }
      }
      if (subsumed) continue
      const last = path[path.length - 1]!
      const key = `${prefix}/${last.length}:${last}`
      if (nestedSeen.has(key)) continue
      nestedSeen.add(key)
      nestedPaths.push(path)
    }
  }

  return {
    flatKeys: [...flatSet],
    nestedPaths,
  }
}

/** Merges multiple `WatchedPaths` sets into one deduplicated union. */
export function mergeWatchedPaths(
  watchedList: ReadonlyArray<WatchedPaths>,
): WatchedPaths {
  const rawPaths: Array<ReadonlyArray<string>> = []
  for (const watched of watchedList) {
    for (const flatKey of watched.flatKeys) {
      rawPaths.push([flatKey])
    }
    for (const nestedPath of watched.nestedPaths) {
      rawPaths.push(nestedPath)
    }
  }
  return normalizeWatchedPaths(rawPaths)
}

function readWatchedPath(obj: unknown, path: ReadonlyArray<string>): unknown {
  let cur: unknown = obj
  for (const segment of path) {
    if (cur == null) return undefined
    cur = (cur as Record<string, unknown>)[segment]
  }
  return cur
}

function sameWatchedValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (
    a === null ||
    b === null ||
    typeof a !== `object` ||
    typeof b !== `object`
  ) {
    return false
  }
  return sameRowValue(a, b)
}

/**
 * Returns true when `prev` and `next` have equal values at every watched path.
 */
export function areWatchedPathsEqual(
  prev: unknown,
  next: unknown,
  watched: WatchedPaths,
): boolean {
  if (prev === next) return true
  if (prev == null || next == null) return false
  const prevRecord = prev as Record<string, unknown>
  const nextRecord = next as Record<string, unknown>
  const { flatKeys, nestedPaths } = watched
  for (const key of flatKeys) {
    if (!sameWatchedValue(prevRecord[key], nextRecord[key])) return false
  }
  for (const path of nestedPaths) {
    if (
      !sameWatchedValue(
        readWatchedPath(prev, path),
        readWatchedPath(next, path),
      )
    ) {
      return false
    }
  }
  return true
}
