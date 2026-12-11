/**
 * Preact run of the shared live-query conformance suite: the ordinary
 * scenarios that have not moved into conformance oracles yet. The driver lives
 * in conformance-driver.ts; conformance-oracle.test.ts registers the
 * conformance oracles with the same driver.
 *
 * All registered scenarios must pass; the driver has no whole-test waivers.
 */
import { runSuite } from '../../db/tests/conformance/suite'
import { preactDriver } from './conformance-driver'

runSuite(preactDriver)
