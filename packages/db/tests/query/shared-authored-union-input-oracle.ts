import { fc } from '@fast-check/vitest'
import { vi } from 'vitest'
import { Query, createLiveQueryCollection } from '../../src/query/index.js'
import { createEffect } from '../../src/query/effect.js'
import { differs, oracleProperty, pass, violation } from '../oracle-config.js'
import { createControlledCollection } from './includes-oracle-helpers.js'
import { checkEffectChannel } from './includes-effect-conservation-check-oracle.js'
import { createEffectKeyObservation } from './effect-conservation-key-observation.js'
import type { Collection } from '../../src/collection/index.js'
import type { DeltaEvent, Effect } from '../../src/query/effect.js'
import type { CollectionDependent, HealthNode } from '../../src/types.js'
import type { Observation } from '../oracle-config.js'

/**
 * Two simultaneously active union branches may return the SAME captured clean
 * authored record. Each occurrence keeps that exact callback input through the
 * union or a FROM QueryRef. Retiring one source occurrence keeps its peer.
 *
 * Authority: ARCHITECTURE Identity preserves exact arbitrary callback arguments,
 * clean value references and QueryRef/union exports; law2 conserves contributions.
 * We test Object.is only for this explicitly authored record, BEFORE Collection
 * metadata publication. No identity promise is made for a constructed container.
 * The independent model counts active source occurrences and predicts finite
 * records. Real Collection and Effect receivers share that one judgment.
 */
const law = `Simultaneous union occurrences of one captured clean authored record preserve its exact downstream callback identity and their separate support through peer retirement and reentry.`
const branches = [`A`, `B`] as const
const receivers = [`Collection`, `Effect`] as const
const placements = [`direct`, `QueryRef`] as const
const requirements = new WeakMap<History, string>()
type Branch = (typeof branches)[number]
type History = {
  receiver: (typeof receivers)[number]
  placement: (typeof placements)[number]
  first: Branch
  reverse: boolean
  sourceId: number
  id: number
  value: number
}
type SourceRow = { id: number; revision: number }
type Selected = { id: number; value: number; same: number }
type Change = { branch: Branch; type: `insert` | `delete`; row: SourceRow }
type Step = { at: string; changes: Array<Change> }
type Event = {
  type: string
  key: unknown
  value: unknown
  previousValue?: unknown
  handler?: string
}
type Failure = { phase: string; name: string; message: string }
type Delivery = {
  at: string
  branch: Branch
  token: number
  owned: boolean
  changes: Array<{ key: unknown; type: string; id: number; revision: number }>
}
type Forward = {
  at: string
  branch: Branch
  token: number
  owned: boolean
  forwarded: boolean
}
type Cut = {
  sourceRows: unknown
  sourcesReady: boolean
  created: boolean
  ownerRegistered: boolean
  branchCallbacks: Array<Branch>
  downstream: boolean
  status: string
  disposed: boolean
  failures: Array<Failure>
  healthFailures: Array<{ name: string; message: string }>
  channels: Record<string, Array<Event>>
  rows?: unknown
}
type Observe = (checkpoint: string, value: unknown) => void

// A/B are source roles. first chooses which role retires first; reverse changes
// the union declaration order independently. Both roles initially contribute.
function steps(h: History): Array<Step> {
  const peer = h.first === `A` ? `B` : `A`
  const change = (
    branch: Branch,
    type: Change[`type`],
    revision: number,
  ): Change => ({
    branch,
    type,
    row: { id: h.sourceId + (branch === `B` ? 1 : 0), revision },
  })
  return [
    {
      at: `both active`,
      changes: branches.map((branch) => change(branch, `insert`, 0)),
    },
    { at: `first retired`, changes: [change(h.first, `delete`, 0)] },
    { at: `first reentered`, changes: [change(h.first, `insert`, 1)] },
    { at: `peer retired`, changes: [change(peer, `delete`, 0)] },
    { at: `all retired`, changes: [change(h.first, `delete`, 1)] },
    { at: `peer reentered`, changes: [change(peer, `insert`, 1)] },
  ]
}
function state(h: History) {
  return `${h.receiver}/${h.placement}/shared authored union occurrences and peer retirement`
}

