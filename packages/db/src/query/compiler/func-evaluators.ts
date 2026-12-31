import {
  areValuesEqual,
  compareValues,
  isUint8Array,
  isUnorderable,
  normalizeValue,
} from '../../utils/comparison.js'
import { codedMessage, devBuild } from '../../error-message.js'
import type { FuncArgEvaluator, FuncCompiler } from './func-registry.js'
import type { Func } from '../ir.js'

// Unary functions share argument capture while preserving one evaluation per row.
function unary(evaluate: (value: unknown) => unknown) {
  return ([argument]: Array<FuncArgEvaluator>): FuncArgEvaluator =>
    (data) =>
      evaluate(argument!(data))
}

// Numeric functions share left-to-right argument evaluation and nullish zeros.
function binary(evaluate: (left: number, right: number) => unknown) {
  return ([left, right]: Array<FuncArgEvaluator>): FuncArgEvaluator =>
    (data) =>
      evaluate(left!(data) ?? 0, right!(data) ?? 0)
}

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

export function compileEq(
  compiledArgs: Array<FuncArgEvaluator>,
): FuncArgEvaluator {
  const argA = compiledArgs[0]!
  const argB = compiledArgs[1]!
  return (data) => {
    const rawA = argA(data)
    const rawB = argB(data)
    // Same-type strings, booleans, and numbers need no normalization; this is
    // the hot path for predicate scans and change filtering.
    const typeA = typeof rawA
    if (
      typeA === typeof rawB &&
      (typeA === `string` || typeA === `boolean` || typeA === `number`)
    ) {
      return rawA === rawB || (rawA !== rawA && rawB !== rawB)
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
  isGt: boolean,
  allowEq: boolean,
): (compiledArgs: Array<FuncArgEvaluator>) => FuncArgEvaluator {
  return (compiledArgs) => {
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
      const cmp = compareValues(a, b)
      return cmp === 0 ? allowEq : isGt ? cmp > 0 : cmp < 0
    }
  }
}

function compileLogical(
  shortCircuit: boolean,
): (compiledArgs: Array<FuncArgEvaluator>) => FuncArgEvaluator {
  return (compiledArgs) => (data) => {
    let hasUnknown = false
    for (const compiledArg of compiledArgs) {
      const result = compiledArg(data)
      if (result === shortCircuit) return shortCircuit
      if (isUnknown(result)) hasUnknown = true
    }
    return hasUnknown ? null : !shortCircuit
  }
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
 * Unescaped `%` matches any sequence of characters (including none),
 * unescaped `_` matches exactly one. A backslash is the default escape:
 * `\%`, `\_`, and `\\` are the literals `%`, `_`, and `\`. A backslash
 * before any other character is consumed and that character is literal. A
 * trailing backslash is a literal backslash. The pattern is matched with an
 * iterative two-pointer walk instead of being compiled to a RegExp: patterns
 * with many `%` wildcards would produce overlapping `.*` segments whose
 * catastrophic backtracking makes near-miss inputs take exponential time
 * (CWE-1333). The walk is O(value.length * pattern.length) in the worst case.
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
  const kinds: Array<number> = []
  const literals: Array<string> = []
  for (let index = 0; index < searchPattern.length; index++) {
    const unit = searchPattern[index]!
    if (unit === `\\` && index + 1 < searchPattern.length) {
      kinds.push(2)
      literals.push(searchPattern[index + 1]!)
      index++
    } else if (unit === `\\`) {
      kinds.push(2)
      literals.push(`\\`)
    } else if (unit === `%`) {
      kinds.push(0)
      literals.push(``)
    } else if (unit === `_`) {
      kinds.push(1)
      literals.push(``)
    } else {
      kinds.push(2)
      literals.push(unit)
    }
  }

  let valueIndex = 0
  let patternIndex = 0
  // Position of the most recent `%` and the value position it restarts from
  let starPatternIndex = -1
  let starValueIndex = 0

  while (valueIndex < searchValue.length) {
    const kind = kinds[patternIndex]
    if (kind === 0) {
      starPatternIndex = patternIndex
      starValueIndex = valueIndex
      patternIndex++
    } else if (
      kind === 1 ||
      (kind === 2 && literals[patternIndex] === searchValue[valueIndex])
    ) {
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
  while (kinds[patternIndex] === 0) {
    patternIndex++
  }
  return patternIndex === kinds.length
}

function compileLikePattern(
  caseInsensitive: boolean,
): (compiledArgs: Array<FuncArgEvaluator>) => FuncArgEvaluator {
  return (compiledArgs) => {
    const valueEvaluator = compiledArgs[0]!
    const patternEvaluator = compiledArgs[1]!
    return (data) => {
      const value = valueEvaluator(data)
      const pattern = patternEvaluator(data)
      if (isUnknown(value) || isUnknown(pattern)) return null
      return evaluateLike(value, pattern, caseInsensitive)
    }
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

function toDateValue(value: any): Date | null {
  const date =
    value instanceof Date
      ? value
      : typeof value === `string` || typeof value === `number`
        ? new Date(value)
        : null
  return date === null || Number.isNaN(date.getTime()) ? null : date
}

function evaluateStrftime(format: string, date: Date): string {
  const iso = date.toISOString()
  return format === `%Y-%m-%d` ? iso.slice(0, 10) : iso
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

// Received IR addresses this complete, private table by name. Define simple
// compilers at their sole entry instead of retaining a second binding layer. Its null
// prototype keeps Object member names outside the built-in opcode domain.
const builtInFuncCompilers = {
  __proto__: null,
  array: (args: Array<FuncArgEvaluator>) => (data: unknown) =>
    args.map((evaluate) => evaluate(data)),
  eq: compileEq,
  gt: compileComparison(true, false),
  gte: compileComparison(true, true),
  lt: compileComparison(false, false),
  lte: compileComparison(false, true),
  and: compileLogical(false),
  or: compileLogical(true),
  not: compileNot,
  in: compileIn,
  like: compileLikePattern(false),
  ilike: compileLikePattern(true),
  upper: unary((value) =>
    typeof value === `string` ? value.toUpperCase() : value,
  ),
  lower: unary((value) =>
    typeof value === `string` ? value.toLowerCase() : value,
  ),
  length: unary((value) =>
    typeof value === `string` || Array.isArray(value) ? value.length : 0,
  ),
  concat: compileConcat,
  coalesce: compileCoalesce,
  caseWhen: compileCaseWhen,
  add: binary((a, b) => a + b),
  subtract: binary((a, b) => a - b),
  multiply: binary((a, b) => a * b),
  divide: binary((a, b) => (b !== 0 ? a / b : null)),
  date: unary(
    (value) => toDateValue(value)?.toISOString().slice(0, 10) ?? null,
  ),
  datetime: unary((value) => toDateValue(value)?.toISOString() ?? null),
  strftime: compileStrftime,
  isUndefined: unary((value) => value === undefined),
  isNull: unary((value) => value === null),
}

export function getBuiltInFuncCompiler(name: string): FuncCompiler | undefined {
  return (
    builtInFuncCompilers[name as keyof typeof builtInFuncCompilers] ?? undefined
  )
}
