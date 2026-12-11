import { fc } from '@fast-check/vitest'
import { vi } from 'vitest'
import {
  Query,
  createLiveQueryCollection,
  eq,
  toArray,
} from '../../src/query/index.js'
import { createEffect } from '../../src/query/effect.js'
import { differs, oracleProperty, pass, violation } from '../oracle-config.js'
import { createControlledCollection } from './includes-oracle-helpers.js'
import { checkEffectChannel } from './includes-effect-conservation-check-oracle.js'
import type { Collection } from '../../src/collection/index.js'
import type { DeltaEvent, Effect } from '../../src/query/effect.js'
import type { CollectionDependent, HealthNode } from '../../src/types.js'
import type { Observation } from '../oracle-config.js'

/**
 * A finite functional projection/predicate can ignore an ordinary source
 * payload. The payload is not a selected structural hash value. Source writes
 * that change finite id/value must still produce the finite current result,
 * and deletion must remove it. This extends the existing functional-input law;
 * it grants no support to cyclic selected DISTINCT/grouped/hash results.
 *
 * The independent truth Map below knows only source id/value/revision and the
 * authored numeric predicate. Actual Collection and Effect receivers share
 * that judgment. It excludes joins, includes, ordering, arbitrary callback
 * effects, providers/frameworks and payload mutation. Allocation counts and
 * event-key construction remain unspecified here. Per-channel key/value
 * continuity and the absence of public errors through cleanup are checked.
 * Every event payload must also be a prior or current visible finite row for
 * its one-write cut; cancellation cannot hide a selected value that never existed.
 */
const law = `A finite functional consumer that ignores an unselected source payload preserves the current selected id/value and exact signed support after applied source insertion, replacement, deletion and reentry.`
const publicValueDifference = `The receiver published a selected value outside the previous or current visible result.`
const consumers = [`select`, `where`, `having`] as const
const placements = [`direct`, `QueryRef`] as const
const receivers = [`Collection`, `Effect`] as const
const payloads = [
  `object cycle`,
  `array cycle`,
  `Map cycle`,
  `Set cycle`,
  `shared acyclic`,
] as const
const cuts = [`initial`, `replacement`, `retirement`, `reentry`] as const

type History = {
  consumer: (typeof consumers)[number]
  placement: (typeof placements)[number]
  receiver: (typeof receivers)[number]
  payload: (typeof payloads)[number]
  initiallyVisible: boolean
  rowId: number
  base: number
}
type Selected = { id: number; value: number }
type SourceValue = Selected & { revision: number }
type Row = SourceValue & { payload: unknown }
type Step = {
  at: (typeof cuts)[number]
  type: `insert` | `update` | `delete`
  row: SourceValue
}
type PublicEvent = {
  type: string
  key: unknown
  value: unknown
  previousValue?: unknown
  handler?: string
}
type Failure = { phase: string; name: string; message: string }
type Cut = {
  sourceReady: boolean
  sourceRows: unknown
  created: boolean
  ownerRegistered: boolean
  callbackEntered: boolean
  status: string
  disposed: boolean
  failures: Array<Failure>
  healthFailures: Array<{ name: string; message: string }>
  channels: Record<string, Array<PublicEvent>>
  rows?: unknown
}
type Delivery = {
  at: string
  token: number
  owned: boolean
  changes: Array<{
    key: unknown
    type: string
    id: number
    value: number
    revision: number
    payloadSame: boolean
  }>
}
type Forward = { at: string; token: number; owned: boolean; forwarded: boolean }
type Observer = (checkpoint: string, value: unknown) => void
const requirements = new WeakMap<History, string>()

// This is the legal action grammar, shared as input by model and driver. It
// neither predicts callbacks nor reads production classifications. Replacement
// flips predicate admission, while an unselected revision forces delivery.
function steps(history: History): Array<Step> {
  const first = history.base + (history.initiallyVisible ? 2 : 0)
  const next = history.base + (history.initiallyVisible ? 0 : 2)
  const row = (value: number, revision: number): SourceValue => ({
    id: history.rowId,
    value,
    revision,
  })
  return [
    { at: `initial`, type: `insert`, row: row(first, 0) },
    { at: `replacement`, type: `update`, row: row(next, 1) },
    { at: `retirement`, type: `delete`, row: row(next, 1) },
    { at: `reentry`, type: `insert`, row: row(first, 2) },
  ]
}
function state(history: History): string {
  const admission =
    history.consumer === `select`
      ? `finite selection`
      : `initially visible=${history.initiallyVisible}`
  return `${history.receiver}/${history.consumer}/${history.placement}/${history.payload}/${admission}`
}

// Authority: an ordinary SELECT reads these finite source coordinates; the
// authored predicates accept value >= base+1. Recomputing a truth Map after
// each source action predicts visible rows independently of incremental D2.
// Each cut applies one atomic source write. Its event payloads may name the
// preceding or current visible rows, never a third selected value. permittedRows
// is this model-only union for judgment; it imposes no event count or key format.
function model(history: History) {
  const truth = new Map<number, SourceValue>()
  const rules = steps(history).map((step) => {
    if (step.type === `delete`) truth.delete(step.row.id)
    else truth.set(step.row.id, { ...step.row })
    return {
      ...step,
      sourceRows: [...truth.values()].map((row) => ({
        ...row,
        payloadSame: true,
      })),
      rows: [...truth.values()]
        .filter(
          (row) =>
            history.consumer === `select` || row.value >= history.base + 1,
        )
        .map(({ id, value }) => ({ id, value })),
    }
  })
  return {
    rules: rules.map((rule, index) => ({
      ...rule,
      permittedRows: [...(rules[index - 1]?.rows ?? []), ...rule.rows],
    })),
    required: requirements.get(history),
  }
}

// Only this producer creates payloads. The cycles/shared references are set
// before source insertion and never changed. Observations contain identity
// booleans, never these objects, so trace capture itself need not serialize them.
function payload(kind: History[`payload`]): unknown {
  if (kind === `object cycle`) {
    const value: { self?: unknown } = {}
    value.self = value
    return value
  }
  if (kind === `array cycle`) {
    const value: Array<unknown> = []
    value.push(value)
    return value
  }
  if (kind === `Map cycle`) {
    const value = new Map<string, unknown>()
    value.set(`self`, value)
    return value
  }
  if (kind === `Set cycle`) {
    const value = new Set<unknown>()
    value.add(value)
    return value
  }
  const leaf = { marker: 1 }
  return { first: leaf, second: leaf }
}
function snapshot(value: unknown): unknown {
  if (value === null || typeof value !== `object`) return value
  const row = value as Record<string, unknown>
  return { id: row.id, value: row.value }
}

