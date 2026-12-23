// @vitest-environment node
/**
 * This oracle owns how the remote subset wire treats a load with a relation
 * hint, checked on its admission and on the request it transports. It owns
 * `src/remote-subset-wire.ts#visitLoadSubsetOptions`.
 *
 * ```ts
 * validateRemoteSubsetOptions({ where, limit: 3, relations })    // → returns
 * toTransportedLoadSubsetOptions({ where, limit: 3, relations }) // → the same request as for { where, limit: 3 }
 * ```
 *
 * # A relation hint does not cross the remote subset wire
 *
 * ## Contract
 *
 * Issue #2124: `LoadSubsetOptions.relations` is an optional hint, and an
 * adapter that ignores it returns a superset. The remote subset wire admits a
 * load with a hint and transports the same request as the load without it, so
 * the remote side never drops a root row that passes.
 *
 * ## Limits
 *
 * Four request shapes by four hints, at `validateRemoteSubsetOptions` and
 * `toTransportedLoadSubsetOptions`. No remote tab or OPFS worker.
 *
 * ## Model
 *
 * The same request without its hint states the expected transported request.
 */
import { expect } from 'vitest'
import { IR } from '@tanstack/db'
import { oracleProperty } from '../../db/tests/oracle-config'
import {
  forwardAssertionJudgment,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../../db/tests/oracle-assertion-adapter'
import {
  toTransportedLoadSubsetOptions,
  validateRemoteSubsetOptions,
} from '../src/remote-subset-wire'
import type { LoadSubsetOptions, LoadSubsetRelation } from '@tanstack/db'

const status = new IR.Func(`eq`, [
  new IR.PropRef([`status`]),
  new IR.Value(`open`),
])
const requests: Record<string, LoadSubsetOptions> = {
  unconstrained: {},
  limited: { limit: 2 },
  filtered: { where: status, limit: 3 },
  ordered: {
    where: status,
    orderBy: [
      {
        expression: new IR.PropRef([`rank`]),
        compareOptions: { direction: `asc`, nulls: `first` },
      },
    ],
    limit: 2,
    offset: 1,
  } as unknown as LoadSubsetOptions,
}
const on = { parent: [`ownerId`], child: [`id`] }
const active = new IR.Func(`eq`, [
  new IR.PropRef([`active`]),
  new IR.Value(true),
])
const hints: Record<string, Array<LoadSubsetRelation>> = {
  some: [{ quantifier: `some`, collectionId: `owners`, on }],
  none: [{ quantifier: `none`, collectionId: `owners`, on }],
  'some with a related filter': [
    { quantifier: `some`, collectionId: `owners`, on, where: active },
  ],
  'two relations': [
    { quantifier: `some`, collectionId: `owners`, on, where: active },
    { quantifier: `none`, collectionId: `teams`, on },
  ],
}
const cases = Object.keys(requests).flatMap((request) =>
  Object.keys(hints).map((hint) => ({ request, hint })),
)

oracleProperty({
  id: `persistence.remote-subset-relations`,
  law: {
    statement: `A load with a relation hint is admitted by the remote subset wire, which transports the same request as the load without the hint.`,
    authority: `Issue #2124: a relation hint is optional to apply, and ignoring it returns a superset.`,
    limits: `Four request shapes by four hints at the wire functions, with no remote tab.`,
  },
  owns: ['src/remote-subset-wire.ts#visitLoadSubsetOptions'],
  histories: cases,
  label: ({ request, hint }) => `${request} load with ${hint}`,
  resolve: (cell) => ({ cell }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(`remote relation hint`, plan, observe, () => {
      const request = requests[plan.cell.request]!
      const hinted = { ...request, relations: hints[plan.cell.hint]! }
      expect(() => validateRemoteSubsetOptions(hinted)).not.toThrow()
      expect(toTransportedLoadSubsetOptions(hinted)).toEqual(
        toTransportedLoadSubsetOptions(request),
      )
    }),
  check: forwardAssertionJudgment,
})
