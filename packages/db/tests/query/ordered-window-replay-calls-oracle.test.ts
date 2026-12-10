import * as db from '../../src/index.js'
import { controlledIncludeProvider } from './ordered-include-publication-oracle.js'
import { registerOrderedWindowReplayCalls } from './ordered-window-replay-calls-oracle.js'

registerOrderedWindowReplayCalls({
  id: 'replay.window-call-replay',
  owns: [
    'src/collection/subscription.ts#CollectionSubscription.truncateReplacementCompletion',
    'src/query/compiler/index.ts#compileQueryInternal',
    'src/query/compiler/index.ts#processFromClause',
    'src/query/compiler/index.ts#processUnionAll',
    'src/query/live/collection-config-builder.ts#CollectionConfigBuilder.failDemand',
    'src/query/live/collection-config-builder.ts#CollectionConfigBuilder.maybeRunGraph',
    'src/query/live/collection-config-builder.ts#CollectionConfigBuilder.setWindow',
    'src/query/live/collection-subscriber.ts#CollectionSubscriber.setDemand',
    'src/query/live/subset-demand-controller.ts#SubsetDemandController.recordOutcome',
    'src/query/live/subset-demand-controller.ts#SubsetDemandController.clearRequestErrors',
    'src/query/live/subset-demand-controller.ts#SubsetDemandController.setDemand',
    'src/query/live/subset-demand-controller.ts#startSegment',
  ],
  db,
  provider: controlledIncludeProvider(db),
  canTruncate: true,
})
