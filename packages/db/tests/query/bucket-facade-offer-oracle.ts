import { D2, MultiSet } from '@tanstack/db-ivm'
import fc from 'fast-check'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import {
  BucketFacadeAdapter,
  resolvePublicValue,
} from '../../src/query/live/bucket-facade-adapter.js'
import { BUCKET_FACADE_REF } from '../../src/query/live/materialized-pipeline.js'
import { oracleProperty } from '../oracle-config.js'
import { differs, pass } from '../oracle-property.js'
import { withCleanup } from './bucket-facade-rollback-support.js'
import type { Collection } from '../../src/collection/index.js'
import type { BucketRow } from '../../src/query/live/materialized-pipeline.js'

/**
 * A later accepted root offer may retract its own private route while an
 * earlier independent child-only result prepares. The older result still
 * publishes its rows; the later root retains an earlier facade failure as its
 * dependency. The two edges matter: removing a private failed interval can
 * leave that edge with no facade while the healthy edge still publishes.
 *
 * The model has one healthy public row and an earlier failed private facade.
 * It does not model pending maps or retirement flags. Root offers vary their
 * private route round trips and the compilation order, while reads and events
 * observe which result publishes and which failure the later application owns.
 */
export function registerFacadePrivateOffers() {
  type History = { failedFirst: boolean; intervals: number; value: number }
  const law = `A later accepted root's private route round trip cannot corrupt an earlier independent child-only publication; the later dependent application preserves its original facade failure.`
  const cut = `independent publication across private root offers`
  const state = (failedFirst: boolean) =>
    failedFirst
      ? `failed edge precedes healthy edge`
      : `healthy edge precedes failed edge`
  oracleProperty({
    id: `bucket-facade.private-offer-retirement`,
    law: {
      statement: law,
      authority: `ARCHITECTURE.md, Coherent publication: older child-only output applies before a later root result or in the same publication; a failed earlier facade rejects later dependent application with its original cause. Nested materialization and Space bound private facade ownership by current output.`,
      limits: `Two materialization edges, one healthy public row, and one privately resolved facade whose first activation fails. While the healthy row prepares, an index accepts one to three later deferred private route round trips. The driver compares the older row and event and the later accepted application's failure.`,
    },
    owns: [
      `src/query/live/bucket-facade-adapter.ts#BucketFacadeAdapter.flush`,
      `src/query/live/bucket-facade-adapter.ts#BucketFacadeAdapter.offerPendingChanges`,
    ],
    work: { ratio: 1 },
    histories: {
      arbitrary: fc.record({
        failedFirst: fc.boolean(),
        intervals: fc.integer({ min: 1, max: 3 }),
        value: fc.integer({ min: 1, max: 12 }),
      }),
      runs: 24,
      fixedSeeds: [20261130],
      states: [state(true), state(false)],
      constructed: [true, false].map((failedFirst) => ({
        name: state(failedFirst),
        enters: [state(failedFirst)],
        build: (history: History): History => ({
          ...history,
          failedFirst,
          intervals: 3,
        }),
      })),
    },
    model: ({ value, intervals }) => ({
      firstFailure: true,
      retirementFailure: true,
      accepted: intervals * 2,
      olderError: null,
      olderValue: value,
      olderEvents: [value],
      dependentError: `original failure`,
    }),
    driver: ({ failedFirst, intervals, value }, observe) => {
      const graph = new D2()
      const edges = [`failed`, `healthy`].map((edgeId) => ({
        edgeId,
        rows: graph.newInput<[string, BucketRow]>(),
        activeBuckets: graph.newInput<[string, true]>(),
        hasOrderBy: true,
      }))
      const compilations = failedFirst ? edges : [...edges].reverse()
      const adapter = new BucketFacadeAdapter(
        `private-offer-${Math.random()}`,
        compilations,
        () => {},
        resolvePublicValue,
      )
      graph.finalize()
      const bucket = `bucket`
      const initial: BucketRow = [1, { id: 1, v: 0 }, `0`]
      const changed: BucketRow = [1, { id: 1, v: value }, `0`]
      const activity = (edge: number, weight: number) =>
        edges[edge]!.activeBuckets.sendData(
          new MultiSet([[[bucket, true], weight]]),
        )
      const row = (edge: number, row: BucketRow, weight: number) =>
        edges[edge]!.rows.sendData(new MultiSet([[[bucket, row], weight]]))
      const resolve = (edgeId: string) =>
        adapter.resolve({
          [BUCKET_FACADE_REF]: { edgeId, bucketKey: bucket },
        }) as unknown as Collection<{ id: number; v: number }, number>
      let subscription: { unsubscribe: () => void } | undefined
      const fault = new Error(`private activation failed`)
      return withCleanup(
        () => {
          activity(1, 1)
          row(1, initial, 1)
          graph.run()
          adapter.flush().publish()
          const healthy = resolve(`healthy`)
          const failed = resolve(`failed`)
          class RejectActivation extends BTreeIndex<number> {
            override add(key: number, _row: { id: number; v: number }) {
              if (key === 1) throw fault
            }
          }
          failed.createIndex((row) => row.v, { indexType: RejectActivation })
          const reject = () => {
            try {
              adapter.flush().publish()
              return false
            } catch (error) {
              return error === fault
            }
          }
          activity(0, 1)
          row(0, initial, 1)
          graph.run()
          const firstFailure = reject()
          row(0, initial, -1)
          activity(0, -1)
          graph.run()
          const retirementFailure = reject()
          let accepted = 0
          let later:
            | ReturnType<
                ReturnType<BucketFacadeAdapter[`offerPendingChanges`]>[`stage`]
              >
            | undefined
          let entered = false
          const accept = () => {
            later = adapter.offerPendingChanges().stage(true, () => {})
            later.accept()
            accepted++
          }
          class AcceptPrivateOffers extends BTreeIndex<number> {
            override update(
              key: number,
              previous: { id: number; v: number },
              next: { id: number; v: number },
            ) {
              super.update(key, previous, next)
              if (entered || next.v !== value) return
              entered = true
              for (let i = 0; i < intervals; i++) {
                activity(0, 1)
                graph.run()
                resolve(`failed`)
                accept()
                activity(0, -1)
                graph.run()
                accept()
              }
              const entries = (
                adapter as unknown as {
                  entries: Map<string, Map<string, unknown>>
                }
              ).entries
              observe(`later private offer compacted`, {
                failedFirst,
                accepted,
                failedFacadeGone: entries.get(`failed`)?.has(bucket) !== true,
              })
            }
          }
          healthy.createIndex((row) => row.v, {
            indexType: AcceptPrivateOffers,
          })
          const olderEvents: Array<number> = []
          subscription = healthy.subscribeChanges(
            (changes) => {
              for (const { value: row } of changes) olderEvents.push(row.v)
            },
            { includeInitialState: false },
          )
          row(1, initial, -1)
          row(1, changed, 1)
          graph.run()
          let olderError: string | null = null
          try {
            adapter.flush().publish()
          } catch (error) {
            olderError =
              error === fault
                ? `original failure`
                : error instanceof Error
                  ? error.message
                  : String(error)
          }
          const olderValue = healthy.get(1)?.v
          let dependentError: string | null = null
          try {
            const publication = later?.()
            publication?.install()
            publication?.ready()
            publication?.publish()
          } catch (error) {
            dependentError =
              error === fault
                ? `original failure`
                : error instanceof Error
                  ? error.message
                  : String(error)
          }
          observe(cut, {
            firstFailure,
            retirementFailure,
            accepted,
            olderError,
            olderValue,
            olderEvents,
            dependentError,
          })
        },
        async () => {
          subscription?.unsubscribe()
          adapter.cleanup()
          await Promise.resolve()
        },
      )
    },
    reached: ({ failedFirst, intervals }, trace) =>
      trace.some(({ checkpoint, value }) => {
        const actual = value as {
          failedFirst?: boolean
          accepted?: number
          failedFacadeGone?: boolean
        }
        return (
          checkpoint === `later private offer compacted` &&
          actual.failedFirst === failedFirst &&
          actual.accepted === intervals * 2 &&
          actual.failedFacadeGone === true
        )
      })
        ? [state(failedFirst)]
        : [],
    check: (_history, trace, expected) =>
      differs(
        cut,
        law,
        trace.find(({ checkpoint }) => checkpoint === cut)?.value,
        expected,
      ) ?? pass,
    calibrations: [
      {
        name: `later private output suppresses the older row's event`,
        law,
        history: { constructed: state(true) },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === cut
              ? {
                  ...entry,
                  value: { ...(entry.value as object), olderEvents: [] },
                }
              : entry,
          ),
      },
    ],
  })
}
