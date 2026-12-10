// This observer does not compute expected results. It retains each raw signed
// delta, including negatives, and assigns persistent diagnostic names to exact
// functions. It captures their numeric results on receipt; no JSON consolidation
// can merge null/NaN/infinities/signed zero before the independent comparison.
export function createConservationRecorder(field: `group` | `count`) {
  const names = new WeakMap<() => unknown, number>()
  const functions = new Map<number, () => unknown>()
  const received: Array<{ value: unknown; weight: number }> = []
  let nextName = 0
  return {
    record(value: unknown, weight: number) {
      if (typeof value === `function`) {
        const reference = value as () => unknown
        let name = names.get(reference)
        if (name === undefined) {
          name = nextName++
          names.set(reference, name)
          functions.set(name, reference)
        }
        received.push({
          value: { reference: name, [field]: reference() },
          weight,
        })
      } else {
        // The bounded record projection contains numeric data properties. Copy
        // descriptors at receipt so later production mutation cannot rewrite an
        // earlier observation. Do not invoke arbitrary accessors while copying.
        const snapshot =
          value !== null && typeof value === `object`
            ? (Object.create(
                Object.getPrototypeOf(value),
                Object.getOwnPropertyDescriptors(value),
              ) as object)
            : value
        received.push({ value: snapshot, weight })
      }
      return received[received.length - 1]!.value
    },
    drain() {
      return received.splice(0)
    },
    functions() {
      return [...functions].map(([reference, read]) => {
        try {
          return { reference, value: read() }
        } catch (error) {
          return {
            reference,
            error: error instanceof Error ? error.message : String(error),
          }
        }
      })
    },
  }
}
