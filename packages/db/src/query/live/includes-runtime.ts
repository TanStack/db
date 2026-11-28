import { includesBuilder } from '../builder/includes-builder.js'
import { includesCompiler } from '../compiler/includes-compiler.js'
import { materializeCompilation } from './materialized-pipeline.js'
import { BucketFacadeAdapter } from './bucket-facade-adapter.js'
import type { IncludesBuilder } from '../builder/includes-builder.js'

export interface IncludesRuntime {
  materializeCompilation: typeof materializeCompilation
  createBucketFacades: (
    ...args: ConstructorParameters<typeof BucketFacadeAdapter>
  ) => BucketFacadeAdapter
  builder: IncludesBuilder
  compiler: typeof includesCompiler
}

/**
 * The include materializer, builder, and compiler helpers. `include()`,
 * `toArray()`, and `materialize()` carry it onto the query IR, so other apps
 * do not bundle it.
 */
export const includesRuntime: IncludesRuntime = {
  materializeCompilation,
  createBucketFacades: (
    ...args: ConstructorParameters<typeof BucketFacadeAdapter>
  ) => new BucketFacadeAdapter(...args),
  builder: includesBuilder,
  compiler: includesCompiler,
}
