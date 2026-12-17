import { aroundEach } from 'vitest'
import { createReplayDriverObservation } from './replay-driver-observation.js'
import {
  installOrderedReplayDriver,
  registerLoadSubsetReplayRefinementOracles,
} from './load-subset-replay-refinement-oracle.js'

installOrderedReplayDriver(createReplayDriverObservation(aroundEach))
registerLoadSubsetReplayRefinementOracles()
