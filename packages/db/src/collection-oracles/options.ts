/** The checkpoint where every collection oracle compares the public rows. */
export const PUBLIC_ROWS = `public rows`

/** What every exported collection oracle takes besides its configuration. */
export interface CollectionOracleOptions {
  /**
   * The adapter code that this oracle judges, for the gap report: source
   * paths relative to the package (`src/x.ts`), or functions with their static
   * call trees (`src/x.ts#acmeCollectionOptions`). Write it inline as a
   * literal list; the gap report reads it from the call without running it.
   */
  owns: ReadonlyArray<string>
}
