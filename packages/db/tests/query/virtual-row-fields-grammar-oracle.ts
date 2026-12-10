/**
 * Shared authoring dimensions for the runtime and public type metadata owners.
 * A projection description names user syntax, never a production classifier.
 * Composition changes where that same syntax is consumed. Each receiver owns
 * its model and legal boundary-specific extensions.
 */

export const metadataProjectionShapes = [
  `structured-projection`,
  `structured-spread`,
  `functional-projection`,
  `functional-spread`,
  `functional-direct`,
  `structured-direct`,
] as const
// A direct return names one source alias, as in `select(({ c }) => c)`. It
// authors no other field, so it cannot carry a reserved-field collision.
export function returnsSourceRow(shape: string): boolean {
  return shape.endsWith(`-direct`)
}
export const metadataCompositions = [
  `direct`,
  `query-ref`,
  `nested-query-ref`,
  `joined-query-ref`,
  `functional-query-ref`,
  `union`,
  `union-last`,
  `union-query-ref`,
] as const

// Authored collisions are input syntax, not a classification of production
// output. Both booleans distinguish a genuine source flag from an authored one.
export const metadataCollisionCases = [
  `none`,
  `$key`,
  `$hasPendingWrites`,
  `$origin`,
  `$collectionId`,
  `all`,
].flatMap((collision) =>
  (collision === `$hasPendingWrites` || collision === `all`
    ? [false, true]
    : [false]
  ).map((authoredPending) => ({ collision, authoredPending })),
)
