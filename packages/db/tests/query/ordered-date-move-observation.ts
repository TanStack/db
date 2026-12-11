// Passive test support. These facts judge receiving premises for the existing
// move oracle; they compute no expected window, count, cursor or work budget.
import type { IndexRuntime } from '../../src/indexes/index-runtime.js'

type Rank = number | null | undefined
export type DateMoveCountEntry = {
  fence: `loadMore` | `loadPage` | `unknown`
  requesting: unknown
  target: boolean
  boundaryPresent: boolean
  boundaryKnown: boolean
  boundaryKey: number | undefined
  boundaryRank: Rank
  markerPresent: boolean
  markerKnown: boolean
  markerRank: Rank
  boundaryAccessor: `stored` | `fresh` | undefined
  boundaryGetterReads: number
  active: unknown
  pending: boolean
  staged: boolean
  debt: unknown
  workKind: unknown
  orderedLoadGeneration: unknown
  orderingInvalidationGeneration: unknown
  authorityGeneration: unknown
  drainingNoInputContinuations: unknown
  graphCheckedDuringRequest: unknown
  extractedRanks: Array<Rank>
  rangeRanks: Array<Rank>
  result?: number
}

type InternalEntry = Omit<DateMoveCountEntry, `target`> & {
  subscription: object
}

// Read only existing data slots. In particular, never read the nested rank
// accessor or invoke an extractor/comparator to obtain a diagnostic value.
function data(object: unknown, name: string): unknown {
  if (!object || typeof object !== `object`) return undefined
  const descriptor = Object.getOwnPropertyDescriptor(object, name)
  if (descriptor && !(`value` in descriptor))
    throw new Error(`Date move recorder expected a data slot: ${name}`)
  return descriptor?.value
}

// Source tests use their exact private names. Native built receiving supplies
// the committed reversible build-name map explicitly; no runtime probing or
// compatibility fallback selects another slot.
const sourceMemberNames = {
  loadPage: `loadPage`,
  countAcquiredRows: `countAcquiredRows`,
  settledSourceBoundary: `settledSourceBoundary`,
  lastBoundary: `lastBoundary`,
  requesting: `requesting`,
  stagedContinuation: `stagedContinuation`,
  debt: `debt`,
  orderedLoadGeneration: `orderedLoadGeneration`,
  orderingInvalidationGeneration: `orderingInvalidationGeneration`,
  authorityGeneration: `authorityGeneration`,
  drainingNoInputContinuations: `drainingNoInputContinuations`,
  graphCheckedDuringRequest: `graphCheckedDuringRequest`,
}