// Public health preserves a Collection-caught graph error without unstable
// Collection IDs, timestamps or opaque Error causes. These are diagnostics,
// not a second model of status or a new source-health law.
function healthFailures(
  node: HealthNode,
): Array<{ name: string; message: string }> {
  return [...(node.failureReason?.errors ?? []), ...(node.error?.errors ?? [])]
    .map(({ name, message }) => ({ name, message }))
    .concat(node.sources.flatMap(healthFailures))
}

/**
 * Receiving path: one real eager source Collection, a direct or simple compiled
 * QueryRef source, then the authored finite consumer. Each cut waits one turn
 * and records real source state, actual owner-bound source delivery/forwarding,
 * public result events, status/errors/disposal and (for Collection) public rows.
 * The turn is not evidence: the check requires each premise and each result.
 */
async function driver(history: History, observe: Observer) {
  const authored = steps(history)
  const ignored = payload(history.payload)
  const source = createControlledCollection<Row>(
    `functional-ignored-payload`,
    [{ ...authored[0]!.row, payload: ignored }],
    { autoIndex: `off` },
  )
  const channels =
    history.receiver === `Collection` ? [`Collection`] : [`batch`, `named`]
  const events: Record<string, Array<PublicEvent>> = Object.fromEntries(
    channels.map((channel) => [channel, []]),
  )
  const failures: Array<Failure> = []
  const callback = { entered: false }
  const owners = new Set<CollectionDependent>()
  let live:
    | Pick<Collection<Selected>, `toArray` | `status` | `health` | `cleanup`>
    | undefined
  let effect: Effect | undefined
  let unsubscribe = () => {}
  let admitting = false
  let at: (typeof cuts)[number] = `initial`
  let token = 0
  let allReceiving = true
  const forwarded = new Set<string>()
  const fail = (error: unknown, phase: string) =>
    failures.push({
      phase,
      name: error instanceof Error ? error.name : typeof error,
      message: error instanceof Error ? error.message : String(error),
    })
  const receive = (channel: string, event: PublicEvent) => {
    try {
      events[channel]!.push({
        type: event.type,
        key: event.key,
        value: snapshot(event.value),
        ...(event.type === `update`
          ? { previousValue: snapshot(event.previousValue) }
          : {}),
        ...(event.handler === undefined ? {} : { handler: event.handler }),
      })
    } catch (error) {
      fail(error, `${channel} observation`)
    }
  }
  const originalSubscribe = source.collection.subscribeChanges.bind(
    source.collection,
  )
  // Capture owners admitted by this one receiver. The wrapper records the real
  // incoming array, invokes its original callback once synchronously with that
  // same array, and records forwarding in finally even if the callback throws.
  // No independent subscriber supplies delivery credit for the real consumer.
  const delivery = vi
    .spyOn(source.collection, `subscribeChanges`)
    .mockImplementation((consumer, options) => {
      const owner = options?.owner
      if (
        admitting &&
        owner?.kind ===
          (history.receiver === `Collection` ? `live-query` : `effect`)
      )
        owners.add(owner)
      const owned = owner !== undefined && owners.has(owner)
      return originalSubscribe((changes) => {
        if (!owned) return consumer(changes)
        const receipt: Delivery = {
          at,
          token: ++token,
          owned,
          changes: changes.map((change) => ({
            key: change.key,
            type: change.type,
            id: change.value.id,
            value: change.value.value,
            revision: change.value.revision,
            payloadSame: Object.is(change.value.payload, ignored),
          })),
        }
        observe(`ignored payload source delivery`, receipt)
        try {
          return consumer(changes)
        } catch (error) {
          fail(error, `source consumer callback`)
          throw error
        } finally {
          const intended = authored.find((step) => step.at === receipt.at)!
          if (
            receipt.changes.some(
              (change) =>
                change.type === intended.type &&
                change.key === intended.row.id &&
                change.id === intended.row.id &&
                change.value === intended.row.value &&
                change.revision === intended.row.revision &&
                change.payloadSame,
            )
          )
            forwarded.add(receipt.at)
          observe(`ignored payload source forwarding`, {
            at: receipt.at,
            token: receipt.token,
            owned,
            forwarded: true,
          } satisfies Forward)
        }
      }, options)
    })
  const select = (row: Selected): Selected => {
    callback.entered = true
    return { id: row.id, value: row.value }
  }
  const admits = (row: Selected): boolean => {
    callback.entered = true
    return row.value >= history.base + 1
  }
  // QueryRef carries the ignored input field unchanged; only the FINAL result
  // selects finite id/value. Its unselected revision also survives so delivery
  // does not depend on exact-reference equality of otherwise equal row content.
  try {
    const inner = new Query()
      .from({ input: source.collection })
      .select(({ input }) => ({
        id: input.id,
        value: input.value,
        revision: input.revision,
        payload: input.payload,
      }))
    const query =
      history.placement === `direct`
        ? (() => {
            const base = new Query().from({ row: source.collection })
            return history.consumer === `select`
              ? base.fn.select(({ row }) => select(row))
              : history.consumer === `where`
                ? base.fn
                    .where(({ row }) => admits(row))
                    .select(({ row }) => ({ id: row.id, value: row.value }))
                : base
                    .select(({ row }) => ({ id: row.id, value: row.value }))
                    .fn.having(({ $selected }) => admits($selected))
          })()
        : (() => {
            const base = new Query().from({ row: inner })
            return history.consumer === `select`
              ? base.fn.select(({ row }) => select(row))
              : history.consumer === `where`
                ? base.fn
                    .where(({ row }) => admits(row))
                    .select(({ row }) => ({ id: row.id, value: row.value }))
                : base
                    .select(({ row }) => ({ id: row.id, value: row.value }))
                    .fn.having(({ $selected }) => admits($selected))
          })()
    await source.collection.preload()
    for (const step of authored) {
      at = step.at
      try {
        if (step.at === `initial`) {
          admitting = true
          try {
            if (history.receiver === `Collection`) {
              const collection = createLiveQueryCollection<typeof query>({
                query: () => query,
              })
              live = collection
              const subscription = collection.subscribeChanges(
                (changes) => {
                  for (const change of changes)
                    receive(`Collection`, {
                      type:
                        change.type === `insert`
                          ? `enter`
                          : change.type === `delete`
                            ? `exit`
                            : `update`,
                      key: change.key,
                      value: change.value,
                      ...(change.type === `update`
                        ? { previousValue: change.previousValue }
                        : {}),
                    })
                },
                { includeInitialState: true },
              )
              unsubscribe = () => subscription.unsubscribe()
              await collection.preload()
            } else {
              const onEvent = (event: DeltaEvent<Selected>, handler?: string) =>
                receive(`named`, { ...event, handler })
              effect = createEffect<Selected>({
                query: () => query,
                onBatch: (batch) => {
                  for (const event of batch) receive(`batch`, event)
                },
                onEnter: (event) => onEvent(event, `enter`),
                onUpdate: (event) => onEvent(event, `update`),
                onExit: (event) => onEvent(event, `exit`),
                onError: (error) => {
                  fail(error, `Effect handler`)
                },
                onSourceError: (error) => {
                  fail(error, `Effect source`)
                },
              })
            }
          } finally {
            admitting = false
          }
        } else source.write(step.type, { ...step.row, payload: ignored })
      } catch (error) {
        fail(error, `receiver/source operation`)
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      let rows: unknown
      try {
        if (live) rows = live.toArray.map(snapshot)
      } catch (error) {
        fail(error, `Collection public read`)
      }
      const sourceRows = source.collection.toArray.map((row) => ({
        id: row.id,
        value: row.value,
        revision: row.revision,
        payloadSame: Object.is(row.payload, ignored),
      }))
      const cut: Cut = {
        sourceReady: source.collection.isReady(),
        sourceRows,
        created:
          history.receiver === `Collection`
            ? live !== undefined
            : effect !== undefined,
        ownerRegistered:
          history.receiver === `Collection`
            ? [...owners].some((owner) => owner.collection === live)
            : owners.size > 0,
        callbackEntered: callback.entered,
        status: live?.status ?? `Effect`,
        disposed: effect?.disposed ?? false,
        failures: failures.map((failure) => ({ ...failure })),
        healthFailures: live ? healthFailures(live.health) : [],
        channels: Object.fromEntries(
          channels.map((channel) => [channel, events[channel]!.splice(0)]),
        ),
        ...(history.receiver === `Collection` ? { rows } : {}),
      }
      observe(`ignored payload/${step.at}`, cut)
      const applied =
        step.type === `delete`
          ? sourceRows.length === 0
          : sourceRows.length === 1 &&
            sourceRows[0]!.id === step.row.id &&
            sourceRows[0]!.value === step.row.value &&
            sourceRows[0]!.revision === step.row.revision &&
            sourceRows[0]!.payloadSame
      allReceiving &&=
        applied &&
        cut.sourceReady &&
        cut.created &&
        cut.ownerRegistered &&
        cut.callbackEntered &&
        forwarded.has(step.at) &&
        cut.failures.length === 0 &&
        cut.healthFailures.length === 0 &&
        !cut.disposed &&
        (history.receiver !== `Collection` || cut.status === `ready`)
      if (
        cut.failures.length ||
        cut.healthFailures.length ||
        cut.disposed ||
        (live && live.status !== `ready`)
      )
        break
    }
    if (allReceiving && forwarded.size === cuts.length)
      observe(`reach`, state(history))
  } finally {
    // Cleanup diagnostics remain secondary to an earlier recorded cut. Every
    // release is attempted, and the checker rejects a cleanup failure too.
    for (const [phase, release] of [
      [`result subscription`, () => unsubscribe()],
      [`Effect`, () => effect?.dispose()],
      [`result Collection`, () => live?.cleanup()],
      [`source spy`, () => delivery.mockRestore()],
      [`source Collection`, () => source.collection.cleanup()],
    ] as const) {
      try {
        await release()
      } catch (error) {
        observe(`ignored payload cleanup failure`, {
          phase,
          error:
            error instanceof Error
              ? `${error.name}: ${error.message}`
              : String(error),
        })
      }
    }
    // A public error callback can run during a release that still fulfills.
    // Capture the final error list after every release attempt, so a late
    // callback cannot disappear behind the last ordinary result cut.
    observe(`ignored payload cleanup outcome`, {
      failures: failures.map((failure) => ({ ...failure })),
    })
  }
}

// The same check judges every generated/fixed history and calibration. Events
// accumulate as delivered; it never repairs a wrong previousValue/exit from a
// remembered row. Signed residuals (including negative ones) must equal the
// truth Map's visible finite rows at EACH cut, before later errors can mask it.
// The existing independent delivered-value judgment additionally checks every
// event transition. Its adapter keeps actual keys and prior values and selects
// no key format. Empty retained lists reflect this fixture's finite records;
// there is no separate function-immutability claim here.
// Continuity is checked first. Before signed folding, every current/previous
// payload must belong to the model's prior/current visible-row union for this
// one-write cut. A balanced wrong value cannot disappear through cancellation.
function check(
  history: History,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof model>,
) {
  const channels =
    history.receiver === `Collection` ? [`Collection`] : [`batch`, `named`]
  const accumulated = new Map(
    channels.map((channel) => [
      channel,
      new Map<string, Selected & { weight: number }>(),
    ]),
  )
  const deliveredPrefixes = new Map(
    channels.map((channel) => [channel, [] as Array<Observation>]),
  )
  for (const rule of expected.rules) {
    const index = trace.findIndex(
      (entry) => entry.checkpoint === `ignored payload/${rule.at}`,
    )
    const cut = trace[index]?.value as Partial<Cut> | undefined
    if (!cut)
      return violation(
        `${rule.at}: receiving cut`,
        `The actual receiver cut is absent.`,
        law,
      )
    const source = differs(
      `${rule.at}: source application`,
      law,
      { ready: cut.sourceReady, rows: cut.sourceRows },
      { ready: true, rows: rule.sourceRows },
    )
    if (source) return source
    if (!cut.created || !cut.ownerRegistered || !cut.callbackEntered)
      return violation(
        `${rule.at}: receiving premise`,
        `The actual receiver owner and functional callback did not establish their premise.`,
        law,
      )
    const received = trace.some((entry, before) => {
      if (
        entry.checkpoint !== `ignored payload source delivery` ||
        before >= index
      )
        return false
      const incoming = entry.value as Delivery | undefined
      return (
        incoming?.at === rule.at &&
        incoming.owned &&
        Array.isArray(incoming.changes) &&
        incoming.changes.some(
          (change) =>
            change.type === rule.type &&
            change.key === rule.row.id &&
            change.id === rule.row.id &&
            change.value === rule.row.value &&
            change.revision === rule.row.revision &&
            change.payloadSame,
        ) &&
        trace.some((next, after) => {
          if (
            next.checkpoint !== `ignored payload source forwarding` ||
            after <= before ||
            after >= index
          )
            return false
          const forward = next.value as Forward | undefined
          return (
            forward?.at === rule.at &&
            forward.token === incoming.token &&
            forward.owned &&
            forward.forwarded
          )
        })
      )
    })
    if (!received)
      return violation(
        `${rule.at}: source forwarding`,
        `The actual receiver did not establish linked forwarding of this source write.`,
        law,
      )
    const runtime = differs(
      `${rule.at}: receiver runtime`,
      law,
      {
        failures: cut.failures,
        healthFailures: cut.healthFailures,
        disposed: cut.disposed,
        status: cut.status,
      },
      {
        failures: [],
        healthFailures: [],
        disposed: false,
        status: history.receiver === `Collection` ? `ready` : `Effect`,
      },
      `The receiving runtime failed before selected-result comparison.`,
    )
    if (runtime) return runtime
    const judgments = channels.map((channel) => {
      const delivered = cut.channels?.[channel]
      if (!Array.isArray(delivered))
        return violation(
          `${channel}/${rule.at}`,
          `The public event channel is absent.`,
          law,
        )
      const prefix = deliveredPrefixes.get(channel)!
      prefix.push({
        checkpoint: `batch/${rule.at}`,
        value: {
          error: null,
          disposed: false,
          events: delivered,
          retained: [],
        },
      })
      const continuity = checkEffectChannel(prefix, law)
      if (continuity.kind === `violation`)
        return {
          ...continuity,
          checkpoint: `${channel}/${continuity.checkpoint.slice(`batch/`.length)}`,
        }
      const permitted = (raw: unknown) => {
        if (raw === null || typeof raw !== `object`) return false
        const row = raw as Record<string, unknown>
        return rule.permittedRows.some(
          (selected) =>
            Object.is(row.id, selected.id) &&
            Object.is(row.value, selected.value),
        )
      }
      for (const event of delivered as Array<PublicEvent | null | undefined>) {
        if (
          !event ||
          !permitted(event.value) ||
          (event.type === `update` && !permitted(event.previousValue))
        )
          return violation(
            `${channel}/${rule.at}`,
            publicValueDifference,
            law,
            { actual: event, expected: rule.permittedRows },
          )
      }
      const rows = accumulated.get(channel)!
      const add = (raw: unknown, weight: number) => {
        if (raw === null || typeof raw !== `object`) return false
        const row = raw as Record<string, unknown>
        if (
          typeof row.id !== `number` ||
          !Number.isFinite(row.id) ||
          typeof row.value !== `number` ||
          !Number.isFinite(row.value)
        )
          return false
        const key = JSON.stringify([row.id, row.value])
        const next = (rows.get(key)?.weight ?? 0) + weight
        if (next === 0) rows.delete(key)
        else rows.set(key, { id: row.id, value: row.value, weight: next })
        return true
      }
      for (const event of delivered as Array<PublicEvent | null | undefined>) {
        if (
          !event ||
          ![`enter`, `update`, `exit`].includes(event.type) ||
          (channel === `named` && event.handler !== event.type) ||
          (event.type === `update` && !add(event.previousValue, -1)) ||
          !add(event.value, event.type === `exit` ? -1 : 1)
        )
          return violation(
            `${channel}/${rule.at}`,
            `The receiver supplied a malformed public finite-value event.`,
            law,
          )
      }
      const compare = (a: Selected, b: Selected) =>
        a.id - b.id || a.value - b.value
      return (
        differs(
          `${channel}/${rule.at}`,
          law,
          [...rows.values()].sort(compare),
          rule.rows.map((row) => ({ ...row, weight: 1 })).sort(compare),
        ) ?? pass
      )
    })
    const mismatch = judgments.find((judgment) => judgment.kind === `violation`)
    if (mismatch) return mismatch
    if (history.receiver === `Collection`) {
      const snapshotMismatch = differs(
        `Collection read/${rule.at}`,
        law,
        cut.rows,
        rule.rows,
      )
      if (snapshotMismatch) return snapshotMismatch
    }
  }
  const reached = new Set(
    trace
      .filter((entry) => entry.checkpoint === `reach`)
      .map((entry) => entry.value),
  )
  // Every builder invocation records its own obligation. This also checks fresh
  // constructed outputs in generated runs, beyond the framework's seed examples.
  for (const required of [state(history), expected.required])
    if (required !== undefined && !reached.has(required))
      return violation(
        `ignored payload reach`,
        `The actual history did not reach ${required}.`,
        law,
      )
  if (
    trace.some(
      (entry) => entry.checkpoint === `ignored payload cleanup failure`,
    )
  )
    return violation(
      `ignored payload cleanup`,
      `Receiver cleanup failed; see its separate trace diagnostics.`,
      law,
    )
  const terminal = trace.find(
    (entry) => entry.checkpoint === `ignored payload cleanup outcome`,
  )
  if (!terminal)
    return violation(
      `ignored payload cleanup`,
      `The terminal public callback-error observation is absent.`,
      law,
    )
  return (
    differs(
      `ignored payload cleanup`,
      law,
      (terminal.value as { failures?: unknown } | undefined)?.failures,
      [],
      `The receiver reported a public callback error during cleanup.`,
    ) ?? pass
  )
}

export function registerIgnoredPayloadOracle() {
  const arbitrary = fc.record({
    consumer: fc.constantFrom(...consumers),
    placement: fc.constantFrom(...placements),
    receiver: fc.constantFrom(...receivers),
    payload: fc.constantFrom(...payloads),
    initiallyVisible: fc.boolean(),
    rowId: fc.integer({ min: 1, max: 9 }),
    base: fc.integer({ min: 0, max: 5 }),
  })
  const cells = receivers.flatMap((receiver) =>
    consumers.flatMap((consumer) =>
      placements.flatMap((placement) =>
        payloads.flatMap((payloadKind) =>
          (consumer === `select` ? [false] : [false, true]).map(
            (initiallyVisible) => ({
              receiver,
              consumer,
              placement,
              payload: payloadKind,
              initiallyVisible,
            }),
          ),
        ),
      ),
    ),
  )
  const fixed = receivers.flatMap((receiver) => [
    {
      name: `${receiver}: ignored object cycle predicate retirement`,
      history: {
        receiver,
        consumer: `where` as const,
        placement: `direct` as const,
        payload: `object cycle` as const,
        initiallyVisible: true,
        rowId: 1,
        base: 0,
      },
    },
    {
      name: `${receiver}: shared acyclic finite selection`,
      history: {
        receiver,
        consumer: `select` as const,
        placement: `QueryRef` as const,
        payload: `shared acyclic` as const,
        initiallyVisible: true,
        rowId: 1,
        base: 0,
      },
    },
  ])
  oracleProperty({
    id: `includes-functional-projection.ignored-source-payload`,
    law: {
      statement: law,
      authority: `docs/guides/live-queries.md Functional Variants; packages/db/src/query/live/ARCHITECTURE.md Identity, authored input and boundary-only metadata, contribution conservation and publication. No source payload hashability precondition is added.`,
      limits: `One controlled eager source row; immutable ignored object/array/Map/Set cycles and shared acyclic control. Finite functional SELECT/WHERE/non-grouped HAVING; direct/simple QueryRef; real Collection reads/events and actual Effect batch/named events. Initial/update/delete/reentry plus predicate admission directions. No cyclic selected DISTINCT/grouped/hash-value, join/include/window/provider/framework, payload mutation, callback-count, or event-key construction policy. Actual key/value continuity and terminal public callback errors are checked.`,
    },
    owns: [
      `src/query/compiler/index.ts#compileQueryInternal`,
      `src/query/effect.ts#createEffect`,
      `src/query/live/collection-config-builder.ts`,
    ],
    histories: {
      arbitrary,
      runs: 8,
      fixedSeeds: [131],
      fixed,
      states: cells.map((cell) => state({ ...cell, rowId: 1, base: 0 })),
      constructed: cells.map((cell) => {
        const name = state({ ...cell, rowId: 1, base: 0 })
        return {
          name,
          enters: [name],
          build(sample: History): History {
            const built = { ...sample, ...cell }
            requirements.set(built, name)
            return built
          },
        }
      }),
    },
    model,
    driver,
    check,
    calibrations: [
      ...receivers.flatMap((receiver) => {
        const bound = { fixed: `${receiver}: shared acyclic finite selection` }
        const channel = receiver === `Collection` ? `Collection` : `batch`
        return [
          {
            name: `${receiver}: rejects a wrong selected public value`,
            law,
            history: bound,
            corrupt: (trace: ReadonlyArray<Observation>) =>
              trace.map((entry) => {
                if (entry.checkpoint !== `ignored payload/initial`) return entry
                const cut = entry.value as Cut
                return {
                  ...entry,
                  value: {
                    ...cut,
                    channels: {
                      ...cut.channels,
                      [channel]: cut.channels[channel]!.map((event, index) =>
                        index === 0
                          ? {
                              ...event,
                              value: {
                                ...(event.value as Selected),
                                value: (event.value as Selected).value + 1,
                              },
                            }
                          : event,
                      ),
                    },
                  },
                }
              }),
          },
          {
            name: `${receiver}: requires source application`,
            law,
            history: bound,
            corrupt: (trace: ReadonlyArray<Observation>) =>
              trace.map((entry) =>
                entry.checkpoint === `ignored payload/initial`
                  ? {
                      ...entry,
                      value: { ...(entry.value as Cut), sourceRows: [] },
                    }
                  : entry,
              ),
          },
          {
            name: `${receiver}: requires the functional callback`,
            law,
            history: bound,
            corrupt: (trace: ReadonlyArray<Observation>) =>
              trace.map((entry) =>
                entry.checkpoint === `ignored payload/initial`
                  ? {
                      ...entry,
                      value: {
                        ...(entry.value as Cut),
                        callbackEntered: false,
                      },
                    }
                  : entry,
              ),
          },
          {
            name: `${receiver}: requires actual source forwarding`,
            law,
            history: bound,
            corrupt: (trace: ReadonlyArray<Observation>) =>
              trace.filter(
                (entry) =>
                  entry.checkpoint !== `ignored payload source forwarding` ||
                  (entry.value as Forward).at !== `replacement`,
              ),
          },
        ]
      }),
      {
        name: `Collection: preserves and rejects a public health error`,
        law,
        history: { fixed: `Collection: shared acyclic finite selection` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint === `ignored payload/initial`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as Cut),
                    healthFailures: [
                      {
                        name: `Error`,
                        message: `synthetic public health error`,
                      },
                    ],
                  },
                }
              : entry,
          ),
      },
      // Each sequence has net zero signed output. The common delivered-value
      // judgment must still reject its invalid intermediate transition.
      ...receivers.flatMap((receiver) =>
        (receiver === `Collection`
          ? [`Collection`]
          : [`batch`, `named`]
        ).flatMap((channel) => {
          const bound = {
            fixed: `${receiver}: shared acyclic finite selection`,
          }
          const event = (
            type: string,
            key: unknown,
            value: unknown,
            previousValue?: unknown,
          ): PublicEvent => ({
            type,
            key,
            value,
            ...(type === `update` ? { previousValue } : {}),
            ...(channel === `named` ? { handler: type } : {}),
          })
          const changeInitial = (
            trace: ReadonlyArray<Observation>,
            mutate: (
              events: Array<PublicEvent>,
            ) => Array<PublicEvent> | undefined,
          ) => {
            const initial = trace.find(
              (entry) => entry.checkpoint === `ignored payload/initial`,
            )?.value as Cut | undefined
            const events = initial?.channels[channel]
            if (!events) return undefined
            const changed = mutate(events)
            if (!changed) return undefined
            return trace.map((entry) =>
              entry.checkpoint === `ignored payload/initial`
                ? {
                    ...entry,
                    value: {
                      ...(entry.value as Cut),
                      channels: {
                        ...(entry.value as Cut).channels,
                        [channel]: changed,
                      },
                    },
                  }
                : entry,
            )
          }
          return [
            {
              name: `${channel}: rejects cancelling absent-key events`,
              law,
              history: bound,
              corrupt: (trace: ReadonlyArray<Observation>) =>
                trace.map((entry) => {
                  if (entry.checkpoint !== `ignored payload/retirement`)
                    return entry
                  const cut = entry.value as Cut
                  const value = { id: 99, value: 0 }
                  return {
                    ...entry,
                    value: {
                      ...cut,
                      channels: {
                        ...cut.channels,
                        [channel]: [
                          ...cut.channels[channel]!,
                          event(`exit`, `absent key`, value),
                          event(`enter`, `absent key`, value),
                        ],
                      },
                    },
                  }
                }),
            },
            {
              name: `${channel}: rejects an absent-key zero-net update`,
              law,
              history: bound,
              corrupt: (trace: ReadonlyArray<Observation>) =>
                trace.map((entry) => {
                  if (entry.checkpoint !== `ignored payload/retirement`)
                    return entry
                  const cut = entry.value as Cut
                  const value = { id: 99, value: 0 }
                  return {
                    ...entry,
                    value: {
                      ...cut,
                      channels: {
                        ...cut.channels,
                        [channel]: [
                          ...cut.channels[channel]!,
                          event(`update`, `absent key`, value, value),
                        ],
                      },
                    },
                  }
                }),
            },
            {
              name: `${channel}: rejects compensating wrong previous values`,
              law,
              history: bound,
              corrupt: (trace: ReadonlyArray<Observation>) =>
                changeInitial(trace, (events) => {
                  const first = events.find((entry) => entry.type === `enter`)
                  if (!first) return undefined
                  const row = first.value as Selected
                  const neverDelivered = { id: row.id, value: row.value + 1 }
                  return [
                    ...events,
                    event(`update`, first.key, row, neverDelivered),
                    event(`update`, first.key, neverDelivered, row),
                  ]
                }),
            },
            {
              name: `${channel}: preserves and rejects an invalid key`,
              law,
              history: bound,
              corrupt: (trace: ReadonlyArray<Observation>) =>
                changeInitial(trace, (events) =>
                  events.map((entry, index) =>
                    index === 0 ? { ...entry, key: null } : entry,
                  ),
                ),
            },
            ...([`id`, `value`] as const).map((field) => ({
              name: `${channel}: rejects a balanced wrong ${field} before restoration`,
              law,
              difference: publicValueDifference,
              history: bound,
              corrupt: (trace: ReadonlyArray<Observation>) =>
                changeInitial(trace, (events) => {
                  const first = events.find((entry) => entry.type === `enter`)
                  if (!first) return undefined
                  const index = events.indexOf(first)
                  const row = first.value as Selected
                  const wrong = { ...row, [field]: row[field] + 100 }
                  return [
                    ...events.slice(0, index),
                    event(`enter`, first.key, wrong),
                    event(`update`, first.key, row, wrong),
                    ...events.slice(index + 1),
                  ]
                }),
            })),
          ]
        }),
      ),
      ...receivers.flatMap((receiver) => [
        {
          name: `${receiver}: rejects public errors raised during fulfilled cleanup`,
          law,
          history: { fixed: `${receiver}: shared acyclic finite selection` },
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.map((entry) =>
              entry.checkpoint === `ignored payload cleanup outcome`
                ? {
                    ...entry,
                    value: {
                      failures: [
                        {
                          phase: `public callback during cleanup`,
                          name: `Error`,
                          message: `synthetic cleanup callback error`,
                        },
                      ],
                    },
                  }
                : entry,
            ),
        },
        {
          name: `${receiver}: requires its terminal cleanup observation`,
          law,
          history: { fixed: `${receiver}: shared acyclic finite selection` },
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.filter(
              (entry) => entry.checkpoint !== `ignored payload cleanup outcome`,
            ),
        },
      ]),
      ...cells.map((cell) => {
        const name = state({ ...cell, rowId: 1, base: 0 })
        return {
          name: `${name}: requires its constructed receiving state`,
          law,
          history: { constructed: name },
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.filter((entry) => entry.checkpoint !== `reach`),
        }
      }),
    ],
  })
}

