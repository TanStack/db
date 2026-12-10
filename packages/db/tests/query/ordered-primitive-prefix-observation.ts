// Passive receiving facts for numeric/nullish prefix histories. These facts
// establish which native count ran; they compute no expected prefix or window.
// Date allocation metadata belongs to ordered-date-move-observation.ts and is
// deliberately absent here. A tagged undefined survives JSON capture distinctly
// from null. Unknown objects stay unknown rather than invoking their conversion.
import type { IndexRuntime } from '../../src/indexes/index-runtime.js'

export type PrimitivePrefixValue =
  | { kind: `number`; value: number }
  | { kind: `null` }
  | { kind: `undefined` }
  | { kind: `other` }
export type PrimitivePrefixCountEntry = {
  countId: number
  boundaryKey: unknown
  step: number
  command: string
  fence: `loadMore` | `loadPage` | `unknown`
  target: boolean
  requesting: unknown
  boundaryPresent: boolean
  boundaryRank: PrimitivePrefixValue
  marker: PrimitivePrefixValue
  active: unknown
  pending: boolean
  staged: boolean
  debt: unknown
  workKind: unknown
  orderedLoadGeneration: unknown
  orderingInvalidationGeneration: unknown
  authorityGeneration: unknown
  extracted: Array<PrimitivePrefixValue>
  ranges: Array<{
    fromPresent: boolean
    from: PrimitivePrefixValue
    toPresent: boolean
    to: PrimitivePrefixValue
  }>
  result?: number
}
export type PrimitivePrefixWrite = {
  step: number
  type: `insert` | `update` | `delete`
  key: unknown
  rank: PrimitivePrefixValue
  receipt: `literal` | `promise`
  applied: boolean
  rejected: boolean
}
export type PrimitivePrefixWriteStart = Pick<
  PrimitivePrefixWrite,
  `step` | `type` | `key` | `rank`
> & {
  heldAttemptIds: Array<number>
}
export type PrimitivePrefixCountPhase =
  `entered` | `argument` | `returned` | `threw`
type InternalEntry = Omit<PrimitivePrefixCountEntry, `target`> & {
  subscription: object
}
function data(object: unknown, name: string): unknown {
  if (!object || typeof object !== `object`) return undefined
  const descriptor = Object.getOwnPropertyDescriptor(object, name)
  if (descriptor && !(`value` in descriptor))
    throw new Error(`Primitive prefix recorder expected a data slot: ${name}`)
  return descriptor?.value
}
function primitive(value: unknown): PrimitivePrefixValue {
  if (value === undefined) return { kind: `undefined` }
  if (value === null) return { kind: `null` }
  return typeof value === `number`
    ? { kind: `number`, value }
    : { kind: `other` }
}

