/** Executable property access, including empty, dotted, and escaped names. */
export function formatIndexSelector(path: ReadonlyArray<string>): string {
  return `row${path.map((field) => `[${JSON.stringify(field)}]`).join(``)}`
}
