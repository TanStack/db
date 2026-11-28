import { includesCompiler } from '../compiler/includes-compiler.js'
import { materializeCompilation } from './materialized-pipeline.js'
import { BucketFacadeAdapter } from './bucket-facade-adapter.js'

/**
 * The include materializer and compiler helpers. `include()`, `toArray()`, and
 * `materialize()` carry it onto the query IR, so other apps do not bundle it.
 */
export const includesRuntime = {
  materializeCompilation,
  createBucketFacades: (
    ...args: ConstructorParameters<typeof BucketFacadeAdapter>
  ) => new BucketFacadeAdapter(...args),
  compiler: includesCompiler,
}

export type IncludesRuntime = typeof includesRuntime
