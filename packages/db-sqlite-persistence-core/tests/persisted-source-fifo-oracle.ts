/**
 * This module states the oracle for a persisted Collection's source sync
 * transactions: they keep commit order across persistence reads, apply only
 * under current authority, and leave the Collection usable when one aborts,
 * checked on held, public and durable rows and on receipts. Each receiving
 * file passes its `owns` list: `src/persisted.ts`, and on the SQLite path
 * `src/sqlite-core-adapter.ts` as well.
 *
 * ```ts
 * begin(); write(a); commit(); begin(); write(b); commit() // → rows apply in commit order, across persistence reads
 * write({ type: 'update', value: partial }); commit()       // → keeps the durable baseline's unseen fields, even after a failed request-local read
 * commit() cancelled before acceptance                      // → the receipt rejects; the Collection stays usable
 * commit() under a lost cache claim or retired sync run     // → the receipt rejects as an abort
 * commit() on an idle source without a cache claim          // → enters core synchronously, survives a later abort, becomes durable
 * ```
 *
 * Source sync transactions keep commit order across persistence reads. Storage
 * supplies an older baseline, including fields an on-demand Collection has not
 * read yet. A failed request-local read cannot discard a committed partial
 * update or its unseen fields. An independent aborted source transaction keeps
 * the Collection usable. README Source replay ordering and the glossary's
 * accepted/deferred sync transaction laws supply these promises.
 *
 * The same driver, source-log model, history grammar and comparison run over
 * the recording adapter and real Node SQLite. Direct's real Chromium/OPFS
 * on-demand receiver separately supplies the provider/storage crossing. These
 * histories compare held publication, receipt outcomes, final public/durable
 * rows, partial-update metadata, and the durable order of changing disjoint
 * writes. Cancellation also crosses the baseline snapshot's awaited return,
 * before acceptance. Unrelated durable rows vary independently; their read
 * cardinality is recorded as work evidence, without imposing a work budget.
 * The read-crossing histories exclude optimistic holds, dependent aborts and
 * truncation. The idle-publication family below crosses a local hold, truncate
 * and post-commit abort. Neither family judges multi-tab or mobile hosts.
 */
import { expect } from 'vitest'
import { fc } from '@fast-check/vitest'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import { runSourcePublicationHistory } from './persisted-source-publication-driver'
import { runSourceClaimHistory } from './persisted-source-claim-driver'
import { createRecordingAdapter } from './persisted-support'
import {
  generatedPersistenceFixedSeeds,
  sourceFifoOrderingAxes,
  sourceFifoOrderingHistory,
} from './persisted-durability-model-oracle'
import { runSourceFifoHistory } from './persisted-source-fifo-driver'
import type {
  SourcePublicationFault,
  SourcePublicationHistory,
  SourcePublicationObservation,
} from './persisted-source-publication-driver'
import type {
  SourceClaimHistory,
  SourceClaimObservation,
} from './persisted-source-claim-driver'
import type { SourceFifoOrderingHistory } from './persisted-durability-model-oracle'
import type {
  OpenSourceFifoStore,
  SourceFifoRunResult,
} from './persisted-source-fifo-driver'
import type { Todo } from './persisted-support'
import type { Observation } from '../../db/tests/oracle-property'

export type {
  OpenSourceFifoStore,
  SourceFifoStore,
  SourceFifoRunResult,
} from './persisted-source-fifo-driver'

export const openRecordingStore: OpenSourceFifoStore = (
  id,
  rows,
  metadata,
  clock,
) => {
  const adapter = createRecordingAdapter(rows)
  if (metadata !== undefined) adapter.rowMetadata.set(`shared`, metadata)
  if (clock) {
    let generation = 0
    let expiresAtMs = clock.now() + clock.ttl
    const claim = () => ({
      storageCollectionId: `${id}-cache-${generation}`,
      claimId: `${id}-claim`,
      expiresAtMs,
    })
    adapter.getCacheGenerationNow = clock.now
    adapter.claimCacheGeneration = () => Promise.resolve(claim())
    adapter.renewCacheGenerationClaim = () =>
      Promise.resolve(
        clock.now() >= expiresAtMs
          ? undefined
          : (expiresAtMs = clock.now() + clock.ttl),
      )
    adapter.releaseCacheGenerationClaim = () => Promise.resolve()
    adapter.rotateCacheGeneration = () => {
      generation++
      expiresAtMs = clock.now() + clock.ttl
      adapter.rows.clear()
      adapter.rowMetadata.clear()
      return Promise.resolve(claim())
    }
    const load = adapter.loadResumeSnapshot.bind(adapter)
    adapter.loadResumeSnapshot = (...args) =>
      clock.now() >= expiresAtMs
        ? Promise.reject(new Error(`expired persisted cache claim`))
        : load(...args)
  }
  return Promise.resolve({
    adapter,
    read: () =>
      Promise.resolve({
        rows: [...adapter.rows.values()],
        metadata: adapter.rowMetadata.get(`shared`),
      }),
    close: () => {},
  })
}

