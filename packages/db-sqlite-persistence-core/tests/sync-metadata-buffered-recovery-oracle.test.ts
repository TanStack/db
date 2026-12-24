// @vitest-environment node
/**
 * This oracle owns a partial source update buffered behind a failed SQLite
 * subset read, checked on its applied receipt, the row and metadata that
 * subscribers see, and durable storage. It owns `PersistedCollectionRuntime`'s
 * `seedBaselineMetadata` and `applyBufferedTransactionsWithBaselineUnsafe`, and
 * `applyTransactionToCollection`, in `src/persisted.ts`.
 *
 * ```ts
 * write({ type: 'update', value: partial }); commit(signal) // → the receipt stays pending and no row publishes while the read holds the update
 * the same update, after the failed read recovers           // → the first subscriber callback sees the row with its latest durable metadata
 * controller.abort() before handoff                         // → publishes nothing; the peer's committed metadata edit stays durable
 * a cancelled source write, then a later seed               // → the later seed still replaces the stored seed
 * ```
 *
 * D4, D9, D18 and D21 govern a partial source update buffered behind a failed
 * subset read. The applied receipt stays pending while the read holds the
 * update. Its first subscriber callback sees the recovered row with the
 * latest durable metadata. If abandoned before handoff, the update publishes
 * nothing and an independently committed peer edit stays durable.
 *
 * This history crosses a silent peer metadata set or clear with source apply
 * or abandonment. The peer commits before the read. SQLite holds just one
 * cached row, initially outside demand in the receiving Collection.
 *
 * The peer's edit is a source write of this run (D11), although its notice
 * never reaches this tab. Once recovery reads the row from storage, a later
 * seed cannot replace the edit (maintainer decision 2026-12-17, in `law.authority`). Until then
 * the edit stays hidden and the seed supplies the row.
 */
import { isDeepStrictEqual } from 'node:util'
import { fc } from '@fast-check/vitest'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import {
  absentMarker,
  cachedRow,
  createSessionModel,
  persistedReadUnhydratedGrammar,
} from '../../db/tests/sync-metadata-session-oracle'
import { createSQLiteRecoveryDriver } from './sync-metadata-session-sqlite-recovery-driver'
import type { Observation } from '../../db/tests/oracle-property'
import type { SessionObservation } from '../../db/tests/sync-metadata-session-oracle'
import type { PersistedTx } from '../src'

const edits = [`set`, `clear`] as const
const endings = [`apply`, `abandon`, `abandon during application`] as const
type History = {
  edit: (typeof edits)[number]
  ending: (typeof endings)[number]
  peerValue: number
  sourceValue: number
}
type PublishedRow = { row: unknown; metadata: unknown }
type Expected = {
  cuts: Array<[string, string, unknown]>
  publication: PublishedRow | undefined
}

const stateOf = ({ edit, ending }: Pick<History, `edit` | `ending`>) =>
  `silent peer ${edit} and buffered source ${ending}`
const cases = edits.flatMap((edit) =>
  endings.map((ending) => ({ edit, ending })),
)
const states = cases.map(stateOf)
const heldRowCut = `row and metadata during failed read hold`
const heldReceiptCut = `applied receipt during failed read hold`
const settledReceiptCut = `applied receipt after release`
const peerEditCut = `durable peer edit before the failed read`
const failedReadCut = `held SQLite subset read failed`
const publicationsCut = `subscriber callbacks through recovery`
const heldRowLaw = `a buffered sync transaction cannot publish before handoff`
const receiptLaw = `an applied receipt settles when its sync transaction applies or is abandoned`
const recoveryLaw = `recovery publishes the row with its durable metadata`
const reachLaw = `the durable peer edit and failed SQLite read both ran`
const lateSeedLaw = `an unaccepted source write cannot claim a later storage seed`

// The peer's edit as the shared model authors it. The driver writes this
// payload, so storage holds exactly the value the model judges.
const peerEdit = (
  model: ReturnType<typeof createSessionModel>,
  edit: (typeof edits)[number],
  peerValue: number,
) =>
  model.peerTransaction(
    `silent peer`,
    [{ op: edit === `set` ? `metadata` : `metadata-delete`, key: 1 }],
    { peer: peerValue },
    `lose`,
  )[0]!

const lateRow = (rank: number) => ({ id: 1, v: { late: rank } })
const lateMetadata = (rank: number) => ({ late: rank })

// Keep what a subscriber read at the time of the callback.
const publishedRow = (observation: SessionObservation): PublishedRow =>
  structuredClone({
    row: observation.base[1],
    metadata: observation.rowMetadata[1],
  })

