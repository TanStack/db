import {
  areValuesEqual,
  compareValues,
  isUint8Array,
  isUnorderable,
  normalizeValue,
} from '../../utils/comparison.js'
import { codedMessage, devBuild } from '../../error-message.js'
import { registerFuncCompiler } from './func-registry.js'
import type { FuncArgEvaluator, FuncCompiler } from './func-registry.js'
import type { Func } from '../ir.js'

/**
 * Helper function to check if a value is null or undefined (represents UNKNOWN in 3-valued logic)
 */
function isUnknown(value: any): boolean {
  return value === null || value === undefined
}

function normalizeEqualityOperand(value: unknown): unknown {
  // Byte comparison needs no Map-key encoding, even for large binary values.
  return isUint8Array(value) ? value : normalizeValue(value)
}

/**
 * Equality that follows PostgreSQL float semantics for `NaN`/invalid Dates:
 * such values are equal to one another and unequal to anything else. For all
 * other values it defers to {@link areValuesEqual}. Operands must not be
 * null/undefined (callers handle UNKNOWN first).
 */
function valuesEqual(a: any, b: any): boolean {
  if (isUnorderable(a) || isUnorderable(b)) {
    return isUnorderable(a) && isUnorderable(b)
  }
  return areValuesEqual(a, b)
}

export function isCaseWhenConditionTrue(value: any): boolean {
  return Boolean(value)
}

export function compileArray(
  compiledArgs: Array<FuncArgEvaluator>,
): FuncArgEvaluator {
  return (data) => compiledArgs.map((evaluate) => evaluate(data))
}

export function compileEq(
  compiledArgs: Array<FuncArgEvaluator>,
): FuncArgEvaluator {
  const argA = compiledArgs[0]!
  const argB = compiledArgs[1]!
  return (data) => {
    const rawA = argA(data)
    const rawB = argB(data)
    // Same-type strings and booleans need no normalization; this is the
    // hot path for predicate scans and change filtering.
    const typeA = typeof rawA
    if (
      typeA === typeof rawB &&
      (typeA === `string` || typeA === `boolean`)
    ) {
      return rawA === rawB
    }
    const a = normalizeEqualityOperand(rawA)
    const b = normalizeEqualityOperand(rawB)
    // In 3-valued logic, any comparison with null/undefined returns UNKNOWN
    if (isUnknown(a) || isUnknown(b)) {
      return null
    }
    // NaN/invalid Dates are equal to one another (PostgreSQL semantics);
    // otherwise use areValuesEqual for proper Uint8Array/Buffer comparison
    return valuesEqual(a, b)
  }
}

function compileComparison(
  compiledArgs: Array<FuncArgEvaluator>,
  isGt: boolean,
  allowEq: boolean,
): FuncArgEvaluator {
  const argA = compiledArgs[0]!
  const argB = compiledArgs[1]!
  return (data) => {
    const a = argA(data)
    const b = argB(data)
    if (isUnknown(a) || isUnknown(b)) return null
    if (isUnorderable(a) || isUnorderable(b)) {
      const primary = isGt ? a : b
      const secondary = isGt ? b : a
      return allowEq
        ? isUnorderable(primary)
        : isUnorderable(primary) && !isUnorderable(secondary)
    }
    const cmp = isGt ? compareValues(a, b) : compareValues(b, a)
    return allowEq ? cmp >= 0 : cmp > 0
  }
}

export function compileGt(
  compiledArgs: Array<FuncArgEvaluator>,
): FuncArgEvaluator {
  return compileComparison(compiledArgs, true, false)
}

export function compileGte(
  compiledArgs: Array<FuncArgEvaluator>,
): FuncArgEvaluator {
  return compileComparison(compiledArgs, true, true)
}

export function compileLt(
  compiledArgs: Array<FuncArgEvaluator>,
): FuncArgEvaluator {
  return compileComparison(compiledArgs, false, false)
}

export function compileLte(
  compiledArgs: Array<FuncArgEvaluator>,
): FuncArgEvaluator {
  return compileComparison(compiledArgs, false, true)
}

