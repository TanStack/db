import { BinaryOperator } from '../graph.js'
import { binaryOperator } from '../unary-operator.js'
import type { IStreamBuilder, PipedOperator } from '../types.js'

/**
 * Operator that concatenates two input streams
 */
export class ConcatOperator<T, T2> extends BinaryOperator<T | T2> {
  run(): void {
    for (const message of this.inputAMessages()) {
      this.output.sendData(message)
    }

    for (const message of this.inputBMessages()) {
      this.output.sendData(message)
    }
  }
}

/**
 * Concatenates two input streams
 * @param other - The other stream to concatenate
 */
export function concat<T, T2>(
  other: IStreamBuilder<T2>,
): PipedOperator<T, T | T2> {
  return binaryOperator<T, T2, T | T2, []>(
    ConcatOperator<T, T2>,
    other,
    `concat`,
  )
}