/**
 * # An include child that reads an ignored payload through a QueryRef
 *
 * Law: a correlated include whose child reads a QueryRef carrying an
 * unselected source payload preserves the children's selected id/value after
 * each applied source write, and production never reads that payload.
 * Authority: row-identity-by-reference (maintainer decision, 2026-12-08) in
 * the live-query ARCHITECTURE.md weighted-relations section. The compiler
 * does not let D2's structural hash compare user objects, so it leaves unused
 * accessors unread and accepts an ignored cyclic payload. The ignored-payload
 * law above supplies the finite consumers and their predicate.
 *
 * Why this placement: a child that reads a QueryRef crosses every parent
 * route before the child's correlation filter runs (`crossJoinParentRoutes`).
 * Each child row enters that boundary whole, payload included. The flat
 * placements above never reach it.
 *
 * Model: the same truth Map (`model`) predicts the visible rows. Here they
 * are the children of the one parent row. Model-only term: `payloadReads`
 * counts reads of an accessor that no query selects. It has no production
 * counterpart; the law requires zero.
 *
 * Limits: one parent row, one child row, a Collection receiver with a
 * `toArray` include. It checks children rows, runtime failures, health and
 * payload reads at each cut. It does not check per-event continuity of the
 * include, Effect receivers, joined-source or union children, or ordering.
 */
