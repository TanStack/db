// @vitest-environment node
import { isDeepStrictEqual } from 'node:util'
import { oracleProperty } from '../../db/tests/oracle-property.js'
import {
  nodeQueuedAnswerReceiver,
  nodeQueuedAnswerReplayVerdictReceiver,
} from './queued-answer-progress-node.js'
import {
  check,
  histories,
  law,
  model,
  reached,
} from './queued-answer-progress-oracle.js'
import {
  checkReplayVerdict,
  modelReplayVerdict,
  reachedReplayVerdict,
  replayVerdictHistories,
  replayVerdictLaw,
} from './queued-answer-replay-verdict-receiving-oracle.js'
import { lifecycleCallbackCalibrations } from './queued-answer-publication-oracle.js'
import type { Observation } from '../../db/tests/oracle-property.js'

const driver = nodeQueuedAnswerReceiver()
oracleProperty({
  id: 'query-db.queued-answer-progress',
  law,
  owns: ['src/query.ts#queryCollectionOptions'],
  histories,
  model,
  reached,
  driver,
  check,
  calibrations: [
    ...lifecycleCallbackCalibrations(model),
    {
      name: 'a generated terminal construction loses its replay-wait observation',
      law: 'generated constructions reach their declared states',
      history: {
        constructed:
          'a source crash retires a paused graph before another provider answers',
      },
      corrupt: (trace) =>
        trace.filter(({ checkpoint }) => checkpoint !== 'window-request'),
    },
    {
      name: 'a graph receipt fulfills before its accepted output applies',
      law: 'complete graph publication',
      history: {
        constructed: 'a paused window also waits for parked output to apply',
      },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === 'output-held'
            ? {
                ...entry,
                value: {
                  ...(entry.value as object),
                  graphCompletion: 'fulfilled',
                },
              }
            : entry,
        ),
    },
    {
      name: 'a torn reentrant root callback',
      law: 'complete graph publication',
      history: {
        constructed: 'shared scope retains a nonempty inline window while held',
      },
      corrupt: (trace) =>
        trace.flatMap((entry) =>
          entry.checkpoint === 'reload-start'
            ? [entry, { checkpoint: 'live-callback', value: { live: [] } }]
            : [entry],
        ),
    },
    {
      name: 'discard the delivered root changes',
      law: 'complete graph publication',
      history: {
        constructed: 'shared scope retains a nonempty facade window while held',
      },
      corrupt: (trace) =>
        trace.filter((entry) => entry.checkpoint !== 'root-events'),
    },
    {
      name: 'the departing facade callback reads a mixed root snapshot',
      law: 'complete graph publication',
      history: {
        constructed:
          'a held root keeps its nonempty facade until replacement applies',
      },
      corrupt: (trace, { rankScale }) =>
        trace.map((entry) => {
          if (entry.checkpoint !== 'facade-callback') return entry
          const value = entry.value as {
            live: Array<{ rank: number }>
          }
          return {
            ...entry,
            value: {
              ...value,
              live: value.live.map((row) => ({
                ...row,
                rank: row.rank + rankScale,
              })),
            },
          }
        }),
    },
    {
      name: 'the facade callback reads the replacement after the final window publishes',
      law: 'complete graph publication',
      difference: 'observed value differs',
      history: {
        constructed:
          'a held root keeps its nonempty facade until replacement applies',
      },
      corrupt: (trace, history) => {
        const { replayReplacement, final } = model(history)
        const facade = trace.find(
          ({ checkpoint }) => checkpoint === 'facade-callback',
        )
        const finalCallback = trace.find(
          ({ checkpoint, value }) =>
            checkpoint === 'live-callback' &&
            isDeepStrictEqual((value as { live: unknown }).live, final),
        )
        if (!facade || !finalCallback) return undefined
        return trace.flatMap((entry) => {
          if (entry === facade) return []
          if (entry !== finalCallback) return [entry]
          return [
            entry,
            {
              ...facade,
              value: { ...(facade.value as object), live: replayReplacement },
            },
          ]
        })
      },
    },
    {
      name: 'leave a still-observed Query on its stale answer',
      law: 'finite answer progress',
      history: {
        constructed: 'independent cache overlap with a queued microtask',
      },
      corrupt: (trace) => {
        const conflict = trace.find(
          (entry) => entry.checkpoint === 'cache-conflict',
        )?.value as { cacheStates: Array<unknown> }
        return trace.map((entry) =>
          entry.checkpoint === 'final'
            ? {
                ...entry,
                value: {
                  ...(entry.value as object),
                  pivotCaches: conflict.cacheStates,
                },
              }
            : entry,
        )
      },
    },
  ],
})

oracleProperty({
  id: 'query-db.queued-answer-replay-verdict',
  law: replayVerdictLaw,
  owns: ['src/query.ts#queryCollectionOptions'],
  histories: replayVerdictHistories,
  model: modelReplayVerdict,
  reached: reachedReplayVerdict,
  driver: nodeQueuedAnswerReplayVerdictReceiver(),
  check: checkReplayVerdict,
  calibrations: [
    ...replayVerdictHistories.constructed.map(({ name }) => ({
      name: `${name}: the failed alias observation is missing`,
      law: 'active window demand failure',
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) =>
          entry.checkpoint === 'demand enters paused graph'
            ? {
                ...entry,
                value: { ...(entry.value as object), failedAlias: undefined },
              }
            : entry,
        ),
    })),
    {
      name: 'the supposed completed sibling never acquired',
      law: 'active window demand failure',
      history: {
        constructed:
          'a new demand fails after a retained replay failure with a completed sibling replay',
      },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === 'demand enters paused graph'
            ? {
                ...entry,
                value: {
                  ...(entry.value as object),
                  siblingAcquired: false,
                  siblingReplayVerdict: 'missing',
                },
              }
            : entry,
        ),
    },
    {
      name: 'a callback sees the failed row between unchanged checkpoints',
      law: 'active window demand failure',
      history: {
        constructed:
          'a new demand fails after a retained replay failure with a held sibling replay',
      },
      corrupt: (trace) =>
        trace.flatMap((entry) => {
          if (entry.checkpoint !== 'before applying the accepted root')
            return [entry]
          const { rows } = entry.value as {
            rows: Array<{ id: number; rank: number }>
          }
          const first = rows[0]!
          const failed = { id: first.id + 1, rank: first.rank + 2 }
          return [
            {
              checkpoint: 'root publication',
              value: {
                beforeRootRelease: true,
                rows: [...rows, failed],
                changeKeys: [failed.id],
              },
            },
            entry,
          ]
        }),
    },
  ],
})