// Count active source occurrences, not identities of selected records. The
// same authored value can support two different opaque public keys. The finite
// same=1 answer follows from the exact-authored-input law, not from production.
// S is constant for this entire history: every current and prior public value
// must equal that one permitted finite record, including balanced refreshes.
function model(h: History) {
  const active = new Map<Branch, SourceRow>()
  const rules = steps(h).map((step) => {
    for (const change of step.changes) {
      if (change.type === `delete`) active.delete(change.branch)
      else active.set(change.branch, { ...change.row })
    }
    return {
      ...step,
      sourceRows: Object.fromEntries(
        branches.map((branch) => [
          branch,
          active.has(branch) ? [{ ...active.get(branch)! }] : [],
        ]),
      ),
      rows: [...active].map(() => ({ id: h.id, value: h.value, same: 1 })),
    }
  })
  return {
    rules,
    permitted: { id: h.id, value: h.value, same: 1 },
    required: requirements.get(h),
  }
}
function snapshot(value: unknown): unknown {
  if (value === null || typeof value !== `object`) return value
  const row = value as Record<string, unknown>
  return { id: row.id, value: row.value, same: row.same }
}
function healthFailures(
  node: HealthNode,
): Array<{ name: string; message: string }> {
  return [...(node.failureReason?.errors ?? []), ...(node.error?.errors ?? [])]
    .map(({ name, message }) => ({ name, message }))
    .concat(node.sources.flatMap(healthFailures))
}