const includeLaw = `A correlated include whose child reads a QueryRef carrying an unselected source payload preserves its children's selected id/value after applied source insertion, replacement, deletion and reentry, and never reads the payload.`
const includePayloads = [...payloads, `unused getter`] as const
type IncludeHistory = Omit<History, `placement` | `receiver` | `payload`> & {
  payload: (typeof includePayloads)[number]
}
type IncludeCut = {
  sourceRows: unknown
  status: string
  failures: Array<Failure>
  healthFailures: Array<{ name: string; message: string }>
  payloadReads: number
  children: unknown
}
const includeRequirements = new WeakMap<IncludeHistory, string>()
function includeState(history: IncludeHistory): string {
  const admission =
    history.consumer === `select`
      ? `finite selection`
      : `initially visible=${history.initiallyVisible}`
  return `include/${history.consumer}/${history.payload}/${admission}`
}
function includeModel(history: IncludeHistory) {
  return {
    rules: model({
      ...history,
      placement: `QueryRef`,
      receiver: `Collection`,
      payload: `shared acyclic`,
    }).rules,
    required: includeRequirements.get(history),
  }
}

// The getter payload records each read. Every other kind reuses `payload`.
function includePayload(
  kind: IncludeHistory[`payload`],
  reads: { count: number },
): unknown {
  if (kind !== `unused getter`) return payload(kind)
  return Object.defineProperty({}, `secret`, {
    enumerable: true,
    get() {
      reads.count++
      return 1
    },
  })
}