// This map is the source log folded in commit order. Persistence reads add no
// source write. A partial update retains baseline fields, even when its read
// failed; restoring an equal value after deletion still writes the key.
function expectedSourceFifoOrderingRows(
  relation: SourceFifoOrderingHistory['relations'][number],
  olderTitle: string,
  newerTitle: string,
): Map<string, Todo> {
  const restores =
    relation === `delete-reinsert` || relation === `hydration-delete-reinsert`
  const baselineAbort = relation === `hydration-baseline-read-abort`
  const loadedPartial = relation === `hydration-loaded-partial`
  const multiKey = relation === `failed-hydration-multi-key-partial`
  const failedRead = relation.startsWith(`failed-hydration-`) || baselineAbort
  const aborted = relation === `hydration-independent-abort` || baselineAbort
  const olderKey =
    relation === `disjoint` || failedRead || aborted || loadedPartial
      ? `older`
      : `shared`
  const newerKey = relation === `disjoint` ? `newer` : `shared`
  const expected = new Map<string, Todo>([
    [`gate`, { id: `gate`, title: `holds adapter` }],
  ])
  expected.set(olderKey, { id: olderKey, title: olderTitle })
  if (baselineAbort) {
    expected.set(`after-abort`, { id: `after-abort`, title: newerTitle })
    return expected
  }
  expected.set(newerKey, {
    id: newerKey,
    title:
      restores || aborted
        ? olderTitle
        : failedRead || loadedPartial
          ? `${olderTitle}/${newerTitle}`
          : newerTitle,
    ...(restores || failedRead || aborted || loadedPartial
      ? { detail: `unseen durable field` }
      : {}),
  })
  if (multiKey)
    expected.set(`second`, {
      id: `second`,
      title: `${olderTitle}/${newerTitle}`,
      detail: `second unseen durable field`,
    })
  return expected
}

function sortedTodoRows(rows: Iterable<Todo>): Array<Todo> {
  return Array.from(rows).sort((left, right) => left.id.localeCompare(right.id))
}

// Public rows are the source log plus successful hydration, while untouched
// cached rows remain durable after a failed demand. This distinction follows
// on-demand demand admission; it is unrelated to the baseline reader's design.
function expectedSourceFifoResult(
  history: SourceFifoOrderingHistory,
  relation: SourceFifoOrderingHistory[`relations`][number],
): Omit<SourceFifoRunResult, `work`> {
  const [olderTitle, newerTitle] = history.titles
  if (relation === `failed-hydration-appended-partial`) {
    const publicRows = [
      {
        id: `shared`,
        title: `${olderTitle}/${newerTitle}`,
        detail: `unseen durable field`,
      },
      {
        id: `second`,
        title: `${newerTitle}/${olderTitle}`,
        detail: `second unseen durable field`,
      },
    ]
    return {
      relation,
      events: [
        {
          checkpoint: `source appended during baseline read`,
          value: { baselinePending: true, firstReceipt: `pending` },
        },
        {
          checkpoint: `source FIFO subset settlement`,
          value: { status: `rejected`, sameFailure: true },
        },
      ],
      reached: true,
      receiptOutcomes: Array.from({ length: 2 }, () => ({
        status: `fulfilled` as const,
        name: null,
        abortErrorInstance: false,
      })),
      cleanupErrors: [],
      browserErrors: [],
      final: {
        publicRows: sortedTodoRows(publicRows),
        durableRows: sortedTodoRows([
          ...publicRows,
          ...Array.from({ length: history.unrelatedRowCount }, (_, i) => ({
            id: `unrelated-${i}`,
            title: `unrelated durable row ${i}`,
          })),
        ]),
        publicMetadata: { cached: true },
        durableMetadata: { cached: true },
        status: `ready`,
        pendingMarkers: 0,
        durableOrder: [[`shared`], [`second`]],
      },
    }
  }
  const crossing =
    relation.startsWith(`hydration-`) ||
    relation.startsWith(`failed-hydration-`)
  const baselineAbort = relation === `hydration-baseline-read-abort`
  const loadedPartial = relation === `hydration-loaded-partial`
  const ordinaryPartial = relation === `failed-hydration-ordinary-partial`
  const multiKey = relation === `failed-hydration-multi-key-partial`
  const failedRead = relation.startsWith(`failed-hydration-`) || baselineAbort
  const aborted = relation === `hydration-independent-abort` || baselineAbort
  const restores =
    relation === `delete-reinsert` || relation === `hydration-delete-reinsert`
  const disjoint =
    relation === `disjoint` || failedRead || aborted || loadedPartial
  const olderKey = disjoint ? `older` : `shared`
  const newerKey = relation === `disjoint` ? `newer` : `shared`
  const baseline = {
    id: `shared`,
    title: olderTitle,
    detail: `unseen durable field`,
  }
  const unrelatedRows =
    failedRead || loadedPartial
      ? Array.from({ length: history.unrelatedRowCount }, (_, index) => ({
          id: `unrelated-${index}`,
          title: `unrelated durable row ${index}`,
        }))
      : []
  const publicRows = expectedSourceFifoOrderingRows(
    relation,
    olderTitle,
    newerTitle,
  )
  if (loadedPartial)
    for (const row of unrelatedRows) publicRows.set(row.id, row)
  const durableRows = new Map(publicRows)
  if (baselineAbort) durableRows.set(`shared`, baseline)
  for (const row of unrelatedRows) durableRows.set(row.id, row)
  const events = crossing
    ? [
        {
          checkpoint: `queued predecessor at subset read`,
          value: {
            status: `pending`,
            writes: [...(ordinaryPartial ? [[`shared`]] : []), [`gate`]],
          },
        },
        {
          checkpoint: `newer source commit during held read`,
          value: { readOpen: true, olderStatus: `pending` },
        },
        {
          checkpoint: `source FIFO subset settlement`,
          value: failedRead
            ? { status: `rejected`, sameFailure: true }
            : { status: `fulfilled` },
        },
      ]
    : [
        {
          checkpoint: `source FIFO held public baseline`,
          value: sortedTodoRows([
            { id: `gate`, title: `holds adapter` },
            ...(restores ? [baseline] : []),
          ]),
        },
      ]
  return {
    relation,
    events,
    reached: true,
    cleanupErrors: [],
    browserErrors: [],
    receiptOutcomes: [
      ...(ordinaryPartial
        ? [
            {
              status: `fulfilled` as const,
              name: null,
              abortErrorInstance: false,
            },
          ]
        : []),
      { status: `fulfilled`, name: null, abortErrorInstance: false },
      { status: `fulfilled`, name: null, abortErrorInstance: false },
      {
        status: aborted ? `rejected` : `fulfilled`,
        name: aborted ? `AbortError` : null,
        abortErrorInstance: aborted,
      },
      ...(baselineAbort
        ? [
            {
              status: `fulfilled` as const,
              name: null,
              abortErrorInstance: false,
            },
          ]
        : []),
    ],
    final: {
      publicRows: sortedTodoRows(publicRows.values()),
      durableRows: sortedTodoRows(durableRows.values()),
      status: `ready`,
      pendingMarkers: 0,
      ...(disjoint
        ? {
            durableOrder: [
              ...(ordinaryPartial ? [[`shared`]] : []),
              [`gate`],
              [olderKey],
              ...(aborted ? [] : [[newerKey, ...(multiKey ? [`second`] : [])]]),
              ...(baselineAbort ? [[`after-abort`]] : []),
            ],
          }
        : {}),
      ...(failedRead || loadedPartial
        ? {
            publicMetadata: baselineAbort ? undefined : { cached: true },
            durableMetadata: { cached: true },
          }
        : {}),
    },
  }
}