function compileLogical(
  compiledArgs: Array<FuncArgEvaluator>,
  shortCircuit: boolean,
): FuncArgEvaluator {
  return (data) => {
    let hasUnknown = false
    for (const compiledArg of compiledArgs) {
      const result = compiledArg(data)
      if (result === shortCircuit) return shortCircuit
      if (isUnknown(result)) hasUnknown = true
    }
    return hasUnknown ? null : !shortCircuit
  }
}

export function compileAnd(
  compiledArgs: Array<FuncArgEvaluator>,
): FuncArgEvaluator {
  return compileLogical(compiledArgs, false)
}

export function compileOr(
  compiledArgs: Array<FuncArgEvaluator>,
): FuncArgEvaluator {
  return compileLogical(compiledArgs, true)
}

export function compileNot(
  compiledArgs: Array<FuncArgEvaluator>,
): FuncArgEvaluator {
  const arg = compiledArgs[0]!
  return (data) => {
    // 3-valued logic for NOT:
    // - NOT null = null
    // - NOT true = false
    // - NOT false = true
    const result = arg(data)
    if (isUnknown(result)) {
      return null
    }
    return !result
  }
}

export function compileIn(
  compiledArgs: Array<FuncArgEvaluator>,
  func: Func,
): FuncArgEvaluator {
  const valueEvaluator = compiledArgs[0]!
  const arrayEvaluator = compiledArgs[1]!
  const list = func.args[1]!
  if (list.type === `val` && Array.isArray(list.value)) {
    // A constant list, such as join demand's key list, becomes a Set of
    // normalized keys. Set membership uses SameValueZero, which matches
    // `valuesEqual` on normalized operands: NaN equals NaN and -0 equals
    // 0. Byte arrays stay out of the Set and compare by content, so no
    // byte array is encoded as a string.
    const items = list.value.filter((item) => !isUnknown(item))
    const bytes = items.filter(isUint8Array)
    const keys = new Set(
      items.filter((item) => !isUint8Array(item)).map(normalizeValue),
    )
    return (data) => {
      const value = valueEvaluator(data)
      if (isUnknown(value)) return null
      return isUint8Array(value)
        ? bytes.some((item) => areValuesEqual(item, value))
        : keys.has(normalizeValue(value))
    }
  }
  return (data) => {
    const value = normalizeEqualityOperand(valueEvaluator(data))
    const array = arrayEvaluator(data)
    // In 3-valued logic, if the value is null/undefined, return UNKNOWN
    if (isUnknown(value)) {
      return null
    }
    if (!Array.isArray(array)) {
      return false
    }
    return array.some((item) =>
      valuesEqual(normalizeEqualityOperand(item), value),
    )
  }
}

/**
 * Evaluates LIKE/ILIKE patterns
 *
 * `%` matches any sequence of characters (including none), `_` matches
 * exactly one. The pattern is matched with an iterative two-pointer walk
 * instead of being compiled to a RegExp: patterns with many `%` wildcards
 * would produce overlapping `.*` segments whose catastrophic backtracking
 * makes near-miss inputs take exponential time (CWE-1333). The walk is
 * O(value.length * pattern.length) in the worst case.
 */
function evaluateLike(
  value: any,
  pattern: any,
  caseInsensitive: boolean,
): boolean {
  if (typeof value !== `string` || typeof pattern !== `string`) {
    return false
  }

  const searchValue = caseInsensitive ? value.toLowerCase() : value
  const searchPattern = caseInsensitive ? pattern.toLowerCase() : pattern

  let valueIndex = 0
  let patternIndex = 0
  // Position of the most recent `%` and the value position it restarts from
  let starPatternIndex = -1
  let starValueIndex = 0

  while (valueIndex < searchValue.length) {
    const patternChar =
      patternIndex < searchPattern.length
        ? searchPattern[patternIndex]
        : undefined
    if (patternChar === `%`) {
      starPatternIndex = patternIndex
      starValueIndex = valueIndex
      patternIndex++
    } else if (patternChar === `_` || patternChar === searchValue[valueIndex]) {
      valueIndex++
      patternIndex++
    } else if (starPatternIndex !== -1) {
      // Mismatch after a `%`: let it consume one more character and retry
      starValueIndex++
      valueIndex = starValueIndex
      patternIndex = starPatternIndex + 1
    } else {
      return false
    }
  }

  // The value is consumed; only trailing `%` wildcards may remain
  while (searchPattern[patternIndex] === `%`) {
    patternIndex++
  }
  return patternIndex === searchPattern.length
}

