/**
 * Observe opaque generated keys by their relations within one driver history.
 * The caller selects this scope from the authored query grammar, never from a
 * key's contents. Names preserve the public string/number Map key relation.
 * Both callback channels share this function and it is never reset at a cut.
 *
 * A distinct native key always gets a distinct name; a repeated key keeps its
 * name even after retirement. Malformed keys pass through so the shared event
 * boundary still rejects them. Literal authored keys use the identity path.
 */
export function createEffectKeyObservation(opaque: boolean) {
  const names = new Map<string | number, string>()
  return (key: unknown): unknown => {
    if (!opaque || (typeof key !== `string` && typeof key !== `number`))
      return key
    const previous = names.get(key)
    if (previous !== undefined) return previous
    const name = `opaque-effect-key:${names.size}`
    names.set(key, name)
    return name
  }
}
