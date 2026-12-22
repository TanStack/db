/**
 * This oracle module owns the registration of `serialize`'s promises for the
 * supported scalar and flat finite-array values, checked on the text that
 * `serialize(value)` returns. Each caller passes the code it judges as
 * `owns`: `src/pg-serializer.ts#serialize`.
 *
 * ```ts
 * serialize('a,b')                       // → 'a,b', unchanged
 * serialize(42)                          // → '42', which strict numeric parsing reads back as 42
 * serialize(true)                        // → 'true'
 * serialize(null)                        // → ''
 * serialize(new Date(0))                 // → '1970-01-01T00:00:00.000Z'
 * serialize([1, null, undefined, 'a"b']) // → array text that decodes to [1, null, null, 'a"b']: every element in order, null and undefined both NULL
 * ```
 *
 * `pg-serializer-oracle.property.test.ts` states the scalar output laws and
 * the history grammar, `pg-serializer.test.ts` registers the nullish-empty
 * law, and `pg-serializer-finite-decoder.ts` holds the
 * independent finite-array decoder. Each `serializerProp` call registers one
 * named law with that file's comparison, 100 generated inputs and seed
 * 20260930. Limits: the supported scalar and flat finite-array domains; no
 * PostgreSQL acceptance or Electric provider casting claim.
 */
import { expect } from 'vitest'
import { oracleProperty } from '../../db/tests/oracle-property'
import { oracleFixedSeed } from '../../db/tests/oracle-config'
import { parseFiniteArray } from './pg-serializer-finite-decoder'
import {
  checkExistingElectricComparison,
  existingElectricComparison,
} from './electric-property-oracle'
import type { FiniteArrayValue } from './pg-serializer-finite-decoder'
import type { fc } from '@fast-check/vitest'
import type { FixedHistory } from '../../db/tests/oracle-property'

// The unchanged caller supplies the independent scalar or array comparison.
// This adapter changes registration only: both campaigns keep seed 20260930
// and 100 generated inputs. No new serializer model or state reach is claimed.
const registeredProperties = new Set<string>()
export function serializerProp<T>(
  property: string,
  [arbitrary]: [fc.Arbitrary<T>],
  {
    owns,
    fixed,
  }: {
    /** The production code the calling oracle file judges. */
    owns: ReadonlyArray<string>
    /** Named inputs that run through the same comparison. */
    fixed?: ReadonlyArray<FixedHistory<T>>
  },
) {
  return (name: string, check: (value: T) => void): void => {
    if (registeredProperties.has(name)) {
      throw new Error(`duplicate PostgreSQL serializer property: ${name}`)
    }
    registeredProperties.add(name)
    oracleProperty({
      id: property,
      owns,
      law: {
        statement: name,
        authority: `The established scalar output laws and independent finite-array decoder in pg-serializer-oracle.property.test.ts.`,
        limits: `The existing supported scalar and flat finite-array domains; no PostgreSQL acceptance or Electric provider casting claim.`,
      },
      histories: {
        arbitrary,
        runs: 100,
        fixedSeeds: [20260930],
        fixed,
      },
      ...existingElectricComparison(property, check),
      check: checkExistingElectricComparison,
    })
  }
}

export function expectFiniteArrayContents(
  input: ReadonlyArray<FiniteArrayValue | undefined>,
  output: string,
): void {
  expect(parseFiniteArray(output)).toEqual(input.map((value) => value ?? null))
}

// Keep the moved calibration's original 25-candidate search visible to budget accounting.
export const omissionCalibrationOptions: { numRuns: number; seed: number } =
  oracleFixedSeed(90701, {
    numRuns: 25,
  })
