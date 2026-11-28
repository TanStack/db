// Base-62 fractional indexing (`generateKeyBetween`), producing identical keys
// to `fractional-indexing` with the default base-62 alphabet, without custom-
// alphabet validation or unused helpers.
const DIGITS = `0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz`
const ZERO = `0`
const SMALLEST_INTEGER = `A${ZERO.repeat(26)}`

function integerLength(head: string): number {
  const code = head.charCodeAt(0)
  return code >= 97 ? code - 95 : 92 - code
}

function getIntegerPart(key: string): string {
  return key.slice(0, integerLength(key[0]!))
}

function midpoint(a: string, b: string | null): string {
  if (b) {
    let n = 0
    while ((a[n] || ZERO) === b[n]) n++
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n))
  }
  const digitA = a ? DIGITS.indexOf(a[0]!) : 0
  const digitB = b ? DIGITS.indexOf(b[0]!) : 62
  if (digitB - digitA > 1) {
    return DIGITS[Math.round(0.5 * (digitA + digitB))]!
  }
  if (b && b.length > 1) return b.slice(0, 1)
  return DIGITS[digitA]! + midpoint(a.slice(1), null)
}

function incrementInteger(x: string): string | null {
  const head = x[0]!
  let carry = ``
  for (let i = x.length - 1; i >= 1; i--) {
    const d = DIGITS.indexOf(x[i]!) + 1
    if (d === 62) carry = ZERO + carry
    else return head + x.slice(1, i) + DIGITS[d]! + carry
  }
  if (head === `Z`) return `a0`
  if (head === `z`) return null
  const next = String.fromCharCode(head.charCodeAt(0) + 1)
  return next + (next > `a` ? carry + ZERO : carry.slice(1))
}

function decrementInteger(x: string): string | null {
  const head = x[0]!
  let borrow = ``
  for (let i = x.length - 1; i >= 1; i--) {
    const d = DIGITS.indexOf(x[i]!) - 1
    if (d === -1) borrow = `z` + borrow
    else return head + x.slice(1, i) + DIGITS[d]! + borrow
  }
  if (head === `a`) return `Zz`
  if (head === `A`) return null
  const prev = String.fromCharCode(head.charCodeAt(0) - 1)
  return prev + (prev < `Z` ? borrow + `z` : borrow.slice(1))
}

/**
 * Generates a base-62 fractional index string that sorts strictly between
 * `a` and `b` in code-point order (or before `b` / after `a` when null).
 */
export function generateKeyBetween(
  a: string | null,
  b: string | null,
): string {
  if (a != null && b != null && a > b) {
    const tmp = a
    a = b
    b = tmp
  }
  if (a == null) {
    if (b == null) return `a0`
    const ib = getIntegerPart(b)
    const fracB = b.slice(ib.length)
    if (ib === SMALLEST_INTEGER) return ib + midpoint(``, fracB)
    if (ib < b) return ib
    const res = decrementInteger(ib)
    if (res == null) throw new Error(`cannot decrement any more`)
    return res
  }
  if (b == null) {
    const ia = getIntegerPart(a)
    const fracA = a.slice(ia.length)
    return incrementInteger(ia) ?? ia + midpoint(fracA, null)
  }
  const ia = getIntegerPart(a)
  const fracA = a.slice(ia.length)
  const ib = getIntegerPart(b)
  const fracB = b.slice(ib.length)
  if (ia === ib) return ia + midpoint(fracA, fracB)
  const i = incrementInteger(ia)
  if (i == null) throw new Error(`cannot increment any more`)
  return i < b ? i : ia + midpoint(fracA, null)
}