export function createPrimitivePrefixObservation(callbacks?: {
  target: () => unknown
  count: (
    entry: PrimitivePrefixCountEntry,
    phase: PrimitivePrefixCountPhase,
  ) => void
  write: (write: PrimitivePrefixWrite) => void
  starting: (start: PrimitivePrefixWriteStart) => void
}) {
  const entries: Array<InternalEntry> = []
  const writes: Array<PrimitivePrefixWrite> = []
  const restores: Array<() => void> = []
  const emissionFailures: Array<unknown> = []
  // Recording must not replace an original count/getter/row failure. Keep a
  // recorder failure for the shared driver's separate cleanup diagnostics.
  const notify = (emit: () => void) => {
    try {
      emit()
    } catch (error) {
      emissionFailures.push(error)
    }
  }
  const copyEntry = ({
    subscription,
    ...entry
  }: InternalEntry): PrimitivePrefixCountEntry => ({
    ...entry,
    target: subscription === callbacks?.target(),
    extracted: entry.extracted.map((value) => ({ ...value })),
    ranges: entry.ranges.map((range) => ({
      ...range,
      from: { ...range.from },
      to: { ...range.to },
    })),
  })
  const emitCount = (
    entry: InternalEntry,
    phase: PrimitivePrefixCountPhase,
  ) => {
    if (callbacks) notify(() => callbacks.count(copyEntry(entry), phase))
  }
  const emitWrite = (write: PrimitivePrefixWrite) => {
    if (callbacks)
      notify(() => callbacks.write({ ...write, rank: { ...write.rank } }))
  }
  let step = -1
  let command = `setup`
  let current: InternalEntry | undefined
  return {
    record(emit: () => void) {
      if (step >= 0) notify(emit)
    },
    step(index: number, type: string) {
      step = index
      command = type
    },
    starting(
      type: PrimitivePrefixWrite[`type`],
      row: unknown,
      heldAttemptIds: Array<number>,
    ) {
      if (step < 0 || !callbacks) return
      const start: PrimitivePrefixWriteStart = {
        step,
        type,
        key: data(row, `id`),
        rank: primitive(data(row, `rank`)),
        heldAttemptIds: [...heldAttemptIds],
      }
      notify(() => callbacks.starting(start))
    },
    write(
      type: PrimitivePrefixWrite[`type`],
      row: unknown,
      receipt: true | Promise<void>,
    ) {
      if (step < 0) return
      const write: PrimitivePrefixWrite = {
        step,
        type,
        key: data(row, `id`),
        rank: primitive(data(row, `rank`)),
        receipt: receipt === true ? `literal` : `promise`,
        applied: receipt === true,
        rejected: false,
      }
      writes.push(write)
      emitWrite(write)
      if (receipt !== true)
        void receipt.then(
          () => {
            write.applied = true
            if (step >= 0) emitWrite(write)
          },
          () => {
            write.rejected = true
            if (step >= 0) emitWrite(write)
          },
        )
    },
    wrap(
      Original: IndexRuntime[`OrderedSourceLoader`],
    ): IndexRuntime[`OrderedSourceLoader`] {
      return class ObservedPrimitivePrefixLoader extends Original {
        constructor(...args: ConstructorParameters<typeof Original>) {
          super(...args)
          const [info, subscription] = args
          const loader = this
          let caller: `loadMore` | `loadPage` | undefined
          // These are the same two native fences used by the Date receiver.
          // Caller identity and requesting are recorded as separate facts.
          for (const method of [`loadMore`, `loadPage`] as const) {
            const descriptor = Object.getOwnPropertyDescriptor(loader, method)
            const original = Reflect.get(loader, method) as (
              ...args: Array<unknown>
            ) => unknown
            Object.defineProperty(loader, method, {
              configurable: true,
              writable: true,
              value(this: object, ...methodArgs: Array<unknown>) {
                const previous = caller
                caller = method
                try {
                  return Reflect.apply(original, this, methodArgs)
                } finally {
                  caller = previous
                }
              },
            })
            restores.push(() => {
              if (descriptor) Object.defineProperty(loader, method, descriptor)
              else Reflect.deleteProperty(loader, method)
            })
          }
          const originalCount = Reflect.get(loader, `countAcquiredRows`) as (
            ...args: Array<unknown>
          ) => number
          const originalExtractor = info.valueExtractorForRawRow
          const countDescriptor = Object.getOwnPropertyDescriptor(
            loader,
            `countAcquiredRows`,
          )
          const extractorDescriptor = Object.getOwnPropertyDescriptor(
            info,
            `valueExtractorForRawRow`,
          )
          // Invoke the original extractor exactly once, with its original this
          // and row. Observe only the value it already returned to production.
          info.valueExtractorForRawRow = function (
            this: typeof info,
            row: Parameters<typeof originalExtractor>[0],
          ) {
            const result = Reflect.apply(originalExtractor, this, [row])
            if (current) {
              current.extracted.push(primitive(result))
              emitCount(current, `argument`)
            }
            return result
          }
          Object.defineProperty(loader, `countAcquiredRows`, {
            configurable: true,
            writable: true,
            value(this: object, ...countArgs: Array<unknown>) {
              if (step < 0) return Reflect.apply(originalCount, this, countArgs)
              const boundary = data(this, `settledSourceBoundary`)
              const fact: InternalEntry = {
                countId: entries.length,
                boundaryKey: data(boundary, `id`),
                subscription,
                step,
                command,
                fence: caller ?? `unknown`,
                requesting: data(this, `requesting`),
                boundaryPresent: boundary !== undefined,
                boundaryRank: primitive(data(boundary, `rank`)),
                marker: primitive(data(this, `lastBoundary`)),
                active: data(this, `active`),
                pending: data(this, `pending`) !== undefined,
                staged: data(this, `stagedContinuation`) !== undefined,
                debt: data(this, `debt`),
                workKind: data(data(this, `work`), `kind`),
                orderedLoadGeneration: data(this, `orderedLoadGeneration`),
                orderingInvalidationGeneration: data(
                  this,
                  `orderingInvalidationGeneration`,
                ),
                authorityGeneration: data(this, `authorityGeneration`),
                extracted: [],
                ranges: [],
              }
              entries.push(fact)
              emitCount(fact, `entered`)
              const previous = current
              current = fact
              try {
                const result = Reflect.apply(originalCount, this, countArgs)
                fact.result = result
                emitCount(fact, `returned`)
                return result
              } catch (error) {
                emitCount(fact, `threw`)
                throw error
              } finally {
                current = previous
              }
            },
          })
          restores.push(() => {
            if (countDescriptor)
              Object.defineProperty(
                loader,
                `countAcquiredRows`,
                countDescriptor,
              )
            else Reflect.deleteProperty(loader, `countAcquiredRows`)
            if (extractorDescriptor)
              Object.defineProperty(
                info,
                `valueExtractorForRawRow`,
                extractorDescriptor,
              )
            else Reflect.deleteProperty(info, `valueExtractorForRawRow`)
          })
        }
      }
    },
    range(options: unknown) {
      if (!current) return
      current.ranges.push({
        fromPresent:
          !!options && Object.prototype.hasOwnProperty.call(options, `from`),
        from: primitive(data(options, `from`)),
        toPresent:
          !!options && Object.prototype.hasOwnProperty.call(options, `to`),
        to: primitive(data(options, `to`)),
      })
    },
    snapshot(target: unknown) {
      return {
        entries: entries.map(({ subscription, ...entry }) => ({
          ...entry,
          target: subscription === target,
          extracted: entry.extracted.map((value) => ({ ...value })),
          ranges: entry.ranges.map((range) => ({
            ...range,
            from: { ...range.from },
            to: { ...range.to },
          })),
        })),
        writes: writes.map((write) => ({ ...write, rank: { ...write.rank } })),
      }
    },
    restore() {
      step = -1
      const failures = emissionFailures.splice(0)
      for (const restore of restores.splice(0).reverse()) {
        try {
          restore()
        } catch (error) {
          failures.push(error)
        }
      }
      if (failures.length)
        throw new AggregateError(
          failures,
          `Primitive prefix observation cleanup failed`,
        )
    },
  }
}
