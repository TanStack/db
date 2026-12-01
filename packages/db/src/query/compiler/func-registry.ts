import type { Func } from '../ir.js'

export type FuncArgEvaluator = (data: any) => any
export type FuncCompiler = (
  compiledArgs: Array<FuncArgEvaluator>,
  func: Func,
) => FuncArgEvaluator
