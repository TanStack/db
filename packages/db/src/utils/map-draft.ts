const deleted = Symbol()

export interface MutableMap<K, V> {
  readonly size: number
  get: (key: K) => V | undefined
  has: (key: K) => boolean
  set: (key: K, value: V) => void
  delete: (key: K) => boolean
  clear: () => void
  entries: () => IterableIterator<[K, V]>
  keys: () => IterableIterator<K>
}

/** Point changes over an installed map. Iteration preserves insertion order. */
export class MapDraft<K, V> implements MutableMap<K, V> {
  private edits = new Map<K, { value: V } | typeof deleted>()
  private moved?: Set<K>
  private cleared = false
  size: number

  constructor(private readonly source: MutableMap<K, V>) {
    this.size = source.size
  }

  get(key: K): V | undefined {
    const edit = this.edits.get(key)
    if (edit === deleted) return
    if (edit) return edit.value
    if (!this.cleared) return this.source.get(key)
    return undefined
  }

  has(key: K): boolean {
    const edit = this.edits.get(key)
    return edit ? edit !== deleted : !this.cleared && this.source.has(key)
  }

  set(key: K, value: V): void {
    if (!this.has(key)) {
      this.size++
      if (!this.cleared && this.source.has(key))
        (this.moved ??= new Set()).add(key)
      this.edits.delete(key)
    }
    this.edits.set(key, { value })
  }

  editable(key: K, copy: (value: V) => V): V | undefined {
    const current = this.get(key)
    if (!this.has(key) || this.edits.has(key)) return current
    const draft = copy(current!)
    this.edits.set(key, { value: draft })
    return draft
  }

  delete(key: K): boolean {
    if (!this.has(key)) return false
    this.size--
    this.edits.set(key, deleted)
    return true
  }

  clear(): void {
    this.cleared = true
    this.size = 0
    this.edits.clear()
    this.moved?.clear()
  }

  *entries(): IterableIterator<[K, V]> {
    if (!this.cleared) {
      for (const [key, value] of this.source.entries()) {
        const edit = this.edits.get(key)
        if (edit === deleted || this.moved?.has(key)) continue
        yield [key, edit ? edit.value : value]
      }
    }
    for (const [key, edit] of this.edits) {
      if (edit === deleted) continue
      if (this.cleared || this.moved?.has(key) || !this.source.has(key))
        yield [key, edit.value]
    }
  }

  *keys(): IterableIterator<K> {
    for (const [key] of this.entries()) yield key
  }

  install(adopt?: (value: V) => V): MutableMap<K, V> {
    if (this.cleared) this.source.clear()
    for (const key of this.moved ?? []) this.source.delete(key)
    for (const [key, edit] of this.edits)
      if (edit === deleted) this.source.delete(key)
      else this.source.set(key, adopt ? adopt(edit.value) : edit.value)
    return this.source
  }
}
