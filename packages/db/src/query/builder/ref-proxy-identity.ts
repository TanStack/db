import type { RefProxy } from './ref-proxy.js'
import type { PropRef } from '../ir.js'

/**
 * Ref proxy traps answer this module-private key, so a user object shaped
 * like a ref proxy is never mistaken for one.
 */
export const REF_PROXY_BRAND: unique symbol = Symbol(`refProxy`)

/** Result projection has a scope distinct from every lexical source alias. */
export const SELECTED_RESULT_SCOPE: unique symbol =
  Symbol(`selectedResultScope`)

export function isSelectedResultRef(ref: object): boolean {
  return (ref as Record<symbol, unknown>)[SELECTED_RESULT_SCOPE] === true
}

/** A qualified input can share the result namespace's spelling. */
export function readsAuthoredSelected(ref: PropRef): boolean {
  return (
    ref.path[0] === `$selected` &&
    (ref.bindingId !== undefined ||
      (ref.sourceAlias === `$selected` && !isSelectedResultRef(ref)))
  )
}

/** The brand a ref proxy answers, or undefined for any other value. */
export function readRefProxyBrand(value: unknown): unknown {
  if (!value || typeof value !== `object`) return undefined
  try {
    const brand = (value as Record<symbol, unknown>)[REF_PROXY_BRAND]
    return brand === true || Array.isArray(brand) ? brand : undefined
  } catch {
    // A revoked proxy, such as a finished Immer draft, is not a ref proxy.
    return undefined
  }
}

export function isRefProxy(value: any): value is RefProxy {
  return (
    value && typeof value === `object` && readRefProxyBrand(value) !== undefined
  )
}