oracleProperty<History, Expected>({
  id: `sync-metadata-session.sqlite-buffered-source-after-silent-peer`,
  law: {
    statement: `The applied receipt and public row wait for the buffered partial update. After a failed read, recovery publishes the row with its durable metadata or abandons the update without undoing the peer edit. A canceled source write cannot prevent a later seed from replacing a stored seed. A peer edit that recovery read is a source write, so a later seed cannot replace it.`,
    authority: `SyncConfig.commit and sync metadata session decisions D4, D9, D11, D18 and D21. Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-17 ("B"): a peer's write of this run is a source write even when its notice is lost, so once this tab reads it from storage a later DbClient seed cannot replace it; stored objects from before the run stay seeds (D9), and an unread peer write stays hidden.`,
    limits: `One Node SQLite database, two coordinators and one cached row. The peer commits before the held read and its notice is dropped at the receiver.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.seedBaselineMetadata`,
    `src/persisted.ts#PersistedCollectionRuntime.applyBufferedTransactionsWithBaselineUnsafe`,
    `src/persisted.ts#applyTransactionToCollection`,
  ],
  histories: {
    arbitrary: fc.record({
      edit: fc.constantFrom(...edits),
      ending: fc.constantFrom(...endings),
      peerValue: fc.integer({ min: 0, max: 100 }),
      sourceValue: fc.integer({ min: 0, max: 100 }),
    }),
    fixedSeeds: [2_220_063],
    runs: 8,
    states,
    constructed: cases.map((mode) => ({
      name: stateOf(mode),
      enters: [stateOf(mode)],
      build: (history) => ({ ...history, ...mode }),
    })),
  },
  model: ({ edit, ending, peerValue, sourceValue }) => {
    const model = createSessionModel(persistedReadUnhydratedGrammar)
    // The peer commits its edit in this run and its notice is lost, so the
    // receiver holds no row or authorship evidence until it reads storage.
    const payload = peerEdit(model, edit, peerValue)
    const before = model.observe()
    const durableMetadata = model.storedRowMetadata()[1]
    model.hold(true, true, true)
    model.begin()
    model.writeRow(1, { id: 1, v: { source: sourceValue } }, `update`)
    model.commit()
    const held = model.observe()
    if (ending !== `apply`) model.abandon()
    model.release()
    const after = model.observe()
    model.seed(1, lateRow(sourceValue), {
      present: true,
      value: lateMetadata(peerValue),
    })
    const afterSeed = publishedRow(model.observe())
    return {
      publication: ending === `apply` ? publishedRow(after) : undefined,
      cuts: [
        [
          peerEditCut,
          reachLaw,
          {
            durableMetadata,
            replay: [
              payload.op === `metadata`
                ? { type: `set`, key: 1, value: payload.metadata }
                : { type: `delete`, key: 1 },
            ],
            receiver: publishedRow(before),
          },
        ],
        [
          heldRowCut,
          heldRowLaw,
          { receiver: publishedRow(held), publications: [] },
        ],
        [heldReceiptCut, receiptLaw, held.receipts],
        [failedReadCut, reachLaw, 1],
        [settledReceiptCut, receiptLaw, after.receipts],
        [`receiver at receipt settlement`, recoveryLaw, publishedRow(after)],
        [
          `receipt rejection`,
          receiptLaw,
          ending === `apply` ? undefined : `AbortError`,
        ],
        [
          `receiver and storage after release`,
          recoveryLaw,
          {
            receiver: publishedRow(after),
            durableRow: model.storedRows()[1],
            durableMetadata: model.storedRowMetadata()[1],
          },
        ],
        [`late seed after ordinary storage read`, lateSeedLaw, afterSeed],
      ],
    }
  },
  driver: async ({ edit, ending, peerValue, sourceValue }, observe) => {
    let failedReads = 0
    let abortOnApplication = false
    let abortedDuringApplication = false
    const controller = new AbortController()
    const receiptSettled = (error?: unknown) => {
      observe(`receiver at receipt settlement`, publishedRow(driver.observe()))
      observe(`receipt rejection`, error instanceof Error ? error.name : error)
    }
    const driver = await createSQLiteRecoveryDriver(
      persistedReadUnhydratedGrammar,
      {
        preloadDemand: false,
        recordRecoveryInputs: false,
        sourceCommitController: () => controller,
        beforeRowKeyLookup: (row) => {
          if (
            abortOnApplication &&
            isDeepStrictEqual(row.v, { source: sourceValue })
          ) {
            abortOnApplication = false
            abortedDuringApplication = true
            controller.abort()
          }
        },
        onHeldSubsetReadFailure: () => {
          failedReads++
        },
        onReceiptApplied: () => receiptSettled(),
        onReceiptRejection: receiptSettled,
      },
    )
    const publications: Array<PublishedRow> = []
    const unsubscribe = driver.subscribeRows(() => {
      publications.push(publishedRow(driver.observe()))
    })
    try {
      const payload = peerEdit(
        createSessionModel(persistedReadUnhydratedGrammar),
        edit,
        peerValue,
      )
      const replay = await driver.writeThroughPeerCoordinator(
        {
          mutations: [],
          rowMetadataMutations: [
            payload.op === `metadata`
              ? { type: `set`, key: 1, value: payload.metadata }
              : { type: `delete`, key: 1 },
          ],
        },
        true,
      )
      observe(peerEditCut, {
        durableMetadata: driver.storedRowMetadata?.()[1],
        replay,
        receiver: publishedRow(driver.observe()),
      })
      // flush waits for the subset request to enter the real SQLite scope.
      driver.hold(false, true, true)
      await driver.flush()
      driver.begin()
      driver.update(1, { id: 1, v: { source: sourceValue } }, undefined)
      await driver.commit()
      const held = driver.observe()
      observe(heldRowCut, {
        receiver: publishedRow(held),
        publications: [...publications],
      })
      observe(heldReceiptCut, held.receipts)
      if (ending === `abandon`) controller.abort()
      abortOnApplication = ending === `abandon during application`
      await driver.release()
      await driver.settle()
      observe(failedReadCut, failedReads)
      const after = driver.observe()
      observe(settledReceiptCut, after.receipts)
      observe(`receiver and storage after release`, {
        receiver: publishedRow(after),
        durableRow: driver.storedRows?.()[1],
        durableMetadata: driver.storedRowMetadata?.()[1],
      })
      observe(publicationsCut, [...publications])
      observe(`aborted during application`, abortedDuringApplication)
      await driver.restoreDemand({ limit: 20 })
      driver.seed!(1, lateRow(sourceValue), lateMetadata(peerValue))
      await driver.flush()
      observe(
        `late seed after ordinary storage read`,
        publishedRow(driver.observe()),
      )
    } finally {
      unsubscribe()
      await driver.cleanup()
    }
  },
  check: (_history, trace, expected) => {
    for (const [checkpoint, law, value] of expected.cuts) {
      const entries = trace.filter((entry) => entry.checkpoint === checkpoint)
      if (entries.length === 1 && isDeepStrictEqual(entries[0]!.value, value))
        continue
      return violation(checkpoint, `wrong observation at ${checkpoint}`, law, {
        expected: value,
        actual: entries.map((entry) => entry.value),
      })
    }
    const publications = trace.filter(
      ({ checkpoint }) => checkpoint === publicationsCut,
    )
    const publicRows = publications[0]?.value as Array<PublishedRow> | undefined
    // Recovery may notify subscribers again. Each callback must see the
    // whole public snapshot. An abandoned update supplies no row to publish.
    return publications.length === 1 &&
      publicRows &&
      (expected.publication
        ? publicRows.length > 0 &&
          publicRows.every((row) =>
            isDeepStrictEqual(row, expected.publication),
          )
        : publicRows.length === 0)
      ? pass
      : violation(
          publicationsCut,
          `the subscriber saw an incomplete or missing recovered row`,
          recoveryLaw,
          { expected: expected.publication, actual: publicRows },
        )
  },
  reached: (_history, trace) => {
    if (
      !trace.some(
        ({ checkpoint, value }) => checkpoint === failedReadCut && value === 1,
      )
    )
      return []
    const peer = trace.find(({ checkpoint }) => checkpoint === peerEditCut)
      ?.value as { replay: PersistedTx[`rowMetadataMutations`] } | undefined
    const edit = peer?.replay?.[0]?.type
    const receipt = trace.find(
      ({ checkpoint }) => checkpoint === settledReceiptCut,
    )?.value
    if (!edit) return []
    if (isDeepStrictEqual(receipt, [`applied`]))
      return [
        stateOf({ edit: edit === `set` ? `set` : `clear`, ending: `apply` }),
      ]
    if (isDeepStrictEqual(receipt, [`rejected`]))
      return [
        stateOf({
          edit: edit === `set` ? `set` : `clear`,
          ending: trace.some(
            ({ checkpoint, value }) =>
              checkpoint === `aborted during application` && value === true,
          )
            ? `abandon during application`
            : `abandon`,
        }),
      ]
    return []
  },
  calibrations: [
    ...[
      {
        name: `a buffered row appears while the read is held`,
        checkpoint: heldRowCut,
        law: heldRowLaw,
        value: {
          receiver: { row: cachedRow, metadata: absentMarker },
          publications: [],
        },
      },
      {
        name: `an applied receipt fulfills while its source update is buffered`,
        checkpoint: heldReceiptCut,
        law: receiptLaw,
        value: [`applied`],
      },
    ].map(({ name, checkpoint, law, value }) => ({
      name,
      law,
      history: { constructed: states[0]! },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) =>
          entry.checkpoint === checkpoint ? { ...entry, value } : entry,
        ),
    })),
    ...states.map((state) => ({
      name: `${state} omits the failed subset read`,
      law: reachLaw,
      history: { constructed: state },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== failedReadCut),
    })),
    {
      name: `the first subscriber callback is missing the durable metadata`,
      law: recoveryLaw,
      history: { constructed: states[0]! },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === publicationsCut
            ? {
                ...entry,
                value: (entry.value as Array<PublishedRow>).map((row, index) =>
                  index === 0 ? { ...row, metadata: absentMarker } : row,
                ),
              }
            : entry,
        ),
    },
  ],
  timeout: 120_000,
})
