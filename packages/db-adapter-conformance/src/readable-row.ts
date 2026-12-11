/**
 * The read walk of ROW-READ: a row value an adapter writes can be read in
 * full, and stays readable while the Collection holds it. Decision by Kyle
 * Mathews (GitHub KyleAMathews), 2026-12-11: a sync source that writes a row
 * that throws on a read has a bug, which these conformance oracles judge;
 * core does nothing for it.
 *
 * "In full" is every enumerable own field, string or symbol, and every Map
 * and Set entry, recursively, of every object, a function included. A
 * getter runs once per walk, and a revoked Proxy, callable or not, throws on
 * its first trap. A value already visited in this walk is not
 * read again, so a cycle ends. The walk is the conformance package's own
 * code: production never runs it.
 */

import { describeOracleCleanupError } from './cleanup-diagnostics'

/** Each entry of a Map, or undefined for any other value. */
function mapEntries(value: object): Array<[unknown, unknown]> | undefined {
  try {
    // A brand check: it throws for anything that is not a Map, a revoked
    // Proxy included, and it runs no code of the value's own.
    return Array.from(Map.prototype.entries.call(value))
  } catch {
    return undefined
  }
}

/** Each member of a Set, or undefined for any other value. */
function setMembers(value: object): Array<unknown> | undefined {
  try {
    return Array.from(Set.prototype.values.call(value))
  } catch {
    return undefined
  }
}

// A thrown value can itself refuse conversion (a null-prototype object, a
// revoked Proxy), so the description never throws.
const describeError = (error: unknown) => {
  try {
    if (error instanceof Error) return `${error.name}: ${error.message}`
  } catch {
    // A revoked Proxy throws from `instanceof`.
  }
  return describeOracleCleanupError(error)
}

/**
 * Reads `value` in full. Returns `undefined` when every read returns, or the
 * path of the first read that throws and its error, such as
 * `row.meta.rank threw Error: gone`.
 */
export function unreadableRead(
  value: unknown,
  root: string = `row`,
): string | undefined {
  const seen = new Set<object>()
  const visit = (current: unknown, path: string): string | undefined => {
    if (
      current === null ||
      (typeof current !== `object` && typeof current !== `function`)
    )
      return undefined
    if (seen.has(current)) return undefined
    seen.add(current)
    const entries = mapEntries(current)
    if (entries) {
      for (const [at, [key, entry]] of entries.entries()) {
        const found =
          visit(key, `${path} key ${at}`) ?? visit(entry, `${path} entry ${at}`)
        if (found) return found
      }
    }
    const members = setMembers(current)
    if (members) {
      for (const [at, member] of members.entries()) {
        const found = visit(member, `${path} member ${at}`)
        if (found) return found
      }
    }
    let keys: Array<string | symbol>
    try {
      keys = Reflect.ownKeys(current).filter((key) =>
        Object.prototype.propertyIsEnumerable.call(current, key),
      )
    } catch (error) {
      return `${path} threw ${describeError(error)}`
    }
    for (const key of keys) {
      const fieldPath = `${path}.${String(key)}`
      let field: unknown
      try {
        field = (current as Record<string | symbol, unknown>)[key]
      } catch (error) {
        return `${fieldPath} threw ${describeError(error)}`
      }
      const found = visit(field, fieldPath)
      if (found) return found
    }
    return undefined
  }
  return visit(value, root)
}
