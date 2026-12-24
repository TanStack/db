/**
 * Ordinary model tests for the row metadata composition oracle. They check
 * named wrong answers that the model must not give. The law, its production
 * comparison, and the grammar's named witnesses (declared reach states) live
 * in collection-row-metadata-composition-oracle.test.ts.
 */
import { describe, expect, it } from 'vitest'
import {
  cursorKey,
  expectedHeldReads,
  expectedMetadata,
  laterKey,
  laterMetadata,
  startMetadata,
  writeMetadata,
} from './collection-row-metadata-composition-model-oracle.js'

describe(`row metadata composition oracle`, () => {
  it(`rejects named wrong answers in the model`, () => {
    // A delete that carried metadata keeps none.
    expect(
      expectedMetadata(`present-with-metadata`, [
        { kind: `delete`, metadata: true },
      ]),
    ).toBeUndefined()
    // A later insert without metadata clears an explicit set.
    expect(
      expectedMetadata(`absent`, [
        { kind: `set` },
        { kind: `insert`, metadata: false },
      ]),
    ).toBeUndefined()
    // An equal re-insert without metadata keeps the current value.
    expect(
      expectedMetadata(`present-with-metadata`, [
        { kind: `reinsert`, metadata: false },
      ]),
    ).toEqual(startMetadata)
    // An update without metadata keeps the current value.
    expect(
      expectedMetadata(`present-with-metadata`, [
        { kind: `update`, metadata: false },
      ]),
    ).toEqual(startMetadata)
  })

  it(`rejects named wrong answers in the held-window model`, () => {
    // Truncate keeps collection metadata, and an earlier set survives T2.
    expect(
      expectedHeldReads(
        `present-with-metadata`,
        [{ kind: `set` }, { kind: `truncate` }],
        `empty`,
      ),
    ).toEqual({
      row: undefined,
      cursor: writeMetadata(0),
      list: [
        { key: cursorKey, value: writeMetadata(0) },
        { key: laterKey, value: laterMetadata },
      ],
    })
    // An open truncate hides row metadata, not the cursor.
    expect(
      expectedHeldReads(`absent`, [{ kind: `set` }], `truncated`),
    ).toMatchObject({ row: undefined, cursor: writeMetadata(0) })
  })
})
