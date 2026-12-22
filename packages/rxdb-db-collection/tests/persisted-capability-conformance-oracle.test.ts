/**
 * This oracle owns, on RxDB, the promise to admit only a well-formed
 * advertised persistence capability, checked at sync admission before any
 * source delivery, on the controlled and the node-sqlite host. It owns
 * `src/rxdb.ts#rxdbCollectionOptions`.
 *
 * ```ts
 * options.sync.sync(params) // → throws InvalidSyncPersistenceCapabilityError before source delivery, when params.metadata.persistence is missing or lacks or malforms a required member
 *                           // → admits the run, which completes its source result, when the capability is complete or null or params.metadata is absent
 * ```
 *
 * `db-adapter-conformance/tests/persisted-capability-oracle.ts` states the
 * law and its authority, and `persisted-capability-oracle-suite.ts`
 * registers it. This receiver runs the RxDB startup adapter in
 * `persisted-startup-driver.ts`.
 *
 * Package-local ownership makes the real protocol receiver visible to gap audits.
 */
import { registerCapabilityConformance } from '../../db-adapter-conformance/tests/persisted-capability-oracle-suite'
import { rxdbStartupAdapter } from './persisted-startup-driver'

registerCapabilityConformance(`rxdb`, rxdbStartupAdapter, {
  owns: [`src/rxdb.ts#rxdbCollectionOptions`],
})