const reportedBaselineWork = new Set<string>()
export function registerSourceFifoOrderingOracle({
  property,
  owns,
  receivingPath,
  open = openRecordingStore,
  run,
  constructTogether = false,
}: {
  property: string
  owns: ReadonlyArray<string>
  receivingPath: string
  open?: OpenSourceFifoStore
  constructTogether?: boolean
  run?: (
    history: SourceFifoOrderingHistory,
  ) => Promise<Array<SourceFifoRunResult>>
}): void {
  const required = new WeakMap<
    SourceFifoOrderingHistory,
    ReadonlyArray<string>
  >()
  // Every history already carries all axes. A new expensive receiving path
  // can therefore construct them together while preserving five fresh
  // builders per state. Existing hosts retain their per-axis constructions.
  const constructionStates = constructTogether
    ? [sourceFifoOrderingAxes]
    : sourceFifoOrderingAxes.map((state) => [state])
  const constructed = constructionStates.flatMap((states) =>
    Array.from({ length: 5 }, (_, i) => ({
      name: `${constructTogether ? `all FIFO states` : states[0]} construction ${i + 1}`,
      enters: [...states],
      build: (h: SourceFifoOrderingHistory): SourceFifoOrderingHistory => {
        const built = {
          ...h,
          relations: constructTogether
            ? [...h.relations]
            : [
                states[0],
                ...h.relations.filter((relation) => relation !== states[0]),
              ],
        }
        required.set(built, states)
        return built
      },
    })),
  )
  oracleProperty({
    id: property,
    owns,
    law: {
      statement: `Committed source transactions apply in commit order. Failed request-local reads preserve the durable baseline needed by a partial source update. Cancellation before acceptance rejects the receipt and leaves the Collection usable, including after the baseline snapshot's awaited return.`,
      authority: `README.md#source-replay-ordering; glossary accepted/deferred sync transaction; SyncAppliedReceipt; Sync metadata session maintainer decisions 2026-10-22 and 2026-10-23.`,
      limits: `${receivingPath} Held/public/durable rows, receipts and measured baseline row materialization; no universal performance budget. No optimistic hold, dependent abort, multi-tab coordinator, or truncate in this grammar.`,
    },
    histories: {
      arbitrary: sourceFifoOrderingHistory,
      runs: 4,
      fixedSeeds: [generatedPersistenceFixedSeeds.sourceFifoOrdering],
      states: sourceFifoOrderingAxes,
      constructed,
    },
    resolve: (history) => ({ history }),
    model: (plan) =>
      plan.history.relations.map((relation) =>
        expectedSourceFifoResult(plan.history, relation),
      ),
    driver: async (plan, observe) => {
      const results = await (run
        ? run(plan.history)
        : runSourceFifoHistory(plan.history, open))
      for (const result of results) {
        observe(`source FIFO result`, result)
        if (result.reached) observe(`reach`, result.relation)
        if (result.work) {
          const report = JSON.stringify({
            property,
            relation: result.relation,
            ...result.work,
          })
          if (
            process.env.TANSTACK_DB_PERSISTENCE_BASELINE_WORK === `1` &&
            !reportedBaselineWork.has(report)
          ) {
            reportedBaselineWork.add(report)
            process.stderr.write(`source FIFO baseline work ${report}\n`)
          }
        }
      }
    },
    check: (plan, trace, expected) => {
      const results = trace
        .filter((entry) => entry.checkpoint === `source FIFO result`)
        .map((entry) => entry.value as SourceFifoRunResult)
      // Work is a measured diagnostic. The accepted source/publication law
      // imposes every other field; changing the read strategy may change work.
      const executionErrors = results.flatMap(
        (result) => result.executionErrors ?? [],
      )
      const secondary =
        executionErrors.length === 0
          ? ``
          : `\nSecondary execution diagnostics: ${JSON.stringify(executionErrors)}`
      for (const [index, result] of results.entries()) {
        const {
          work: _work,
          executionErrors: _executionErrors,
          ...observation
        } = result
        try {
          expect({
            ...observation,
            browserErrors: result.browserErrors ?? [],
          }).toEqual(expected[index])
        } catch (error) {
          if (!(error instanceof Error) || error.name !== `AssertionError`)
            throw error
          return {
            ...violation(
              `source FIFO ${result.relation}`,
              `${error.message}\nCompleted observation: ${JSON.stringify(observation)}${secondary}`,
              `source FIFO`,
              { actual: observation, expected: expected[index] },
            ),
            cause: executionErrors.length
              ? new AggregateError(
                  executionErrors.map((failure) => new Error(failure.message)),
                  `Later source FIFO execution failed`,
                  { cause: error },
                )
              : error,
          }
        }
      }
      if (executionErrors.length)
        throw new AggregateError(
          executionErrors.map((failure) => new Error(failure.message)),
          `Source FIFO execution failed after completed observations`,
        )
      if (results.length !== expected.length)
        return violation(
          `source FIFO history`,
          `received ${results.length} relation results; expected ${expected.length}`,
          `source FIFO`,
        )
      for (const state of required.get(plan.history) ?? []) {
        if (
          !trace.some(
            (entry) => entry.checkpoint === `reach` && entry.value === state,
          )
        )
          return violation(
            `reach`,
            `missing ${state}`,
            `constructed history reach`,
          )
      }
      return pass
    },
    calibrations: [
      ...constructed.flatMap((builder) =>
        builder.enters.map((state) => ({
          name: `${builder.name} cannot omit ${state}`,
          history: { constructed: builder.name },
          law: `constructed history reach`,
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.filter(
              (entry) => entry.checkpoint !== `reach` || entry.value !== state,
            ),
        })),
      ),
      {
        name: `preserves a completed row mismatch before later execution fails`,
        history: {
          constructed: `${constructTogether ? `all FIFO states` : `same-key`} construction 1`,
        },
        law: `source FIFO`,
        difference:
          /(?=[\s\S]*calibrated completed row corruption)(?=[\s\S]*calibrated later FIFO execution failure)/,
        driver: async (plan, observe) => {
          let opened = 0
          const results = await runSourceFifoHistory(
            plan.history,
            async (...args) => {
              if (opened++ === 1)
                throw new Error(`calibrated later FIFO execution failure`)
              const store = await openRecordingStore(...args)
              const read = store.read
              store.read = async () => {
                const observed = await read()
                return {
                  ...observed,
                  rows: observed.rows.map((row) =>
                    row.id === `gate`
                      ? { ...row, title: `calibrated completed row corruption` }
                      : row,
                  ),
                }
              }
              return store
            },
          )
          for (const result of results) {
            observe(`source FIFO result`, result)
            if (result.reached) observe(`reach`, result.relation)
          }
        },
      },
      {
        name: `rejects successful receipt after baseline-read cancellation`,
        history: {
          constructed: constructTogether
            ? `all FIFO states construction 1`
            : `hydration-baseline-read-abort construction 1`,
        },
        law: `source FIFO`,
        corrupt: (trace) =>
          trace.map((entry) => {
            if (entry.checkpoint !== `source FIFO result`) return entry
            const result = entry.value as SourceFifoRunResult
            return result.relation === `hydration-baseline-read-abort`
              ? {
                  ...entry,
                  value: {
                    ...result,
                    receiptOutcomes: result.receiptOutcomes.map(
                      (outcome, index) =>
                        index === 2
                          ? {
                              status: `fulfilled`,
                              name: null,
                              abortErrorInstance: false,
                            }
                          : outcome,
                    ),
                  },
                }
              : entry
          }),
      },
    ],
  })
}

