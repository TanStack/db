/**
 * This oracle owns PowerSync's promise to admit only a well-formed advertised
 * persistence capability, checked at sync admission before any source
 * delivery, on the controlled and the node-sqlite host. It owns
 * `src/powersync.ts#powerSyncCollectionOptions`.
 *
 * ```ts
 * options.sync.sync(params) // → throws InvalidSyncPersistenceCapabilityError before source delivery, when params.metadata.persistence is missing or lacks or malforms a required member
 *                           // → admits the run, which completes its source result, when the capability is complete or null or params.metadata is absent
 * ```
 *
 * The law and its authority live in
 * `db-adapter-conformance/tests/persisted-capability-oracle.ts`.
 *
 * Package-local ownership makes the real protocol receiver visible to gap
 * audits.
 */
import { registerCapabilityConformance } from '../../db-adapter-conformance/tests/persisted-capability-oracle-suite'
import { powerSyncStartupAdapter } from './persisted-startup-driver'

registerCapabilityConformance(`powersync`, powerSyncStartupAdapter, {
  owns: [`src/powersync.ts#powerSyncCollectionOptions`],
})
