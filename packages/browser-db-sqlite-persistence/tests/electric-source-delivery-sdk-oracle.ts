/**
 * This oracle owns the promise that every complete Electric delivery applies
 * its authored writes in provider order, checked on each settled HTTP
 * delivery's rows, its durable continuation and the applied receipts. Each host
 * that registers it names the production code it owns in its own `owns` list.
 *
 * ```ts
 * an established HTTP delivery                   // → applies its rows and records its response offset
 * the durable continuation at a settled delivery // → certifies those same rows
 * cancelling the current provider                // → rejects outstanding transaction acknowledgements
 * an already-cancelled source                    // → makes no request
 * ```
 *
 * Each established HTTP delivery applies its rows and records its response
 * offset. A frame's global LSN is distinct from that offset. The SSE control
 * preserves the existing result after both callbacks and their applied receipts
 * settle, including when the SDK consumes both callbacks in one transport read.
 */
import { fc } from '@fast-check/vitest'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import { withRealHost } from '../../db/tests/real-host-budget'
import {
  sourcePublicationViolation,
  sourceSubscriberViolation,
} from './electric-convergence-oracle'
import type {
  ElectricDelivery,
  recordElectricDelivery,
} from './electric-source-delivery-sdk-driver'
import type { RealHostBudget } from '../../db/tests/real-host-budget'

export type ElectricDeliveryObservation = Awaited<
  ReturnType<typeof recordElectricDelivery>
>
const coalesced = `the SDK reads two SSE completions from one chunk`
const legacy = `the SDK enables SSE through its deprecated option`
const http = `two HTTP deliveries carry response offsets distinct from their global LSNs`
const override = `the explicit SSE option disables the deprecated option`
const fallback = `the SDK falls back from SSE to HTTP delivery`
const cancellation = `an active HTTP request is cancelled without AbortSignal.any`
const beforeStartup = `an already aborted source does not make a request`
const deliveryLaw = `Electric delivery and cancellation`
const receivesHTTPWrites = (transport: ElectricDelivery[`transport`]) =>
  transport === `http` ||
  transport === `sse override` ||
  transport === `sse fallback`
const stateFor = (plan: ElectricDelivery) =>
  plan.preAborted
    ? beforeStartup
    : plan.transport === `sse`
      ? coalesced
      : plan.transport === `experimental sse`
        ? legacy
        : plan.transport === `sse override`
          ? override
          : plan.transport === `sse fallback`
            ? fallback
            : plan.withoutAbortAny
              ? cancellation
              : http