/** The FIFO owner crosses claim authority with its diverted successor path.
 * README Cache retention and the cache-generation design require lost-claim
 * recovery. A live-claim I/O failure remains terminal (coverage-map authority).
 * Expiry and pending recovery reject old receipts without publishing into the
 * fresh cache; live controls preserve complete rows and permit ordinary use.
 */
export function registerSourceClaimBoundaryOracle({
  property,
  owns,
  open = openRecordingStore,
  run,
}: {
  property: string
  owns: ReadonlyArray<string>
  open?: OpenSourceFifoStore
  run?: (history: SourceClaimHistory) => Promise<SourceClaimObservation>
}): void {
  const cuts = [
    `live`,
    `expired`,
    `expired-during-baseline`,
    `queued-expired-during-baseline`,
    `queued-expired-after-baseline`,
    `queued-recovery-pending`,
    `recovery-pending`,
    `recovery-during-renewal`,
    `ordinary-recovery-during-renewal`,
    `ordinary-reload-during-renewal`,
    `ordinary-reload-fails-during-renewal`,
    `ordinary-recovery-after-renewal`,
    `ordinary-recovery-after-refused-renewal`,
    `ordinary-expired-after-renewal`,
    `ordinary-expired-after-live-check`,
    `ordinary-expired-at-turn`,
    `ordinary-recovery-pending`,
    `dependent-recovery-pending`,
    `live-read-error`,
  ] as const
  const arbitrary = fc
    .record({
      cut: fc.constantFrom(...cuts),
      title: fc.string({ maxLength: 12 }),
      elapsed: fc.integer({ min: 0, max: 3 }),
      successors: fc.integer({ min: 1, max: 3 }),
    })
    .filter((h) => h.cut !== `dependent-recovery-pending` || h.successors >= 2)
  const required = new WeakMap<SourceClaimHistory, string>()
  const constructed = cuts.flatMap((cut) =>
    Array.from({ length: 2 }, (_, index) => ({
      name: `${cut} claim cut ${index + 1}`,
      enters: [cut],
      build: (history: SourceClaimHistory) => {
        const built = {
          ...history,
          cut,
          successors:
            cut === `dependent-recovery-pending`
              ? Math.max(2, history.successors)
              : history.successors,
        }
        required.set(built, cut)
        return built
      },
    })),
  )
  oracleProperty({
    id: property,
    owns,
    law: {
      statement: `A source commit applies only under current sync-run and cache-claim authority at the application boundary, after all awaited admission work. Lost claims and pending recovery reject old work. A retired receipt rejects as an abort even when the replacement run fails or the provider delays renewal of the old cache. Live-claim read failures remain terminal.`,
      authority: `README cache retention; glossary persisted cache claim; issue-2056-cache-eviction-design; oracle-coverage Electric recovery demand and scoped persisted restore; persisted-durability-model-oracle expectAbortGraphObservation same-key abort law.`,
      limits: `One live sync run, with optional successful or failed reload during a held renewal, and a deterministic host clock across ordinary commits, successful-hydration diverted commits, and failed-demand queued replay; one-to-three partial successors. Live controls repeat one key; independent cancellation preserves usability, and the two-or-three-successor dependent pending-recovery cut preserves the abort-graph owner's same-key fail-stop law. Recovery also begins during an awaited renewal or when the provider refuses renewal before the local clock expires. No multi-tab delivery or native mobile host. Read counts are diagnostics; no universal performance budget.`,
    },
    histories: {
      arbitrary,
      runs: 4,
      fixedSeeds: [18_530_111],
      states: [...cuts],
      constructed,
    },
    resolve: (history) => ({ history }),
    // Claim loss removes the old base; an ordinary live result preserves the
    // cached row's unseen field. An I/O failure revokes no claim and crashes.
    model: ({ history }) => {
      const crashed =
        history.cut === `live-read-error` ||
        history.cut === `dependent-recovery-pending` ||
        history.cut === `ordinary-reload-fails-during-renewal`
      return {
        cut: history.cut,
        reached: true,
        requestLocalReadFailed: history.cut.startsWith(`queued-`),
        waitsForRetiredRenewal: false,
        rotations:
          history.cut.includes(`expired`) || history.cut.includes(`recovery`)
            ? 1
            : 0,
        outcomes: Array.from({ length: history.successors }, () => ({
          status: history.cut === `live` ? `fulfilled` : `rejected`,
          name:
            history.cut === `live`
              ? null
              : history.cut === `live-read-error`
                ? `Error`
                : `AbortError`,
          sameReadError: history.cut === `live-read-error`,
        })),
        status: crashed ? `crashed` : `ready`,
        shared:
          history.cut.includes(`expired`) ||
          history.cut.includes(`recovery`) ||
          history.cut.startsWith(`ordinary-reload-`)
            ? null
            : {
                id: `shared`,
                title:
                  history.cut === `live`
                    ? `${history.title}/${history.successors - 1}`
                    : `cached`,
                detail: `unseen durable field`,
              },
        next: crashed ? `not-admitted` : `fulfilled`,
        nextStatus: crashed ? `crashed` : `ready`,
        nextRows: crashed
          ? { public: null, durable: null, currentTarget: null }
          : {
              public: { id: `next`, title: `next` },
              durable: { id: `next`, title: `next` },
              currentTarget: true,
            },
        cleanupErrors: [],
        browserErrors: [],
      }
    },
    driver: async ({ history }, observe) => {
      const result = await (run
        ? run(history)
        : runSourceClaimHistory(history, open))
      observe(`source claim result`, result)
      if (process.env.TANSTACK_DB_PERSISTENCE_BASELINE_WORK === `1`)
        process.stderr.write(
          `source claim baseline work ${JSON.stringify({ property, history, reads: result.baselineReads })}\n`,
        )
      if (result.reached) observe(`reach`, result.cut)
    },
    check: ({ history }, trace, expected) => {
      const observed = trace.find(
        (entry) => entry.checkpoint === `source claim result`,
      )?.value as SourceClaimObservation | undefined
      if (!observed)
        return violation(
          `source claim result`,
          `missing observation`,
          `claim-authorized source FIFO`,
        )
      const {
        baselineReads: _baselineReads,
        next,
        nextStatus,
        nextRows,
        executionErrors,
        ...settlement
      } = observed
      const {
        next: expectedNext,
        nextStatus: expectedNextStatus,
        nextRows: expectedNextRows,
        ...expectedSettlement
      } = expected
      const details = executionErrors?.length
        ? ` Later execution diagnostics: ${JSON.stringify(executionErrors)}`
        : ``
      try {
        expect({
          ...settlement,
          browserErrors: observed.browserErrors ?? [],
        }).toEqual(expectedSettlement)
      } catch (error) {
        if (!(error instanceof Error) || error.name !== `AssertionError`)
          throw error
        return violation(
          `successor receipt and recovery`,
          `${error.message} Completed settlement: ${JSON.stringify(settlement)}${details}`,
          `claim-authorized source FIFO`,
        )
      }
      const nextPrefix = {
        next,
        nextStatus,
        public: nextRows.public,
        currentTarget: nextRows.currentTarget,
      }
      try {
        expect(nextPrefix).toEqual({
          next: expectedNext,
          nextStatus: expectedNextStatus,
          public: expectedNextRows.public,
          currentTarget: expectedNextRows.currentTarget,
        })
      } catch (error) {
        if (!(error instanceof Error) || error.name !== `AssertionError`)
          throw error
        return violation(
          `ordinary next source use`,
          `${error.message} Completed next use: ${JSON.stringify(nextPrefix)}${details}`,
          `claim-authorized source FIFO`,
        )
      }
      if (executionErrors?.length)
        throw new AggregateError(
          executionErrors.map((message) => new Error(message)),
          `Source claim next-use observation failed`,
        )
      try {
        expect(nextRows.durable).toEqual(expectedNextRows.durable)
      } catch (error) {
        if (!(error instanceof Error) || error.name !== `AssertionError`)
          throw error
        return violation(
          `ordinary next source durability`,
          error.message,
          `claim-authorized source FIFO`,
        )
      }
      const state = required.get(history)
      if (
        state &&
        !trace.some(
          (entry) => entry.checkpoint === `reach` && entry.value === state,
        )
      )
        return violation(`reach`, `missing ${state}`, `constructed claim reach`)
      return pass
    },
    calibrations: [
      {
        name: `preserves next public mismatch before later durable read failure`,
        history: { constructed: `live claim cut 1` },
        law: `claim-authorized source FIFO`,
        difference:
          /(?=[\s\S]*calibrated next public corruption)(?=[\s\S]*calibrated later durable read failure)/,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `source claim result`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as SourceClaimObservation),
                    nextRows: {
                      ...(entry.value as SourceClaimObservation).nextRows,
                      public: {
                        id: `next`,
                        title: `calibrated next public corruption`,
                      },
                    },
                    executionErrors: [`calibrated later durable read failure`],
                  },
                }
              : entry,
          ),
      },
      {
        name: `preserves settlement mismatch before later durable read failure`,
        history: { constructed: `live claim cut 1` },
        law: `claim-authorized source FIFO`,
        difference:
          /(?=[\s\S]*calibrated old settlement corruption)(?=[\s\S]*calibrated later durable read failure)/,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `source claim result`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as SourceClaimObservation),
                    shared: {
                      id: `shared`,
                      title: `calibrated old settlement corruption`,
                    },
                    executionErrors: [`calibrated later durable read failure`],
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects acknowledged next write absent from current durable storage`,
        history: { constructed: `expired claim cut 1` },
        law: `claim-authorized source FIFO`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `source claim result`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as SourceClaimObservation),
                    nextRows: {
                      ...(entry.value as SourceClaimObservation).nextRows,
                      durable: null,
                    },
                  },
                }
              : entry,
          ),
      },
      ...constructed.map((builder) => ({
        name: `${builder.name} cannot omit reach`,
        history: { constructed: builder.name },
        law: `constructed claim reach`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter((entry) => entry.checkpoint !== `reach`),
      })),
      {
        name: `rejects terminal loss of an expired claim`,
        history: { constructed: `expired claim cut 1` },
        law: `claim-authorized source FIFO`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `source claim result`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as SourceClaimObservation),
                    status: `crashed`,
                  },
                }
              : entry,
          ),
      },
    ],
  })
}

/**
 * An idle eager source has no cache claim to renew. Its commit enters core in
 * the calling turn, before durability: a later abort cannot revoke acceptance.
 * An optimistic hold delays ordinary publication, while preserving acceptance.
 * Truncate applies at once beneath optimism (optimistic-history-oracle.ts).
 * A dependent suffix reads the accepted transaction's row metadata before
 * the abort and writes a row from it. Acceptance makes the predecessor part
 * of the source log, so the abort cannot reject the suffix either: both
 * apply in commit order, and the metadata becomes durable with its row.
 * Authority: README Source replay ordering; the primary persisted owner above.
 * This adds the previously absent commit-return cut to the FIFO owner. The
 * independent map transformation has no mutex, cache claim or renewal branches.
 */
export function registerSourcePublicationOracle({
  property,
  owns,
  open = openRecordingStore,
  run,
}: {
  property: string
  owns: ReadonlyArray<string>
  open?: OpenSourceFifoStore
  run?: (
    h: SourcePublicationHistory,
    fault?: SourcePublicationFault,
  ) => Promise<SourcePublicationObservation>
}): void {
  const operations = [`insert`, `update`, `delete`, `truncate`] as const
  const states = operations.flatMap((operation) =>
    [false, true].map((held) => `${operation}:${held ? `held` : `visible`}`),
  )
  states.push(
    `post-commit-abort`,
    `post-commit-live`,
    `dependent-suffix:post-commit-abort`,
  )
  const required = new WeakMap<
    SourcePublicationHistory,
    ReadonlyArray<string>
  >()
  const arbitrary = fc.record({
    operation: fc.constantFrom(...operations),
    held: fc.boolean(),
    abort: fc.boolean(),
    title: fc.string({ maxLength: 12 }),
    suffix: fc.boolean(),
  })
  const constructed = [
    ...operations.flatMap((operation) =>
      [false, true].flatMap((held) =>
        Array.from({ length: 5 }, (_, i) => ({
          name: `${operation}:${held ? `held` : `visible`} construction ${i + 1}`,
          enters: [`${operation}:${held ? `held` : `visible`}`],
          build: (h: SourcePublicationHistory) => {
            const built = { ...h, operation, held }
            required.set(built, [`${operation}:${held ? `held` : `visible`}`])
            return built
          },
        })),
      ),
    ),
    ...[false, true].flatMap((abort) =>
      Array.from({ length: 5 }, (_, i) => ({
        name: `${abort ? `post-commit-abort` : `post-commit-live`} construction ${i + 1}`,
        enters: [
          abort ? `post-commit-abort` : `post-commit-live`,
          `update:held`,
        ],
        build: (h: SourcePublicationHistory) => {
          const built = {
            ...h,
            operation: `update` as const,
            held: true,
            abort,
          }
          required.set(built, [
            abort ? `post-commit-abort` : `post-commit-live`,
            `update:held`,
          ])
          return built
        },
      })),
    ),
    // The accepted predecessor is held behind optimism when its signal
    // aborts, so neither it nor the suffix that read its metadata has
    // reached the public view yet.
    ...Array.from({ length: 2 }, (_, i) => ({
      name: `dependent-suffix:post-commit-abort construction ${i + 1}`,
      enters: [
        `dependent-suffix:post-commit-abort`,
        `post-commit-abort`,
        `update:held`,
      ],
      build: (h: SourcePublicationHistory) => {
        const built = {
          ...h,
          operation: `update` as const,
          held: true,
          abort: true,
          suffix: true,
        }
        required.set(built, [
          `dependent-suffix:post-commit-abort`,
          `post-commit-abort`,
          `update:held`,
        ])
        return built
      },
    })),
  ]
  const drive =
    (fault?: SourcePublicationFault) =>
    async (
      { history }: { history: SourcePublicationHistory },
      observe: (checkpoint: string, value: unknown) => void,
    ) => {
      const result = await (run
        ? run(history, fault)
        : runSourcePublicationHistory(history, open, fault))
      const { reached, ...observation } = result
      observe(`result`, {
        ...observation,
        browserErrors: result.browserErrors ?? [],
      })
      for (const state of reached) observe(`reach`, state)
    }
  oracleProperty({
    id: property,
    owns,
    law: {
      statement: `An idle source without a cache claim enters core synchronously. Its accepted transaction survives a later abort and becomes durable; ordinary writes wait behind optimism, while truncate applies beneath it.`,
      authority: `README.md Source replay ordering and sync-present durability; persisted-oracle.test.ts accepted source transaction contract; decision 21 (a persisted Collection accepts a source transaction when it hands it to core) in 2026-10-22-sync-metadata-session.md.`,
      limits: `Eager idle writer, one source transaction after startup, CRUD/truncate, optional local optimistic hold and post-commit abort, and an optional suffix that reads the transaction's row metadata on one key before the abort. No queued unaccepted predecessor, cache claim or concurrent storage read.`,
    },
    histories: {
      arbitrary,
      runs: 4,
      fixedSeeds: [2446],
      states,
      constructed,
    },
    resolve: (history) => ({ history }),
    model: ({ history: h }) => {
      const before = [
        { id: `peer`, title: `peer` },
        { id: `shared`, title: `before` },
      ]
      const source = new Map(before.map((row) => [row.id, row]))
      if (h.operation === `truncate`) source.clear()
      else if (h.operation === `delete`) source.delete(`shared`)
      else {
        const id = h.operation === `insert` ? `new` : `shared`
        source.set(id, { id, title: h.title })
      }
      const sorted = (rows: Iterable<Todo>) =>
        [...rows].sort((a, b) => a.id.localeCompare(b.id))
      const predecessor = sorted(source.values())
      // The suffix reads `shared`'s metadata, which the predecessor set only
      // while `shared` stayed in its view. A tab reads no metadata for a row
      // it lacks in view (2026-12-10).
      const setsMetadata =
        h.suffix && (h.operation === `insert` || h.operation === `update`)
      if (h.suffix)
        source.set(`dependent`, {
          id: `dependent`,
          title: setsMetadata ? h.title : `missing`,
        })
      const final = sorted(source.values())
      const withLocal = (rows: Array<Todo>) =>
        sorted([...rows, { id: `local`, title: `optimistic` }])
      const immediate = h.held
        ? withLocal(h.operation === `truncate` ? predecessor : before)
        : predecessor
      // The suffix commits behind the predecessor's pending durable write, so
      // the idle-entry law gives no time for its visibility; the abort cut
      // excludes its row, and only its settlement and final rows are judged.
      return {
        afterCommit: immediate,
        afterAbort: immediate,
        final,
        durable: final,
        outcome: `fulfilled`,
        ...(h.suffix ? { suffixOutcome: `fulfilled` } : {}),
        ...(setsMetadata ? { durableMetadata: { owner: h.title } } : {}),
        status: `ready`,
        cleanupErrors: [],
        browserErrors: [],
        executionErrors: [],
      }
    },
    driver: drive(),
    check: (plan, trace, expected) => {
      const actual = trace.find((entry) => entry.checkpoint === `result`)
        ?.value as Omit<SourcePublicationObservation, `reached`> | undefined
      if (!actual || actual.afterCommit === null || actual.afterAbort === null)
        return violation(
          `execution`,
          `source commit was not observed`,
          `source publication execution`,
          { actual, expected },
        )
      try {
        expect(actual.afterCommit).toEqual(expected.afterCommit)
        expect(actual.afterAbort).toEqual(expected.afterAbort)
      } catch (error) {
        return violation(
          `commit return`,
          String(error),
          `synchronous source acceptance`,
          { actual, expected },
        )
      }
      try {
        expect(actual.outcome).toBe(expected.outcome)
      } catch (error) {
        return violation(
          `accepted completion`,
          String(error),
          `accepted source completion`,
          { actual, expected },
        )
      }
      if (actual.executionErrors.length)
        return violation(
          `execution`,
          actual.executionErrors.join(`; `),
          `source publication execution`,
          { actual, expected },
        )
      try {
        expect(actual).toEqual(expected)
      } catch (error) {
        return violation(
          `source final state`,
          String(error),
          `source publication result`,
          { actual, expected },
        )
      }
      for (const state of required.get(plan.history) ?? [])
        if (
          !trace.some(
            (entry) => entry.checkpoint === `reach` && entry.value === state,
          )
        )
          return violation(
            `reach`,
            `missing ${state}`,
            `source publication reach`,
          )
      return pass
    },
    calibrations: [
      ...constructed.flatMap((builder) =>
        builder.enters.map((state) => ({
          name: `${builder.name} cannot omit ${state}`,
          law: `source publication reach`,
          history: { constructed: builder.name },
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.filter(
              (entry) => entry.checkpoint !== `reach` || entry.value !== state,
            ),
        })),
      ),
      {
        name: `later read failure retains a completed commit-return mismatch`,
        law: `synchronous source acceptance`,
        history: { constructed: `insert:visible construction 1` },
        driver: drive(`corrupt-commit-then-read-fails`),
      },
      {
        name: `an accepted predecessor's abort cannot reject the suffix that read it`,
        law: `source publication result`,
        history: {
          constructed: `dependent-suffix:post-commit-abort construction 1`,
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => {
            if (entry.checkpoint !== `result`) return entry
            const value = entry.value as SourcePublicationObservation
            const drop = (rows: Array<Todo> | null) =>
              rows?.filter(({ id }) => id !== `dependent`) ?? null
            return {
              ...entry,
              value: {
                ...value,
                suffixOutcome: `AbortError`,
                final: drop(value.final),
                durable: drop(value.durable),
              },
            }
          }),
      },
      {
        name: `accepted held commit cannot reject after a later abort`,
        law: `accepted source completion`,
        history: { constructed: `post-commit-abort construction 1` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint === `result`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as SourcePublicationObservation),
                    outcome: `AbortError`,
                  },
                }
              : entry,
          ),
      },
      {
        name: `commit-return publication cannot disappear`,
        law: `synchronous source acceptance`,
        history: { constructed: `insert:visible construction 1` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint === `result`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as SourcePublicationObservation),
                    afterCommit: [],
                  },
                }
              : entry,
          ),
      },
    ],
  })
}
