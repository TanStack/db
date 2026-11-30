import {
  compileExpression as compile,
  compileSingleRowExpression as compileSingleRow,
} from './evaluators.js'
import { registerAllFuncEvaluators } from './func-evaluators.js'
import type { BasicExpression } from '../ir.js'

// Adapters can receive plain IR from another process without authoring the
// expression locally. Either public compiler can be their first entry point.
export function compileExpression(
  expression: BasicExpression,
  isSingleRow = false,
) {
  registerAllFuncEvaluators()
  return compile(expression, isSingleRow)
}

export function compileSingleRowExpression(expression: BasicExpression) {
  registerAllFuncEvaluators()
  return compileSingleRow(expression)
}
