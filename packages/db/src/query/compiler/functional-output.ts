import {
  compilerIdentity,
  reduceCompilerOutput,
} from './compiler-provenance.js'
import type { ValueIdentity } from '../equality-value-identity.js'
import type { NamespacedAndKeyedStream, NamespacedRow } from '../../types.js'

/**
 * Retractions must remove the output previously contributed. A callback can
 * allocate a function or read a live Collection, so evaluating it again for a
 * negative input cannot reconstruct that output. D2's reduction retains the
 * old output and computes replacements from the current weighted input only.
 * Opaque carriers keep ignored user graphs outside both structural indexes.
 */
export function retainFunctionalOutput(
  input: NamespacedAndKeyedStream,
  project: (row: NamespacedRow) => Array<NamespacedRow>,
  identity: ValueIdentity,
): NamespacedAndKeyedStream {
  return reduceCompilerOutput(
    input,
    identity,
    (row) => compilerIdentity(row, identity),
    (current) =>
      current.flatMap(([row, weight]) =>
        project(row).map((value): [NamespacedRow, number] => [value, weight]),
      ),
  )
}