export function registerElectricDelivery(
  receive: (plan: ElectricDelivery) => Promise<ElectricDeliveryObservation>,
  options: {
    id: string
    host: string
    owns: Array<string>
    realHost?: RealHostBudget
  },
) {
  withRealHost(
    options.realHost,
    oracleProperty,
  )({
    id: options.id,
    law: {
      statement: `Every complete Electric delivery applies its authored writes in provider order. The durable continuation at each settled HTTP delivery certifies those same rows. Cancelling the current provider rejects outstanding transaction acknowledgements. An already-cancelled source makes no request.`,
      authority: `The November 25 #2209 source publication decision and the Electric cleanup and resume safety contract.`,
      limits: `One eager untagged source using the real Electric SDK and ${options.host}. The controlled transport supplies legal provider responses. The SSE comparison covers the settled result after both callbacks and leaves the earlier durable commit outside its scope.`,
    },
    owns: options.owns,
    histories: {
      arbitrary: fc.record({
        first: fc.string({ minLength: 1, maxLength: 8 }),
        second: fc.string({ minLength: 1, maxLength: 8 }),
        lsn: fc.integer({ min: 20, max: 500 }),
        transport: fc.noShrink(
          fc.constantFrom(
            `http`,
            `sse override`,
            `sse`,
            `experimental sse`,
            `sse fallback`,
          ),
        ),
        withoutAbortAny: fc.noShrink(fc.boolean()),
        preAborted: fc.noShrink(fc.boolean()),
      }),
      runs: 5,
      fixedSeeds: [2209],
      states: [
        coalesced,
        legacy,
        http,
        override,
        fallback,
        cancellation,
        beforeStartup,
      ],
      constructed: [
        {
          name: coalesced,
          enters: [coalesced],
          build: (input) => ({
            ...input,
            transport: `sse`,
            withoutAbortAny: false,
            preAborted: false,
          }),
        },
        {
          name: legacy,
          enters: [legacy],
          build: (input) => ({
            ...input,
            transport: `experimental sse`,
            withoutAbortAny: false,
            preAborted: false,
          }),
        },
        {
          name: http,
          enters: [http],
          build: (input) => ({
            ...input,
            transport: `http`,
            withoutAbortAny: false,
            preAborted: false,
          }),
        },
        {
          name: override,
          enters: [override],
          build: (input) => ({
            ...input,
            transport: `sse override`,
            withoutAbortAny: false,
            preAborted: false,
          }),
        },
        {
          name: fallback,
          enters: [fallback],
          build: (input) => ({
            ...input,
            transport: `sse fallback`,
            withoutAbortAny: false,
            preAborted: false,
          }),
        },
        {
          name: cancellation,
          enters: [cancellation],
          build: (input) => ({
            ...input,
            transport: `http`,
            withoutAbortAny: true,
            preAborted: false,
          }),
        },
        {
          name: beforeStartup,
          enters: [beforeStartup],
          build: (input) => ({
            ...input,
            transport: `http`,
            withoutAbortAny: true,
            preAborted: true,
          }),
        },
      ],
    },
    resolve: ({
      first,
      second,
      lsn,
      transport,
      withoutAbortAny,
      preAborted,
    }): ElectricDelivery => ({
      initial: { id: 0, label: `initial` },
      initialOffset: `10_0`,
      rows: [
        { id: 1, label: first },
        { id: 2, label: second },
      ],
      positions: [lsn, lsn + 10],
      transport,
      withoutAbortAny,
      preAborted,
    }),
    // The bootstrap and two authored inserts extend the provider prefix one
    // row at a time. Only the observation cuts differ across transports.
    model: ({ initial, initialOffset, rows: [first, second], positions }) => ({
      prefixes: [[initial], [initial, first], [initial, first, second]],
      offsets: [initialOffset, ...positions.map((lsn) => `${lsn}_0`)],
    }),
    driver: async (plan, observe) => observe(`delivery`, await receive(plan)),
    reached: (plan, trace) => {
      const result = trace[0]?.value as ElectricDeliveryObservation | undefined
      if (!result) return []
      if (plan.withoutAbortAny && !result.featureAbsent) return []
      if (plan.preAborted)
        return result.externalWasAborted ? [beforeStartup] : []
      const delivered = result.delivered ?? []
      if (receivesHTTPWrites(plan.transport)) {
        if (plan.transport === `sse fallback` && !result.attemptedSse) return []
        if (plan.transport === `sse override` && result.attemptedSse !== false)
          return []
        if (plan.withoutAbortAny && !result.cancellation) return []
        if (delivered.length === 2) return [stateFor(plan)]
      } else if (delivered.length === 1 && delivered[0] === `coalesced SSE`) {
        return [stateFor(plan)]
      }
      return []
    },
    check: (plan, trace, expected) => {
      const failure = (checkpoint: string, difference: string) =>
        violation(checkpoint, difference, deliveryLaw)
      const result = trace[0]?.value as ElectricDeliveryObservation | undefined
      if (!result) return failure(`delivery`, `missing receiving observation`)
      if (plan.withoutAbortAny && !result.featureAbsent)
        return failure(`startup`, `AbortSignal.any was still present`)
      if (plan.preAborted) {
        if (
          result.requested !== false ||
          result.startupErrorName !== `StreamAbortedError`
        )
          return failure(`cancelled startup`, JSON.stringify(result))
        if (result.cleanupErrors.length)
          return failure(`cleanup`, JSON.stringify(result.cleanupErrors))
        return pass
      }
      if (result.startupError) return failure(`startup`, result.startupError)
      const onHttp = receivesHTTPWrites(plan.transport)
      const wire = onHttp ? expected.offsets.slice(1) : [`coalesced SSE`]
      if (
        JSON.stringify(result.delivered) !== JSON.stringify(wire) ||
        (plan.transport === `sse fallback` && !result.attemptedSse) ||
        (plan.transport === `sse override` && result.attemptedSse !== false)
      )
        return failure(
          `wire`,
          `expected the authored deliveries, received ${JSON.stringify(result.delivered)}`,
        )
      const cuts = [result.startup, result.intermediate, result.settled]
      for (const [prefixIndex, observation] of cuts.entries()) {
        if (!onHttp && prefixIndex === 1) continue
        if (!observation)
          return failure(
            `applied receipt`,
            `missing delivery at ${expected.offsets[prefixIndex]}`,
          )
        const prefix = expected.prefixes[prefixIndex]!
        const difference = sourcePublicationViolation(
          [prefix],
          [
            observation.publicRows,
            observation.durableRows,
            observation.subscriberRows,
          ],
        )
        if (difference) return failure(`applied receipt`, difference)
        if (
          observation.cursor.offset !== expected.offsets[prefixIndex] ||
          !observation.cursor.currentHandle ||
          (onHttp && !observation.compatible)
        )
          return failure(`durable continuation`, JSON.stringify(observation))
        if (observation.error)
          return failure(`source health`, observation.error)
      }
      const publication = sourceSubscriberViolation(
        expected.prefixes,
        result.publications ?? [],
      )
      if (publication) return failure(`subscriber`, publication)
      if (!result.acknowledgements?.every(Boolean))
        return failure(
          `acknowledgements`,
          JSON.stringify(result.acknowledgements),
        )
      if (
        onHttp &&
        (!result.cancellation?.requestAborted ||
          result.cancellation.waitError !== `StreamAbortedError` ||
          result.cancellation.offset !== expected.offsets[2] ||
          !result.cancellation.currentHandle ||
          result.cancellation.status !== `ready` ||
          result.cancellation.healthError !== `StreamAbortedError`)
      )
        return failure(`cancelled request`, JSON.stringify(result.cancellation))
      if (result.cleanupErrors.length)
        return failure(`cleanup`, JSON.stringify(result.cleanupErrors))
      return pass
    },
    calibrations: [
      {
        name: `the first HTTP write certifies the second response offset`,
        law: deliveryLaw,
        history: { constructed: http },
        corrupt: (trace) =>
          trace.map((entry) => {
            const result = entry.value as ElectricDeliveryObservation
            if (!result.intermediate) return entry
            return {
              ...entry,
              value: {
                ...result,
                intermediate: {
                  ...result.intermediate,
                  cursor: result.settled.cursor,
                },
              },
            }
          }),
      },
      {
        name: `external abort rejects the wait but leaves the request running`,
        law: deliveryLaw,
        history: { constructed: http },
        corrupt: (trace) =>
          trace.map((entry) => {
            const result = entry.value as ElectricDeliveryObservation
            if (!result.cancellation) return entry
            return {
              ...entry,
              value: {
                ...result,
                cancellation: {
                  ...result.cancellation,
                  requestAborted: false,
                },
              },
            }
          }),
      },
    ],
    timeout: 30_000,
  })
}
