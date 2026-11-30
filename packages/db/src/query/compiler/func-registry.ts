import type { Func } from '../ir.js'

export type FuncArgEvaluator = (data: any) => any

export type FuncCompiler = (
  compiledArgs: Array<FuncArgEvaluator>,
  func: Func,
) => FuncArgEvaluator

// Per-Func compilers stay off the IR object so Reflect.ownKeys,
// remote-subset-wire validation, and ir-stable-identity see only { type, name, args }.
const funcCompilers = new WeakMap<object, FuncCompiler>()
const fallbackFuncCompilers = new Map<string, FuncCompiler>()

export function attachFuncCompiler<T extends { name: string }>(
  func: T,
  compiler: FuncCompiler,
): T {
  funcCompilers.set(func, compiler)
  // Recording by name on first call keeps cloned IR (e.g. Object.assign copies)
  // working without introducing a top-level side effect that defeats tree-shaking.
  fallbackFuncCompilers.set(func.name, compiler)
  return func
}

export function copyFuncCompiler<T extends object>(
  source: object,
  target: T,
): T {
  const compiler = funcCompilers.get(source)
  if (compiler) funcCompilers.set(target, compiler)
  return target
}

export function getFuncCompiler(func: object): FuncCompiler | undefined {
  return funcCompilers.get(func)
}

export function registerFuncCompiler(
  name: string,
  compiler: FuncCompiler,
): void {
  fallbackFuncCompilers.set(name, compiler)
}

export function getFallbackFuncCompiler(
  name: string,
): FuncCompiler | undefined {
  return fallbackFuncCompilers.get(name)
}
