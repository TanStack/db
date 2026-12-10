import { describe, it } from 'vitest'
import { assertFollowerGenerationNoticeHistory } from './persisted-follower-recovery-oracle'

// Replays of the reported notice cases through the shared persistence oracle.
describe(`follower cache rotation regressions`, () => {
  it.each([
    { ownerCommit: `before-rotation`, later: `none` },
    { ownerCommit: `after-rotation`, later: `none` },
    { ownerCommit: `after-rotation`, later: `owner` },
    { ownerCommit: `before-rotation`, later: `peer` },
  ] as const)(
    `publishes an elected owner's rows to a follower after rotation: commit $ownerCommit, later $later`,
    (history) => {
      return assertFollowerGenerationNoticeHistory({
        ...history,
        ownerRead: `ok`,
      })
    },
  )

  it.each(
    ([`gap`, `reconciliation`] as const).flatMap((noticeShape) =>
      ([`before-rotation`, `after-rotation`] as const).flatMap((ownerCommit) =>
        ([`none`, `owner`] as const).map((later) => ({
          ownerCommit,
          later,
          noticeShape,
        })),
      ),
    ),
  )(
    `publishes an elected owner's rows after rotation when its notice is a $noticeShape: commit $ownerCommit, later $later`,
    (history) => {
      return assertFollowerGenerationNoticeHistory({
        ...history,
        ownerRead: `ok`,
      })
    },
  )

  it.each([
    { ownerCommit: `before-rotation`, later: `owner` },
    { ownerCommit: `after-rotation`, later: `owner` },
  ] as const)(
    `fails a follower when its elected owner's update cannot be read after rotation: commit $ownerCommit`,
    (history) => {
      return assertFollowerGenerationNoticeHistory({
        ...history,
        ownerRead: `fails`,
      })
    },
  )

  it(`ignores a follower read failure when rotation starts while the read is in flight`, () => {
    return assertFollowerGenerationNoticeHistory({
      ownerCommit: `before-rotation`,
      later: `none`,
      ownerRead: `ok`,
      readFailsAsRotationStarts: true,
    })
  })
})
