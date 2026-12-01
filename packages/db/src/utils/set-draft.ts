export interface MutableSet<T> extends Iterable<T> {
  readonly size: number
  has: (value: T) => boolean
  add: (value: T) => void
  delete: (value: T) => boolean
  clear: () => void
  keys: () => IterableIterator<T>
}

/** Membership edits over a retained set, in insertion order. */
export class SetDraft<T> implements MutableSet<T> {
  private edits = new Map<T, boolean>()
  private cleared = false
  size: number

  constructor(private readonly source: MutableSet<T>) {
    this.size = source.size
  }

  has(value: T): boolean {
    return this.edits.get(value) ?? (!this.cleared && this.source.has(value))
  }

  add(value: T): void {
    if (this.has(value)) return
    this.size++
    this.edits.delete(value)
    this.edits.set(value, true)
  }

  delete(value: T): boolean {
    if (!this.has(value)) return false
    this.size--
    this.edits.set(value, false)
    return true
  }

  clear(): void {
    this.cleared = true
    this.size = 0
    this.edits.clear()
  }

  *[Symbol.iterator](): IterableIterator<T> {
    if (!this.cleared)
      for (const value of this.source) if (!this.edits.has(value)) yield value
    for (const [value, included] of this.edits) if (included) yield value
  }

  keys(): IterableIterator<T> {
    return this[Symbol.iterator]()
  }

  install(): MutableSet<T> {
    if (this.cleared) this.source.clear()
    for (const [value, included] of this.edits) {
      this.source.delete(value)
      if (included) this.source.add(value)
    }
    return this.source
  }
}
