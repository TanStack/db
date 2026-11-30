import { includesRuntime } from '../live/includes-runtime.js'
import { registerAllFuncEvaluators } from './func-evaluators.js'
import { compileQuery as compile } from './index.js'

export function compileQuery(...args: Parameters<typeof compile>) {
  registerAllFuncEvaluators()
  // The public signature accepted a parent stream before the runtime became
  // an explicit capability shared by recursive compilation.
  if (args[10]) args[13] ??= includesRuntime
  return compile(...args)
}
