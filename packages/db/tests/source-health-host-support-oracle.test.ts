import { EventEmitter } from 'node:events'
import { isDeepStrictEqual } from 'node:util'
import fc from 'fast-check'
import { oracleProperty, pass, violation } from './oracle-config.js'
import { captureHostRejections } from './source-health-host-support.js'
import type { Observation } from './oracle-config.js'

/**
 * # Does the host-rejection observation keep the host's own diagnostics?
 *
 * Source-health drivers observe production-operation rejections through
 * `captureHostRejections`. The observation is test machinery, and its law is
 * failure fidelity (oracle rubric ORC-010): it adds a listener and never
 * suppresses the host's existing reporters, so a driver that stops early
 * still leaves its rejection visible to the host. While installed it records
 * every host rejection in order. After `restore`, which drivers call before
 * fixture cleanup, it records nothing more and leaves exactly the host's own
 * listeners.
 *
 * The model is a ledger of emitted rejections split at the restore point.
 * The grammar varies the host's existing reporters (zero to two), the
 * rejections emitted while observing (zero to three), whether the driver
 * stops early with its own error inside the observation, and the rejections
 * emitted after restore (zero to three), as a fixture cleanup can. The driver
 * uses a real EventEmitter host, the shape of `process` that the helper
 * accepts, and observes the caught error, the recorded rejections, every
 * reporter's deliveries, and the listener count after restore.
 *
 * Limits: one observation per host; no nested observations, no real
 * `process` events, and no other host event.
 */

type History = {
  reporters: number
  observed: number
  early: boolean
  cleanup: number
}
type Expected = {
  caught: 'driver error' | 'none'
  recorded: Array<string>
  delivered: Array<Array<string>>
  listeners: number
}

const law =
  'The host-rejection observation records host rejections only while installed, never suppresses existing host reporters, and leaves only those reporters after restore.'
const states = [
  'rejection observed before an early driver exit',
  'rejection observed without an early exit',
  'cleanup rejection after restore',
] as const
type State = (typeof states)[number]

const requiredState = new WeakMap<History, State>()
const constructions = states.flatMap((state) =>
  [0, 1, 2].map((index) => ({
    name: `${state}/${index}`,
    enters: [state],
    build(sample: History): History {
      const history =
        state === 'cleanup rejection after restore'
          ? { ...sample, cleanup: Math.max(1, sample.cleanup) }
          : {
              ...sample,
              observed: Math.max(1, sample.observed),
              early: state === 'rejection observed before an early driver exit',
            }
      requiredState.set(history, state)
      return history
    },
  })),
)

const ids = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${prefix} ${index}`)

oracleProperty({
  id: 'source-health.host-rejection-observation',
  law: {
    statement: law,
    authority:
      'Oracle rubric ORC-010 (failure fidelity and cleanup); the contract comment on captureHostRejections in source-health-host-support.ts (observe without suppressing the host; restore before fixture cleanup).',
    limits:
      'A real EventEmitter host with zero to two existing reporters, zero to three rejections before and after restore, and an optional early driver error. One observation per host; no real process events.',
  },
  owns: ['tests/source-health-host-support.ts#captureHostRejections'],
  histories: {
    arbitrary: fc.record({
      reporters: fc.integer({ min: 0, max: 2 }),
      observed: fc.integer({ min: 0, max: 3 }),
      early: fc.boolean(),
      cleanup: fc.integer({ min: 0, max: 3 }),
    }),
    runs: 30,
    fixedSeeds: [20261210],
    states,
    constructed: constructions,
  },
  resolve: (history) => ({
    ...history,
    requiredState: requiredState.get(history),
  }),
  model: ({ reporters, observed, early, cleanup }): Expected => ({
    caught: early ? 'driver error' : 'none',
    recorded: ids('observed', observed),
    delivered: Array.from({ length: reporters }, () => [
      ...ids('observed', observed),
      ...ids('cleanup', cleanup),
    ]),
    listeners: reporters,
  }),
  driver({ reporters, observed, early, cleanup }, observe) {
    const host = new EventEmitter()
    const delivered = Array.from({ length: reporters }, () => {
      const received: Array<string> = []
      host.on('unhandledRejection', (reason: unknown) =>
        received.push(String((reason as Error).message)),
      )
      return received
    })
    const driverError = new Error('driver stopped before comparison')
    const observation = captureHostRejections(host)
    let caught: Expected['caught'] = 'none'
    try {
      for (const id of ids('observed', observed))
        host.emit('unhandledRejection', new Error(id))
      if (early) throw driverError
    } catch (error) {
      if (error === driverError) caught = 'driver error'
      else throw error
    } finally {
      observation.restore()
    }
    for (const id of ids('cleanup', cleanup))
      host.emit('unhandledRejection', new Error(id))
    observe('host', {
      caught,
      recorded: observation.errors.map((error) =>
        String((error as Error).message),
      ),
      delivered,
      listeners: host.listenerCount('unhandledRejection'),
    } satisfies Expected)
    if (observed > 0)
      observe(
        'reach',
        early
          ? 'rejection observed before an early driver exit'
          : 'rejection observed without an early exit',
      )
    if (cleanup > 0) observe('reach', 'cleanup rejection after restore')
  },
  check(history, trace, expected) {
    const actual = trace.find(({ checkpoint }) => checkpoint === 'host')?.value
    if (!isDeepStrictEqual(actual, expected))
      return violation(
        'host',
        'The observation suppressed a host reporter, missed a rejection, recorded one after restore, or left a listener behind.',
        law,
        { actual, expected },
      )
    return !history.requiredState ||
      trace.some(
        ({ checkpoint, value }) =>
          checkpoint === 'reach' && value === history.requiredState,
      )
      ? pass
      : violation('reach', 'The history did not enter its selected state.', law)
  },
  calibrations: [
    {
      name: 'rejects a cleanup rejection recorded after restore',
      law,
      history: { constructed: 'cleanup rejection after restore/0' },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) =>
          entry.checkpoint === 'host'
            ? {
                ...entry,
                value: {
                  ...(entry.value as Expected),
                  recorded: [
                    ...(entry.value as Expected).recorded,
                    'cleanup 0',
                  ],
                },
              }
            : entry,
        ),
    },
    {
      name: 'rejects a host reporter silenced by the observation',
      law,
      history: {
        constructed: 'rejection observed before an early driver exit/0',
      },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) =>
          entry.checkpoint === 'host'
            ? {
                ...entry,
                value: {
                  ...(entry.value as Expected),
                  delivered: [[]],
                  listeners: 1,
                },
              }
            : entry,
        ),
    },
    ...constructions.map(({ name, enters: [state] }) => ({
      name: `${name}: rejects missing reach`,
      law,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(
          ({ checkpoint, value }) => checkpoint !== 'reach' || value !== state,
        ),
    })),
  ],
})