function compileLikePattern(
  compiledArgs: Array<FuncArgEvaluator>,
  caseInsensitive: boolean,
): FuncArgEvaluator {
  const valueEvaluator = compiledArgs[0]!
  const patternEvaluator = compiledArgs[1]!
  return (data) => {
    const value = valueEvaluator(data)
    const pattern = patternEvaluator(data)
    if (isUnknown(value) || isUnknown(pattern)) return null
    return evaluateLike(value, pattern, caseInsensitive)
  }
}

export function compileLike(
  compiledArgs: Array<FuncArgEvaluator>,
): FuncArgEvaluator {
  return compileLikePattern(compiledArgs, false)
}

export function compileIlike(
  compiledArgs: Array<FuncArgEvaluator>,
): FuncArgEvaluator {
  return compileLikePattern(compiledArgs, true)
}

export function compileUpper(
  compiledArgs: Array<FuncArgEvaluator>,
): FuncArgEvaluator {
  const arg = compiledArgs[0]!
  return (data) => {
    const value = arg(data)
    return typeof value === `string` ? value.toUpperCase() : value
  }
}

export function compileLower(
  compiledArgs: Array<FuncArgEvaluator>,
): FuncArgEvaluator {
  const arg = compiledArgs[0]!
  return (data) => {
    const value = arg(data)
    return typeof value === `string` ? value.toLowerCase() : value
  }
}

export function compileLength(
  compiledArgs: Array<FuncArgEvaluator>,
): FuncArgEvaluator {
  const arg = compiledArgs[0]!
  return (data) => {
    const value = arg(data)
    if (typeof value === `string`) {
      return value.length
    }
    if (Array.isArray(value)) {
      return value.length
    }
    return 0
  }
}

export function compileConcat(
  compiledArgs: Array<FuncArgEvaluator>,
): FuncArgEvaluator {
  return (data) => {
    return compiledArgs
      .map((evaluator) => {
        const arg = evaluator(data)
        try {
          return String(arg ?? ``)
        } catch {
          try {
            return JSON.stringify(arg) || ``
          } catch {
            return `[object]`
          }
        }
      })
      .join(``)
  }
}

export function compileCoalesce(
  compiledArgs: Array<FuncArgEvaluator>,
): FuncArgEvaluator {
  return (data) => {
    for (const evaluator of compiledArgs) {
      const value = evaluator(data)
      if (value !== null && value !== undefined) {
        return value
      }
    }
    return null
  }
}

export function compileCaseWhen(
  compiledArgs: Array<FuncArgEvaluator>,
): FuncArgEvaluator {
  const hasDefaultValue = compiledArgs.length % 2 === 1
  const pairCount = Math.floor(compiledArgs.length / 2)

  if (compiledArgs.length < 2) {
    throw new Error(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `caseWhen() requires at least two arguments`
        : codedMessage(127),
    )
  }

  return (data) => {
    for (let i = 0; i < pairCount; i++) {
      const condition = compiledArgs[i * 2]!
      if (isCaseWhenConditionTrue(condition(data))) {
        const value = compiledArgs[i * 2 + 1]!
        return value(data)
      }
    }

    if (hasDefaultValue) {
      return compiledArgs[compiledArgs.length - 1]!(data)
    }

    return null
  }
}

export function compileAdd(
  compiledArgs: Array<FuncArgEvaluator>,
): FuncArgEvaluator {
  const argA = compiledArgs[0]!
  const argB = compiledArgs[1]!
  return (data) => {
    const a = argA(data)
    const b = argB(data)
    return (a ?? 0) + (b ?? 0)
  }
}

export function compileSubtract(
  compiledArgs: Array<FuncArgEvaluator>,
): FuncArgEvaluator {
  const argA = compiledArgs[0]!
  const argB = compiledArgs[1]!
  return (data) => {
    const a = argA(data)
    const b = argB(data)
    return (a ?? 0) - (b ?? 0)
  }
}