export function createDateMoveObservation(
  baseMilliseconds: number,
  accessor: `stored` | `fresh`,
  measuring: () => boolean,
  memberNames: Readonly<
    Omit<typeof sourceMemberNames, `lastBoundary`> & { lastBoundary?: string }
  > = sourceMemberNames,
) {
  const dateRanks = new WeakMap<object, number>()
  const orderData = new WeakMap<object, { rank: Rank; reads: number }>()
  const entries: Array<InternalEntry> = []
  const restores: Array<() => void> = []
  let current: InternalEntry | undefined
  const knownRank = (value: unknown): Rank =>
    value && typeof value === `object` ? dateRanks.get(value) : undefined
  const makeDate = (rank: number) => {
    const value = new Date(baseMilliseconds + rank)
    dateRanks.set(value, rank)
    return value
  }
  return {
    makeOrderData(rank: Rank): { readonly rank: Date | null | undefined } {
      const fact = { rank, reads: 0 }
      const value =
        rank == null
          ? Object.freeze({ rank })
          : accessor === `stored`
            ? Object.freeze({ rank: makeDate(rank) })
            : Object.freeze(
                Object.defineProperty({}, `rank`, {
                  enumerable: true,
                  get() {
                    fact.reads++
                    return makeDate(rank)
                  },
                }) as { readonly rank: Date },
              )
      orderData.set(value, fact)
      return value
    },
    wrap(
      Original: IndexRuntime[`OrderedSourceLoader`],
    ): IndexRuntime[`OrderedSourceLoader`] {
      return class ObservedDateMoveLoader extends Original {
        constructor(...args: ConstructorParameters<typeof Original>) {
          super(...args)
          const [info, subscription] = args
          const loader = this
          let caller: `loadMore` | `loadPage` | undefined
          // These methods execute their counts synchronously before returning
          // any Promise. Their own context and requesting flag are separate
          // facts; release-pass requesting alone cannot rename the caller.
          for (const method of [`loadMore`, `loadPage`] as const) {
            const methodName =
              method === `loadPage` ? memberNames.loadPage : method
            const descriptor = Object.getOwnPropertyDescriptor(
              loader,
              methodName,
            )
            const original = Reflect.get(loader, methodName) as (
              ...args: Array<unknown>
            ) => unknown
            if (typeof original !== `function`)
              throw new Error(
                `Date move recorder requires native ${method} at ${methodName}`,
              )
            Object.defineProperty(loader, methodName, {
              configurable: true,
              writable: true,
              value(...methodArgs: Array<unknown>) {
                const previous = caller
                caller = method
                try {
                  return Reflect.apply(original, loader, methodArgs)
                } finally {
                  caller = previous
                }
              },
            })
            restores.push(() => {
              if (descriptor)
                Object.defineProperty(loader, methodName, descriptor)
              else Reflect.deleteProperty(loader, methodName)
            })
          }
          const originalCount = Reflect.get(
            loader,
            memberNames.countAcquiredRows,
          ) as () => number
          const originalExtractor = info.valueExtractorForRawRow
          if (
            typeof originalCount !== `function` ||
            typeof originalExtractor !== `function`
          )
            throw new Error(
              `Date move recorder requires its native count and extractor methods`,
            )
          const countDescriptor = Object.getOwnPropertyDescriptor(
            loader,
            memberNames.countAcquiredRows,
          )
          const extractorDescriptor = Object.getOwnPropertyDescriptor(
            info,
            `valueExtractorForRawRow`,
          )
          // The wrapper forwards the same arguments, this, result and error.
          // A count's old extractor return is observed only when it runs.
          info.valueExtractorForRawRow = (row) => {
            const result = Reflect.apply(originalExtractor, info, [row])
            if (current) current.extractedRanks.push(knownRank(result))
            return result
          }
          Object.defineProperty(loader, memberNames.countAcquiredRows, {
            configurable: true,
            writable: true,
            value() {
              if (!measuring()) return originalCount.call(loader)
              const rawBoundary = data(
                loader,
                memberNames.settledSourceBoundary,
              )
              const boundaryKey = data(rawBoundary, `id`)
              const nested = data(rawBoundary, `dateOrder`)
              const boundary =
                nested && typeof nested === `object`
                  ? orderData.get(nested)
                  : undefined
              // Marker provenance is optional. An unmapped/removed marker
              // records absence; it never selects another runtime slot.
              const marker =
                memberNames.lastBoundary === undefined
                  ? undefined
                  : data(loader, memberNames.lastBoundary)
              const markerKnown =
                !!marker && typeof marker === `object` && dateRanks.has(marker)
              const fact: InternalEntry = {
                subscription,
                fence: caller ?? `unknown`,
                requesting: data(loader, memberNames.requesting),
                boundaryPresent: rawBoundary !== undefined,
                boundaryKnown: boundary !== undefined,
                boundaryKey:
                  typeof boundaryKey === `number` ? boundaryKey : undefined,
                boundaryRank: boundary?.rank,
                markerPresent: marker !== undefined && marker !== null,
                markerKnown,
                markerRank: knownRank(marker),
                boundaryAccessor: boundary ? accessor : undefined,
                boundaryGetterReads: boundary?.reads ?? 0,
                active: data(loader, `active`),
                pending: data(loader, `pending`) !== undefined,
                staged:
                  data(loader, memberNames.stagedContinuation) !== undefined,
                debt: data(loader, memberNames.debt),
                workKind: data(data(loader, `work`), `kind`),
                orderedLoadGeneration: data(
                  loader,
                  memberNames.orderedLoadGeneration,
                ),
                orderingInvalidationGeneration: data(
                  loader,
                  memberNames.orderingInvalidationGeneration,
                ),
                authorityGeneration: data(
                  loader,
                  memberNames.authorityGeneration,
                ),
                drainingNoInputContinuations: data(
                  loader,
                  memberNames.drainingNoInputContinuations,
                ),
                graphCheckedDuringRequest: data(
                  loader,
                  memberNames.graphCheckedDuringRequest,
                ),
                extractedRanks: [],
                rangeRanks: [],
              }
              entries.push(fact)
              const previous = current
              current = fact
              try {
                const result = originalCount.call(loader)
                fact.result = result
                return result
              } finally {
                current = previous
              }
            },
          })
          restores.push(() => {
            if (countDescriptor)
              Object.defineProperty(
                loader,
                memberNames.countAcquiredRows,
                countDescriptor,
              )
            else Reflect.deleteProperty(loader, memberNames.countAcquiredRows)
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
      for (const bound of [`from`, `to`] as const) {
        const value = data(options, bound)
        if (value && typeof value === `object` && dateRanks.has(value))
          current.rangeRanks.push(knownRank(value))
      }
    },
    beginMove() {
      entries.length = 0
    },
    snapshot(target: unknown): Array<DateMoveCountEntry> {
      return entries.map(({ subscription, ...entry }) => ({
        ...entry,
        target: subscription === target,
        extractedRanks: [...entry.extractedRanks],
        rangeRanks: [...entry.rangeRanks],
      }))
    },
    restore() {
      for (const restore of restores.splice(0).reverse()) restore()
    },
  }
}
