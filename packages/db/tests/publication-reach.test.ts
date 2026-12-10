import { expect, it } from 'vitest'
import { requirePublicationReach } from './collection-publication-reach-oracle.js'
import { forwardAssertionJudgment } from './oracle-assertion-adapter.js'
import { pass, violation } from './oracle-property.js'

it(`rejects a missing per-history marker that the judgment-only transport accepts`, () => {
  const observations = [{ checkpoint: `earlier sign update`, value: true }]
  expect(forwardAssertionJudgment({}, observations, pass)).toBe(pass)
  expect(
    requirePublicationReach(
      observations,
      pass,
      [`appended sign update`],
      `reach`,
    ),
  ).toMatchObject({
    kind: `violation`,
    checkpoint: `required publication reach`,
  })
})

it(`preserves the original semantic violation before checking later reach`, () => {
  const primary = violation(`applied truncate`, `stale row`, `publication`)
  expect(requirePublicationReach([], primary, [`later receipt`], `reach`)).toBe(
    primary,
  )
})
