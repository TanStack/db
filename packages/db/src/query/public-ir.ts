import { registerAllFuncEvaluators } from './compiler/func-evaluators.js'
import { Func as InternalFunc } from './ir.js'

export * from './ir.js'

export type Func<T = any> = InternalFunc<T>

// Constructing public IR by name can address any built-in. The builder and
// compiler use the same prototype while carrying only the evaluators they use.
export const Func: typeof InternalFunc = /* @__PURE__ */ new Proxy(
  InternalFunc,
  {
    construct(target, args, newTarget) {
      registerAllFuncEvaluators()
      return Reflect.construct(target, args, newTarget)
    },
  },
)
