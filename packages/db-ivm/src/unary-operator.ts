import { StreamBuilder } from './d2.js'
import { DifferenceStreamWriter } from './graph.js'
import type {
  BinaryOperator,
  DifferenceStreamReader,
  UnaryOperator,
} from './graph.js'
import type { IStreamBuilder, PipedOperator } from './types.js'

// Share graph wiring, while each public operator keeps its own constructor,
// inheritance and run/inner dispatch.
export function unaryOperator<T, U, Args extends Array<unknown>>(
  Operator: new (
    id: number,
    input: DifferenceStreamReader<T>,
    output: DifferenceStreamWriter<U>,
    ...args: Args
  ) => UnaryOperator<T | U>,
  ...args: Args
): PipedOperator<T, U> {
  return (stream) => {
    const output = new StreamBuilder<U>(
      stream.graph,
      new DifferenceStreamWriter<U>(),
    )
    stream.graph.addOperator(
      new Operator(
        stream.graph.getNextOperatorId(),
        stream.connectReader(),
        output.writer,
        ...args,
      ),
    )
    return output
  }
}

// Binary operators share graph admission and stream wiring. Keep their
// constructors and error messages on their respective public entry points.
export function binaryOperator<A, B, U, Args extends Array<unknown>>(
  Operator: new (
    id: number,
    inputA: DifferenceStreamReader<A>,
    inputB: DifferenceStreamReader<B>,
    output: DifferenceStreamWriter<U>,
    ...args: Args
  ) => BinaryOperator<A | B | U>,
  other: IStreamBuilder<B>,
  operation: `concat` | `join`,
  ...args: Args
): PipedOperator<A, U> {
  return (stream) => {
    if (stream.graph !== other.graph)
      throw new Error(`Cannot ${operation} streams from different graphs`)
    const output = new StreamBuilder<U>(
      stream.graph,
      new DifferenceStreamWriter<U>(),
    )
    stream.graph.addOperator(
      new Operator(
        stream.graph.getNextOperatorId(),
        stream.connectReader(),
        other.connectReader(),
        output.writer,
        ...args,
      ),
    )
    return output
  }
}