export function compileMultiply(
  compiledArgs: Array<FuncArgEvaluator>,
): FuncArgEvaluator {
  const argA = compiledArgs[0]!
  const argB = compiledArgs[1]!
  return (data) => {
    const a = argA(data)
    const b = argB(data)
    return (a ?? 0) * (b ?? 0)
  }
}

export function compileDivide(
  compiledArgs: Array<FuncArgEvaluator>,
): FuncArgEvaluator {
  const argA = compiledArgs[0]!
  const argB = compiledArgs[1]!
  return (data) => {
    const a = argA(data)
    const b = argB(data)
    const divisor = b ?? 0
    return divisor !== 0 ? (a ?? 0) / divisor : null
  }
}

function toDateValue(value: any): Date | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value
  }

  if (typeof value === `string` || typeof value === `number`) {
    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime()) ? null : parsed
  }

  return null
}

function evaluateStrftime(format: string, date: Date): string {
  const iso = date.toISOString()
  return format === `%Y-%m-%d` ? iso.slice(0, 10) : iso
}

export function compileDate(
  compiledArgs: Array<FuncArgEvaluator>,
): FuncArgEvaluator {
  const arg = compiledArgs[0]!
  return (data) => {
    const value = arg(data)
    const dateValue = toDateValue(value)
    return dateValue ? dateValue.toISOString().slice(0, 10) : null
  }
}

export function compileDatetime(
  compiledArgs: Array<FuncArgEvaluator>,
): FuncArgEvaluator {
  const arg = compiledArgs[0]!
  return (data) => {
    const value = arg(data)
    const dateValue = toDateValue(value)
    return dateValue ? dateValue.toISOString() : null
  }
}

export function compileStrftime(
  compiledArgs: Array<FuncArgEvaluator>,
): FuncArgEvaluator {
  const formatArg = compiledArgs[0]!
  const sourceArg = compiledArgs[1]!
  return (data) => {
    const format = formatArg(data)
    if (typeof format !== `string`) {
      return null
    }
    const sourceValue = sourceArg(data)
    const dateValue = toDateValue(sourceValue)
    if (!dateValue) {
      return null
    }
    return evaluateStrftime(format, dateValue)
  }
}

export function compileIsUndefined(
  compiledArgs: Array<FuncArgEvaluator>,
): FuncArgEvaluator {
  const arg = compiledArgs[0]!
  return (data) => arg(data) === undefined
}

export function compileIsNull(
  compiledArgs: Array<FuncArgEvaluator>,
): FuncArgEvaluator {
  const arg = compiledArgs[0]!
  return (data) => arg(data) === null
}

let allRegistered = false

/**
 * Registers fallback evaluators for every built-in IR function name so
 * wire-deserialized or hand-constructed `IR.Func` nodes evaluate without
 * going through the query builder helpers.
 *
 * @internal
 */
export function registerAllFuncEvaluators(): void {
  if (allRegistered) return
  allRegistered = true
  const entries: Array<[string, FuncCompiler]> = [
    [`array`, compileArray],
    [`eq`, compileEq],
    [`gt`, compileGt],
    [`gte`, compileGte],
    [`lt`, compileLt],
    [`lte`, compileLte],
    [`and`, compileAnd],
    [`or`, compileOr],
    [`not`, compileNot],
    [`in`, compileIn],
    [`like`, compileLike],
    [`ilike`, compileIlike],
    [`upper`, compileUpper],
    [`lower`, compileLower],
    [`length`, compileLength],
    [`concat`, compileConcat],
    [`coalesce`, compileCoalesce],
    [`caseWhen`, compileCaseWhen],
    [`add`, compileAdd],
    [`subtract`, compileSubtract],
    [`multiply`, compileMultiply],
    [`divide`, compileDivide],
    [`date`, compileDate],
    [`datetime`, compileDatetime],
    [`strftime`, compileStrftime],
    [`isUndefined`, compileIsUndefined],
    [`isNull`, compileIsNull],
  ]
  for (const [name, compiler] of entries) {
    registerFuncCompiler(name, compiler)
  }
}