// Each source is a real eager Collection. Only subscriptions owned by THIS
// receiver obtain delivery credit. Delivery and forwarding share a token and
// the original callback receives the original array once, synchronously.
async function driver(h: History, observe: Observe) {
  const authored = steps(h)
  const sources = {
    A: createControlledCollection<SourceRow>(`shared-authored-A`, [
      { id: h.sourceId, revision: 0 },
    ]),
    B: createControlledCollection<SourceRow>(`shared-authored-B`, [
      { id: h.sourceId + 1, revision: 0 },
    ]),
  }
  const owners = {
    A: new Set<CollectionDependent>(),
    B: new Set<CollectionDependent>(),
  }
  const shared = { id: h.id, value: h.value }
  const branchCallbacks = new Set<Branch>()
  const callback = { entered: false }
  const channels =
    h.receiver === `Collection` ? [`Collection`] : [`batch`, `named`]
  const events: Record<string, Array<Event>> = Object.fromEntries(
    channels.map((channel) => [channel, []]),
  )
  // Union output keys are opaque here. This one bijection preserves equality,
  // inequality, reuse and collisions across all channels/cuts, never resetting.
  const key = createEffectKeyObservation(true)
  const failures: Array<Failure> = []
  const fail = (error: unknown, phase: string) =>
    failures.push({
      phase,
      name: error instanceof Error ? error.name : typeof error,
      message: error instanceof Error ? error.message : String(error),
    })
  const receive = (channel: string, event: Event) => {
    try {
      events[channel]!.push({
        type: event.type,
        key: key(event.key),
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
  let live:
    | Pick<Collection<Selected>, `toArray` | `status` | `health` | `cleanup`>
    | undefined
  let effect: Effect | undefined
  let unsubscribe = () => {}
  let admitting = false
  let at = `both active`
  let token = 0
  let allReceiving = true
  const forwarded = new Set<string>()
  const spies = branches.map((branch) => {
    const original = sources[branch].collection.subscribeChanges.bind(
      sources[branch].collection,
    )
    return vi
      .spyOn(sources[branch].collection, `subscribeChanges`)
      .mockImplementation((consumer, options) => {
        const owner = options?.owner
        if (
          admitting &&
          owner?.kind ===
            (h.receiver === `Collection` ? `live-query` : `effect`)
        )
          owners[branch].add(owner)
        const owned = owner !== undefined && owners[branch].has(owner)
        return original((changes) => {
          if (!owned) return consumer(changes)
          const receipt: Delivery = {
            at,
            branch,
            token: ++token,
            owned,
            changes: changes.map((change) => ({
              key: change.key,
              type: change.type,
              id: change.value.id,
              revision: change.value.revision,
            })),
          }
          observe(`shared union source delivery`, receipt)
          try {
            return consumer(changes)
          } catch (error) {
            fail(error, `source consumer callback`)
            throw error
          } finally {
            const intended = authored
              .find((step) => step.at === receipt.at)
              ?.changes.find((change) => change.branch === branch)
            if (
              intended &&
              receipt.changes.some(
                (change) =>
                  change.key === intended.row.id &&
                  change.type === intended.type &&
                  change.id === intended.row.id &&
                  change.revision === intended.row.revision,
              )
            )
              forwarded.add(`${receipt.at}/${branch}`)
            observe(`shared union source forwarding`, {
              at: receipt.at,
              branch,
              token: receipt.token,
              owned,
              forwarded: true,
            } satisfies Forward)
          }
        }, options)
      })
  })
  try {
    await sources.A.collection.preload()
    await sources.B.collection.preload()
    const a = new Query()
      .from({ sourceA: sources.A.collection })
      .fn.select(() => {
        branchCallbacks.add(`A`)
        return shared
      })
    const b = new Query()
      .from({ sourceB: sources.B.collection })
      .fn.select(() => {
        branchCallbacks.add(`B`)
        return shared
      })
    const union = h.reverse
      ? new Query().unionAll(b, a)
      : new Query().unionAll(a, b)
    const encode = (input: { id: number; value: number }): Selected => {
      callback.entered = true
      return {
        id: input.id,
        value: input.value,
        same: Object.is(input, shared) ? 1 : 0,
      }
    }
    // Infer each Collection factory against its one placement context. The
    // factory is lazy: only the chosen query is constructed before the loop.
    const { query, makeCollection } =
      h.placement === `direct`
        ? (() => {
            const selectedQuery = union.fn.select(encode)
            return {
              query: selectedQuery,
              makeCollection: () =>
                createLiveQueryCollection({ query: () => selectedQuery }),
            }
          })()
        : (() => {
            const selectedQuery = new Query()
              .from({ row: union })
              .fn.select(({ row }) => encode(row))
            return {
              query: selectedQuery,
              makeCollection: () =>
                createLiveQueryCollection({ query: () => selectedQuery }),
            }
          })()
    const active = new Set<Branch>()
    for (const [index, step] of authored.entries()) {
      at = step.at
      try {
        if (index === 0) {
          admitting = true
          try {
            if (h.receiver === `Collection`) {
              const collection = makeCollection()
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
              const named = (event: DeltaEvent<Selected>, handler: string) =>
                receive(`named`, { ...event, handler })
              effect = createEffect<Selected>({
                query: () => query,
                onBatch: (batch) => {
                  for (const event of batch) receive(`batch`, event)
                },
                onEnter: (event) => named(event, `enter`),
                onUpdate: (event) => named(event, `update`),
                onExit: (event) => named(event, `exit`),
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
        } else
          for (const change of step.changes)
            sources[change.branch].write(change.type, change.row)
      } catch (error) {
        fail(error, `receiver/source operation`)
      }
      for (const change of step.changes) {
        if (change.type === `delete`) active.delete(change.branch)
        else active.add(change.branch)
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      let rows: unknown
      let sourceRows: Record<string, Array<SourceRow>> = {}
      try {
        if (live) rows = live.toArray.map(snapshot)
        sourceRows = Object.fromEntries(
          branches.map((branch) => [
            branch,
            sources[branch].collection.toArray.map(({ id, revision }) => ({
              id,
              revision,
            })),
          ]),
        )
      } catch (error) {
        fail(error, `public read`)
      }
      const ownerRegistered =
        h.receiver === `Collection`
          ? branches.every((branch) =>
              [...owners[branch]].some((owner) => owner.collection === live),
            )
          : [...owners.A].some((owner) => owners.B.has(owner))
      const cut: Cut = {
        sourceRows,
        sourcesReady: branches.every((branch) =>
          sources[branch].collection.isReady(),
        ),
        created:
          h.receiver === `Collection`
            ? live !== undefined
            : effect !== undefined,
        ownerRegistered,
        branchCallbacks: [...branchCallbacks].sort(),
        downstream: callback.entered,
        status: live?.status ?? `Effect`,
        disposed: effect?.disposed ?? false,
        failures: failures.map((failure) => ({ ...failure })),
        healthFailures: live ? healthFailures(live.health) : [],
        channels: Object.fromEntries(
          channels.map((channel) => [channel, events[channel]!.splice(0)]),
        ),
        ...(h.receiver === `Collection` ? { rows } : {}),
      }
      observe(`shared union/${at}`, cut)
      allReceiving &&=
        cut.sourcesReady &&
        cut.created &&
        cut.ownerRegistered &&
        cut.downstream &&
        branchCallbacks.size === 2 &&
        branches.every(
          (branch) =>
            sourceRows[branch]?.length === (active.has(branch) ? 1 : 0),
        ) &&
        step.changes.every((change) =>
          forwarded.has(`${at}/${change.branch}`),
        ) &&
        cut.failures.length === 0 &&
        cut.healthFailures.length === 0 &&
        !cut.disposed &&
        (h.receiver !== `Collection` || cut.status === `ready`)
      if (
        cut.failures.length ||
        cut.healthFailures.length ||
        cut.disposed ||
        (live && live.status !== `ready`)
      )
        break
    }
    if (allReceiving) observe(`reach`, state(h))
  } catch (error) {
    observe(`shared union setup failure`, {
      name: error instanceof Error ? error.name : typeof error,
      message: error instanceof Error ? error.message : String(error),
    })
  } finally {
    for (const [phase, release] of [
      [`result subscription`, () => unsubscribe()],
      [`Effect`, () => effect?.dispose()],
      [`result Collection`, () => live?.cleanup()],
      ...spies.map(
        (spy, index) =>
          [`source spy ${index}`, () => spy.mockRestore()] as const,
      ),
      ...branches.map(
        (branch) =>
          [
            `source ${branch}`,
            () => sources[branch].collection.cleanup(),
          ] as const,
      ),
    ] as const) {
      try {
        await release()
      } catch (error) {
        observe(`shared union cleanup failure`, {
          phase,
          error:
            error instanceof Error
              ? `${error.name}: ${error.message}`
              : String(error),
        })
      }
    }
    observe(`shared union cleanup outcome`, {
      failures: failures.map((failure) => ({ ...failure })),
    })
  }
}

// Every receiving premise is checked before its finite result. Each channel
// first uses the common key/value continuity law, then exact signed bag equality.
// Negative residuals and duplicate selected values remain visible in the bag.
function check(
  h: History,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof model>,
) {
  const setup = trace.find(
    (entry) => entry.checkpoint === `shared union setup failure`,
  )
  const channels =
    h.receiver === `Collection` ? [`Collection`] : [`batch`, `named`]
  const prefixes = new Map(
    channels.map((channel) => [channel, [] as Array<Observation>]),
  )
  const bags = new Map(
    channels.map((channel) => [
      channel,
      new Map<string, Selected & { weight: number }>(),
    ]),
  )
  for (const rule of expected.rules) {
    const index = trace.findIndex(
      (entry) => entry.checkpoint === `shared union/${rule.at}`,
    )
    const cut = trace[index]?.value as Partial<Cut> | undefined
    if (!cut)
      return violation(
        rule.at,
        setup
          ? `The receiving path failed before this cut; see its separate diagnostic.`
          : `The receiving cut is absent.`,
        law,
      )
    const source = differs(
      `${rule.at}: source application`,
      law,
      { ready: cut.sourcesReady, rows: cut.sourceRows },
      { ready: true, rows: rule.sourceRows },
    )
    if (source) return source
    const runtime = differs(
      `${rule.at}: receiver runtime`,
      law,
      {
        failures: cut.failures,
        health: cut.healthFailures,
        disposed: cut.disposed,
        status: cut.status,
      },
      {
        failures: [],
        health: [],
        disposed: false,
        status: h.receiver === `Collection` ? `ready` : `Effect`,
      },
    )
    if (runtime) return runtime
    if (
      !cut.created ||
      !cut.ownerRegistered ||
      !cut.downstream ||
      !cut.branchCallbacks?.includes(`A`) ||
      !cut.branchCallbacks.includes(`B`)
    )
      return violation(
        `${rule.at}: receiving premise`,
        `Both branch callbacks and the actual receiver owner/downstream callback must be present.`,
        law,
      )
    for (const change of rule.changes) {
      const forwarded = trace.some((entry, before) => {
        const delivery = entry.value as Delivery | undefined
        return (
          entry.checkpoint === `shared union source delivery` &&
          before < index &&
          delivery?.at === rule.at &&
          delivery.branch === change.branch &&
          delivery.owned &&
          delivery.changes.some(
            (message) =>
              message.key === change.row.id &&
              message.type === change.type &&
              message.id === change.row.id &&
              message.revision === change.row.revision,
          ) &&
          trace.some((next, after) => {
            const forward = next.value as Forward | undefined
            return (
              next.checkpoint === `shared union source forwarding` &&
              after > before &&
              after < index &&
              forward?.token === delivery.token &&
              forward.at === rule.at &&
              forward.branch === change.branch &&
              forward.owned &&
              forward.forwarded
            )
          })
        )
      })
      if (!forwarded)
        return violation(
          `${rule.at}: source forwarding`,
          `The changed source did not establish linked actual-owner forwarding.`,
          law,
        )
    }
    for (const channel of channels) {
      const delivered = cut.channels?.[channel]
      if (!Array.isArray(delivered))
        return violation(
          `${channel}/${rule.at}`,
          `The public event channel is absent.`,
          law,
        )
      const prefix = prefixes.get(channel)!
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
      // Do not let a later repair hide a forbidden public intermediate value.
      // Legitimate old values also come from the same constant authored S.
      for (const [ordinal, event] of (
        delivered as Array<Event | null | undefined>
      ).entries()) {
        const value = differs(
          `${channel}/${rule.at}/event ${ordinal} value`,
          law,
          event?.value,
          expected.permitted,
        )
        if (value) return value
        if (event?.type === `update`) {
          const previous = differs(
            `${channel}/${rule.at}/event ${ordinal} previousValue`,
            law,
            event.previousValue,
            expected.permitted,
          )
          if (previous) return previous
        }
      }
      const bag = bags.get(channel)!
      const add = (raw: unknown, weight: number) => {
        if (raw === null || typeof raw !== `object`) return false
        const row = raw as Record<string, unknown>
        if (
          ![row.id, row.value, row.same].every(
            (value) => typeof value === `number` && Number.isFinite(value),
          )
        )
          return false
        const selected = row as Selected
        const name = JSON.stringify([
          selected.id,
          selected.value,
          selected.same,
        ])
        const next = (bag.get(name)?.weight ?? 0) + weight
        if (next === 0) bag.delete(name)
        else bag.set(name, { ...selected, weight: next })
        return true
      }
      for (const event of delivered as Array<Event | null | undefined>) {
        if (
          !event ||
          ![`enter`, `update`, `exit`].includes(event.type) ||
          (channel === `named` && event.handler !== event.type) ||
          (event.type === `update` && !add(event.previousValue, -1)) ||
          !add(event.value, event.type === `exit` ? -1 : 1)
        )
          return violation(
            `${channel}/${rule.at}`,
            `The finite public event is malformed.`,
            law,
          )
      }
      const expectedBag = rule.rows.length
        ? [{ id: h.id, value: h.value, same: 1, weight: rule.rows.length }]
        : []
      const result = differs(
        `${channel}/${rule.at}`,
        law,
        [...bag.values()],
        expectedBag,
      )
      if (result) return result
    }
    if (h.receiver === `Collection`) {
      const rows = differs(
        `Collection read/${rule.at}`,
        law,
        cut.rows,
        rule.rows,
      )
      if (rows) return rows
    }
  }
  if (setup)
    return violation(
      `shared union setup`,
      `The receiving path failed after its ordinary cuts; see its separate diagnostic.`,
      law,
    )
  const reached = new Set(
    trace
      .filter((entry) => entry.checkpoint === `reach`)
      .map((entry) => entry.value),
  )
  for (const required of [state(h), expected.required])
    if (required !== undefined && !reached.has(required))
      return violation(
        `shared union reach`,
        `The actual history did not reach ${required}.`,
        law,
      )
  if (
    trace.some((entry) => entry.checkpoint === `shared union cleanup failure`)
  )
    return violation(
      `shared union cleanup`,
      `Cleanup failed; see separate secondary diagnostics.`,
      law,
    )
  const terminal = trace.find(
    (entry) => entry.checkpoint === `shared union cleanup outcome`,
  )
  if (!terminal)
    return violation(
      `shared union cleanup`,
      `The terminal public-error observation is absent.`,
      law,
    )
  return (
    differs(
      `shared union cleanup`,
      law,
      (terminal.value as { failures?: unknown } | undefined)?.failures,
      [],
    ) ?? pass
  )
}

export function registerSharedAuthoredUnionInputOracle() {
  const arbitrary = fc.record({
    receiver: fc.constantFrom(...receivers),
    placement: fc.constantFrom(...placements),
    first: fc.constantFrom(...branches),
    reverse: fc.boolean(),
    sourceId: fc.integer({ min: 1, max: 9 }),
    id: fc.integer({ min: 100, max: 109 }),
    value: fc.integer({ min: -3, max: 3 }),
  })
  const cells = receivers.flatMap((receiver) =>
    placements.map((placement) => ({ receiver, placement })),
  )
  const fixed = cells.map((cell, index) => ({
    name: `${cell.receiver}/${cell.placement}: shared authored peer retirement`,
    history: {
      ...cell,
      first: index % 2 ? (`B` as const) : (`A` as const),
      reverse: index % 2 === 0,
      sourceId: 1,
      id: 100,
      value: 3,
    },
  }))
  oracleProperty({
    id: `includes-functional-projection.shared-authored-union-input`,
    law: {
      statement: law,
      authority: `packages/db/src/query/live/ARCHITECTURE.md Identity: exact arbitrary callback arguments, clean values retain references, QueryRef/union export authored results; weighted relations and normative law2; src/query/effect.ts DeltaEvent continuity.`,
      limits: `Two eager source Collections and distinct aliases, one row each; both branch callbacks return one captured clean record. Direct union or FROM QueryRef; actual Collection reads/events and Effect batch/named events. Only authored-root identity before metadata publication and finite signed support are judged. No identity promise for constructed/materialized containers; no join/include/group/DISTINCT/order/window/provider/framework or key-construction policy.`,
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
      states: cells.map((cell) =>
        state({
          ...cell,
          first: `A`,
          reverse: false,
          sourceId: 1,
          id: 100,
          value: 0,
        }),
      ),
      constructed: cells.map((cell) => {
        const name = state({
          ...cell,
          first: `A`,
          reverse: false,
          sourceId: 1,
          id: 100,
          value: 0,
        })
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
      // These sequences preserve both key continuity and the final signed bag.
      // Only the per-event constant-value law can see their wrong first value.
      ...receivers.flatMap((receiver) => {
        const history = {
          fixed: `${receiver}/direct: shared authored peer retirement`,
        }
        const channels =
          receiver === `Collection` ? [`Collection`] : [`batch`, `named`]
        return channels.flatMap((channel) => [
          ...([`id`, `value`, `same`] as const).map((axis) => ({
            name: `${channel}: rejects balanced wrong-then-restored ${axis}`,
            law,
            history,
            corrupt: (trace: ReadonlyArray<Observation>) => {
              const initial = trace.find(
                (entry) => entry.checkpoint === `shared union/both active`,
              )?.value as Cut | undefined
              const events = initial?.channels[channel]
              const index =
                events?.findIndex((event) => event.type === `enter`) ?? -1
              if (!events || index < 0) return undefined
              const first = events[index]!
              const correct = first.value as Selected
              const wrong = {
                ...correct,
                [axis]: axis === `same` ? 0 : correct[axis] + 1,
              }
              const changed = events.flatMap((event, ordinal) =>
                ordinal === index
                  ? [
                      { ...event, value: wrong },
                      {
                        type: `update`,
                        key: first.key,
                        previousValue: wrong,
                        value: correct,
                        ...(channel === `named` ? { handler: `update` } : {}),
                      },
                    ]
                  : [event],
              )
              return trace.map((entry) =>
                entry.checkpoint === `shared union/both active`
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
            },
          })),
          // The older absent-key control has a wrong selected id. Keep it, and
          // isolate continuity with a domain-correct zero-net update as well.
          {
            name: `${channel}: rejects a domain-correct absent-key update`,
            law,
            history,
            corrupt: (trace: ReadonlyArray<Observation>) => {
              const initial = trace.find(
                (entry) => entry.checkpoint === `shared union/both active`,
              )?.value as Cut | undefined
              const first = initial?.channels[channel]?.find(
                (event) => event.type === `enter`,
              )
              if (!first) return undefined
              return trace.map((entry) => {
                if (entry.checkpoint !== `shared union/all retired`)
                  return entry
                const cut = entry.value as Cut
                return {
                  ...entry,
                  value: {
                    ...cut,
                    channels: {
                      ...cut.channels,
                      [channel]: [
                        ...cut.channels[channel]!,
                        {
                          type: `update`,
                          key: `absent`,
                          previousValue: first.value,
                          value: first.value,
                          ...(channel === `named` ? { handler: `update` } : {}),
                        },
                      ],
                    },
                  },
                }
              })
            },
          },
        ])
      }),
      ...cells.map((cell) => {
        const name = state({
          ...cell,
          first: `A`,
          reverse: false,
          sourceId: 1,
          id: 100,
          value: 0,
        })
        return {
          name: `${name}: requires constructed receiving state`,
          law,
          history: { constructed: name },
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.filter((entry) => entry.checkpoint !== `reach`),
        }
      }),
      ...receivers.flatMap((receiver) => {
        const history = {
          fixed: `${receiver}/direct: shared authored peer retirement`,
        }
        const change = (
          trace: ReadonlyArray<Observation>,
          at: string,
          apply: (cut: Cut) => Partial<Cut>,
        ) =>
          trace.map((entry) =>
            entry.checkpoint === `shared union/${at}`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as Cut),
                    ...apply(entry.value as Cut),
                  },
                }
              : entry,
          )
        const channels =
          receiver === `Collection` ? [`Collection`] : [`batch`, `named`]
        return [
          {
            name: `${receiver}: requires source installation`,
            law,
            history,
            corrupt: (trace: ReadonlyArray<Observation>) =>
              change(trace, `both active`, (cut) => ({
                sourceRows: {
                  ...(cut.sourceRows as Record<string, unknown>),
                  A: [],
                },
              })),
          },
          {
            name: `${receiver}: requires actual receiver ownership`,
            law,
            history,
            corrupt: (trace: ReadonlyArray<Observation>) =>
              change(trace, `both active`, () => ({ ownerRegistered: false })),
          },
          {
            name: `${receiver}: requires the downstream callback`,
            law,
            history,
            corrupt: (trace: ReadonlyArray<Observation>) =>
              change(trace, `both active`, () => ({ downstream: false })),
          },
          {
            name: `${receiver}: requires both branch callbacks`,
            law,
            history,
            corrupt: (trace: ReadonlyArray<Observation>) =>
              change(trace, `both active`, () => ({ branchCallbacks: [`A`] })),
          },
          {
            name: `${receiver}: requires linked source forwarding`,
            law,
            history,
            corrupt: (trace: ReadonlyArray<Observation>) =>
              trace.filter(
                (entry) =>
                  entry.checkpoint !== `shared union source forwarding` ||
                  (entry.value as Forward).branch !== `B`,
              ),
          },
          {
            name: `${receiver}: rejects terminal public errors`,
            law,
            history,
            corrupt: (trace: ReadonlyArray<Observation>) =>
              trace.map((entry) =>
                entry.checkpoint === `shared union cleanup outcome`
                  ? {
                      ...entry,
                      value: {
                        failures: [
                          {
                            phase: `cleanup callback`,
                            name: `Error`,
                            message: `synthetic callback error`,
                          },
                        ],
                      },
                    }
                  : entry,
              ),
          },
          {
            name: `${receiver}: requires terminal observation`,
            law,
            history,
            corrupt: (trace: ReadonlyArray<Observation>) =>
              trace.filter(
                (entry) => entry.checkpoint !== `shared union cleanup outcome`,
              ),
          },
          ...channels.flatMap((channel) => [
            {
              name: `${channel}: rejects copied authored input`,
              law,
              history,
              corrupt: (trace: ReadonlyArray<Observation>) =>
                change(trace, `both active`, (cut) => ({
                  channels: {
                    ...cut.channels,
                    [channel]: cut.channels[channel]!.map((event, index) =>
                      index === 0
                        ? {
                            ...event,
                            value: { ...(event.value as Selected), same: 0 },
                          }
                        : event,
                    ),
                  },
                })),
            },
            {
              name: `${channel}: preserves both occurrences`,
              law,
              history,
              corrupt: (trace: ReadonlyArray<Observation>) =>
                change(trace, `both active`, (cut) => ({
                  channels: {
                    ...cut.channels,
                    [channel]: cut.channels[channel]!.slice(1),
                  },
                })),
            },
            {
              name: `${channel}: preserves distinct opaque keys`,
              law,
              history,
              corrupt: (trace: ReadonlyArray<Observation>) =>
                change(trace, `both active`, (cut) => ({
                  channels: {
                    ...cut.channels,
                    [channel]: cut.channels[channel]!.map(
                      (event, index, all) =>
                        index === 1 ? { ...event, key: all[0]!.key } : event,
                    ),
                  },
                })),
            },
            {
              name: `${channel}: rejects cancelling absent-key update`,
              law,
              history,
              corrupt: (trace: ReadonlyArray<Observation>) =>
                change(trace, `all retired`, (cut) => ({
                  channels: {
                    ...cut.channels,
                    [channel]: [
                      ...cut.channels[channel]!,
                      {
                        type: `update`,
                        key: `absent`,
                        value: { id: 99, value: 0, same: 1 },
                        previousValue: { id: 99, value: 0, same: 1 },
                        ...(channel === `named` ? { handler: `update` } : {}),
                      },
                    ],
                  },
                })),
            },
          ]),
        ]
      }),
    ],
  })
}
