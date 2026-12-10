// @vitest-environment node
import { oracleProperty } from '../../db/tests/oracle-property'
import {
  followerRotationReceiverOptions,
  followerRotationSibReplayOptions,
} from './follower-rotation-receiving-oracle'
import { withNodeFollowerTabs } from './follower-rotation-node-host'

const { check, ...options } = followerRotationReceiverOptions(
  `node`,
  withNodeFollowerTabs,
)

oracleProperty({
  id: `persistence.follower-rotation-node`,
  owns: [`src/browser-coordinator.ts`, `src/browser-persistence.ts`],
  ...options,
  check,
})

const { check: replayCheck, ...replayOptions } =
  followerRotationSibReplayOptions(`node`, withNodeFollowerTabs)

oracleProperty({
  id: `persistence.follower-rotation-node.sib002`,
  owns: [`src/browser-coordinator.ts`, `src/browser-persistence.ts`],
  ...replayOptions,
  check: replayCheck,
})
