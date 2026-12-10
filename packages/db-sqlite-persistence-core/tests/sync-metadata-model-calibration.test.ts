import { expect, it } from 'vitest'
import {
  absentMarker,
  createSessionModel,
  persistedPeerOnDemandGrammar,
} from '../../db/tests/sync-metadata-session-oracle'

// Supplemental model checks derive their concrete answers from D11/D15.
// Product coverage remains the shared model/production-driver comparison.
// D15 identifies an actually dropped row as a source delete, which clears its
// metadata, including an equal absence. These are model-law controls; real
// receiving histories must separately judge production.
it(`transfers a dropped row's metadata clear to previously unlearned source history`, () => {
  const held = createSessionModel(persistedPeerOnDemandGrammar)
  const authored = createSessionModel(persistedPeerOnDemandGrammar)
  for (const model of [held, authored]) {
    model.begin()
    model.writeRow(2, { id: 2, v: `baseline` }, `insert`, true)
    model.commit()
  }
  held.stagePeerWrite(2, `metadata`, { held: 7 })
  authored.peer(2, `metadata`, { held: 7 })
  for (const model of [held, authored]) model.stagePeerSourceTruncate()
  authored.applyStorageObservation(held.observeUnknownStorage())
  expect(held.observe().rowMetadata[2]).toBe(absentMarker)
  expect(authored.observe().rowMetadata[2]).toBe(absentMarker)
})

it(`rejects a later metadata seed after inferring deletion of a source-backed row`, () => {
  const model = createSessionModel(persistedPeerOnDemandGrammar)
  model.seed(2, { id: 2, v: `seed` }, { present: false })
  model.begin()
  model.writeRow(2, { id: 2, v: `source keep` }, `update`)
  model.commit()
  model.stagePeerSourceTruncate()
  model.observeUnknownStorage()
  model.seed(
    2,
    { id: 2, v: `later seed` },
    { present: true, value: { later: 8 } },
  )
  expect(model.observe().base[2]).toBe(absentMarker)
  expect(model.observe().rowMetadata[2]).toBe(absentMarker)
})