/**
 * Production path: one parent Collection row and one controlled child source.
 * The child source rows carry `parent: 0` and the ignored payload. A QueryRef
 * copies every field; the include child filters it by `parent` and applies
 * the finite consumer. Each cut applies one source write, waits one turn and
 * records the parent's `toArray` children, status, failures and payload reads.
 */
async function includeDriver(history: IncludeHistory, observe: Observer) {
  const authored = steps({
    ...history,
    placement: `QueryRef`,
    receiver: `Collection`,
    payload: `shared acyclic`,
  })
  const reads = { count: 0 }
  const ignored = includePayload(history.payload, reads)
  const parents = createControlledCollection(
    `functional-ignored-payload-parent`,
    [{ id: 0 }],
    { autoIndex: `off` },
  )
  const source = createControlledCollection<Row & { parent: number }>(
    `functional-ignored-payload-child`,
    [{ ...authored[0]!.row, parent: 0, payload: ignored }],
    { autoIndex: `off` },
  )
  const failures: Array<Failure> = []
  const fail = (error: unknown, phase: string) =>
    failures.push({
      phase,
      name: error instanceof Error ? error.name : typeof error,
      message: error instanceof Error ? error.message : String(error),
    })
  const select = (row: Selected): Selected => ({ id: row.id, value: row.value })
  const admits = (row: Selected): boolean => row.value >= history.base + 1
  let live:
    | Pick<
        Collection<{ id: number; children: Array<Selected> }>,
        `toArray` | `status` | `health` | `cleanup`
      >
    | undefined
  let established = 0
  try {
    await Promise.all([
      parents.collection.preload(),
      source.collection.preload(),
    ])
    for (const step of authored) {
      try {
        if (step.at === `initial`) {
          const collection = createLiveQueryCollection({
            query: (q) => {
              const inner = q
                .from({ input: source.collection })
                .select(({ input }) => ({
                  id: input.id,
                  value: input.value,
                  revision: input.revision,
                  parent: input.parent,
                  payload: input.payload,
                }))
              return q
                .from({ owner: parents.collection })
                .select(({ owner }) => {
                  const base = q
                    .from({ row: inner })
                    .where(({ row }) => eq(row.parent, owner.id))
                  const child =
                    history.consumer === `select`
                      ? base.fn.select(({ row }) => select(row))
                      : history.consumer === `where`
                        ? base.fn
                            .where(({ row }) => admits(row))
                            .select(({ row }) => ({
                              id: row.id,
                              value: row.value,
                            }))
                        : base
                            .select(({ row }) => ({
                              id: row.id,
                              value: row.value,
                            }))
                            .fn.having(({ $selected }) => admits($selected))
                  return { id: owner.id, children: toArray(child) }
                })
            },
          })
          live = collection as unknown as typeof live
          await collection.preload()
        } else
          source.write(step.type, { ...step.row, parent: 0, payload: ignored })
      } catch (error) {
        fail(error, `receiver/source operation`)
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      let children: unknown
      try {
        children = (live?.toArray[0]?.children ?? [])
          .map((row) => snapshot(row))
          .sort((a, b) => (a as Selected).id - (b as Selected).id)
      } catch (error) {
        fail(error, `Collection public read`)
      }
      const cut: IncludeCut = {
        sourceRows: source.collection.toArray.map((row) => ({
          id: row.id,
          value: row.value,
          revision: row.revision,
          payloadSame: Object.is(row.payload, ignored),
        })),
        status: live?.status ?? `absent`,
        failures: failures.map((failure) => ({ ...failure })),
        healthFailures: live ? healthFailures(live.health) : [],
        payloadReads: reads.count,
        children,
      }
      observe(`ignored include payload/${step.at}`, cut)
      if (
        cut.failures.length ||
        cut.healthFailures.length ||
        cut.status !== `ready`
      )
        break
      established++
    }
    // Reach means every cut ran on a ready receiver; it is not a passing count.
    if (established === authored.length) observe(`reach`, includeState(history))
  } finally {
    for (const [phase, release] of [
      [`result Collection`, () => live?.cleanup()],
      [`child source`, () => source.collection.cleanup()],
      [`parent source`, () => parents.collection.cleanup()],
    ] as const) {
      try {
        await release()
      } catch (error) {
        observe(`ignored include payload cleanup failure`, {
          phase,
          error:
            error instanceof Error
              ? `${error.name}: ${error.message}`
              : String(error),
        })
      }
    }
  }
}

// Each cut must show the applied source write, a ready receiver without
// failures, zero payload reads, and exactly the model's visible children.
// Runtime failure is judged before rows, so a thrown hash is named as such.
function includeCheck(
  _history: IncludeHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof includeModel>,
) {
  for (const rule of expected.rules) {
    const cut = trace.find(
      (entry) => entry.checkpoint === `ignored include payload/${rule.at}`,
    )?.value as IncludeCut | undefined
    if (!cut)
      return violation(
        `${rule.at}: receiving cut`,
        `The include receiver cut is absent.`,
        includeLaw,
      )
    const source = differs(
      `${rule.at}: source application`,
      includeLaw,
      cut.sourceRows,
      rule.sourceRows,
    )
    if (source) return source
    const runtime = differs(
      `${rule.at}: receiver runtime`,
      includeLaw,
      {
        failures: cut.failures,
        healthFailures: cut.healthFailures,
        status: cut.status,
      },
      { failures: [], healthFailures: [], status: `ready` },
      `The include receiver failed before selected-result comparison.`,
    )
    if (runtime) return runtime
    if (cut.payloadReads !== 0)
      return violation(
        `${rule.at}: ignored payload reads`,
        `Production read an accessor of the unselected payload.`,
        includeLaw,
        { actual: cut.payloadReads, expected: 0 },
      )
    const children = differs(
      `${rule.at}: include children`,
      includeLaw,
      cut.children,
      [...rule.rows].sort((a, b) => a.id - b.id),
    )
    if (children) return children
  }
  const failure = trace.find(
    (entry) => entry.checkpoint === `ignored include payload cleanup failure`,
  )
  if (failure)
    return violation(
      `cleanup`,
      `A release failed after the comparison.`,
      includeLaw,
      { actual: failure.value, expected: `no cleanup failure` },
    )
  if (
    expected.required &&
    !trace.some(
      (entry) =>
        entry.checkpoint === `reach` && entry.value === expected.required,
    )
  )
    return violation(
      `reach`,
      `The constructed history did not reach its declared state.`,
      includeLaw,
    )
  return pass
}

export function registerIgnoredPayloadIncludeOracle() {
  const arbitrary = fc.record({
    consumer: fc.constantFrom(...consumers),
    payload: fc.constantFrom(...includePayloads),
    initiallyVisible: fc.boolean(),
    rowId: fc.integer({ min: 1, max: 9 }),
    base: fc.integer({ min: 0, max: 5 }),
  })
  const cells = consumers.flatMap((consumer) =>
    includePayloads.flatMap((payloadKind) =>
      (consumer === `select` ? [false] : [false, true]).map(
        (initiallyVisible) => ({
          consumer,
          payload: payloadKind,
          initiallyVisible,
        }),
      ),
    ),
  )
  const fixed = [
    {
      name: `include: unused getter finite selection`,
      history: {
        consumer: `select` as const,
        payload: `unused getter` as const,
        initiallyVisible: false,
        rowId: 1,
        base: 0,
      },
    },
    {
      name: `include: object cycle predicate retirement`,
      history: {
        consumer: `where` as const,
        payload: `object cycle` as const,
        initiallyVisible: true,
        rowId: 1,
        base: 0,
      },
    },
  ]
  const bound = { fixed: `include: unused getter finite selection` }
  const changeCut =
    (at: string, change: (cut: IncludeCut) => IncludeCut) =>
    (trace: ReadonlyArray<Observation>) =>
      trace.map((entry) =>
        entry.checkpoint === `ignored include payload/${at}`
          ? { ...entry, value: change(entry.value as IncludeCut) }
          : entry,
      )
  oracleProperty({
    id: `includes-functional-projection.ignored-include-payload`,
    law: {
      statement: includeLaw,
      authority: `row-identity-by-reference (maintainer decision, 2026-12-08) in packages/db/src/query/live/ARCHITECTURE.md, Weighted relations and public keys: the compiler leaves unused accessors unread and accepts an ignored cyclic payload. docs/guides/live-queries.md Functional Variants for the finite consumers.`,
      limits: `One parent and one child row; a QueryRef include child with a toArray Collection receiver; finite functional SELECT/WHERE/non-grouped HAVING; object/array/Map/Set cycles, a shared acyclic control and an unused counting getter. Children rows, runtime failures, health and payload reads at four cuts. No include event continuity, Effect receiver, joined-source or union child, ordering or provider path.`,
    },
    owns: [
      `src/query/compiler/index.ts#compileQueryInternal`,
      `src/query/compiler/parent-routes.ts`,
    ],
    histories: {
      arbitrary,
      runs: 8,
      fixedSeeds: [131],
      fixed,
      states: cells.map((cell) => includeState({ ...cell, rowId: 1, base: 0 })),
      constructed: cells.map((cell) => {
        const name = includeState({ ...cell, rowId: 1, base: 0 })
        return {
          name,
          enters: [name],
          build(sample: IncludeHistory): IncludeHistory {
            const built = { ...sample, ...cell }
            includeRequirements.set(built, name)
            return built
          },
        }
      }),
    },
    model: includeModel,
    driver: includeDriver,
    check: includeCheck,
    calibrations: [
      {
        name: `include: rejects a wrong child value`,
        law: includeLaw,
        history: bound,
        corrupt: changeCut(`initial`, (cut) => ({
          ...cut,
          children: (cut.children as Array<Selected>).map((row) => ({
            ...row,
            value: row.value + 1,
          })),
        })),
      },
      {
        name: `include: rejects a missing child`,
        law: includeLaw,
        history: bound,
        corrupt: changeCut(`initial`, (cut) => ({ ...cut, children: [] })),
      },
      {
        name: `include: rejects a read of the ignored payload`,
        law: includeLaw,
        history: bound,
        corrupt: changeCut(`replacement`, (cut) => ({
          ...cut,
          payloadReads: 1,
        })),
      },
      {
        name: `include: rejects a runtime failure`,
        law: includeLaw,
        history: bound,
        corrupt: changeCut(`initial`, (cut) => ({
          ...cut,
          failures: [
            {
              phase: `receiver/source operation`,
              name: `TypeError`,
              message: `Cannot serialize a cyclic structural relation key`,
            },
          ],
        })),
      },
      {
        name: `include: requires source application`,
        law: includeLaw,
        history: bound,
        corrupt: changeCut(`initial`, (cut) => ({ ...cut, sourceRows: [] })),
      },
      ...cells.map((cell) => {
        const name = includeState({ ...cell, rowId: 1, base: 0 })
        return {
          name: `${name}: requires its constructed receiving state`,
          law: includeLaw,
          history: { constructed: name },
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.filter((entry) => entry.checkpoint !== `reach`),
        }
      }),
    ],
  })
}
