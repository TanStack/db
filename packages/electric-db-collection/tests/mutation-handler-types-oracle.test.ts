/**
 * Electric handlers return Promise<void>. A thrown handler is legal;
 * coordination objects and ordinary values are not. Undefined is a void result,
 * but a synchronous void handler does not supply the required Promise.
 * Authority: the approved RC handler migration and the public
 * ElectricCollectionConfig type.
 *
 * ```ts
 * electricCollectionOptions({ ...base, onUpdate: async () => {} }) // → accepted
 * electricCollectionOptions({ ...base, onUpdate: () => {} }) // → rejected at onUpdate: Promise<void>
 * electricCollectionOptions({ ...base, onUpdate: async () => ({ txid: 55 }) }) // → rejected at onUpdate: Promise<void>
 * ```
 *
 * The shared grammar, driver, model and check live in
 * ../../db/tests/mutation-handler-types-support. This file supplies the Electric
 * receiver: consumers import @tanstack/electric-db-collection from src/index.ts,
 * and each consumer resolves to a candidate declaration whose handler the
 * Electric type either admits or rejects at its CRUD property.
 * An independent output/transport rule predicts admission; the TypeScript
 * compiler is the driver. Built declarations, npm resolution, and application
 * migrations remain separate receivers (the coverage map's O22 boundary).
 */
import { resolve } from 'node:path'
import { oracleProperty } from '../../db/tests/oracle-property'
import {
  admissionModel,
  checkHandlerAdmission,
  createHandlerCompiler,
  handlerCalibrations,
  handlerHistories,
  handlerPlan,
} from '../../db/tests/mutation-handler-types-support'

const packageRoot = resolve(process.cwd())
const compileElectricHandlers = createHandlerCompiler({
  packageRoot,
  paths: {
    '@tanstack/db': [resolve(packageRoot, `../db/src/index.ts`)],
    '@tanstack/electric-db-collection': [resolve(packageRoot, `src/index.ts`)],
  },
})

// What this oracle owns: the electricCollectionOptions factory, which accepts
// the ElectricCollectionConfig handler members whose admission the law judges.
// An interface cannot be an owns entry, so the factory names that surface.
oracleProperty({
  id: `adapter.handler-types`,
  law: {
    statement: `Electric handlers admit exactly the results that Promise<void> accepts: a handler that returns a value, or a synchronous handler that returns, is rejected at its CRUD property with a Promise<void> diagnostic, and no other diagnostic appears.`,
    authority: `the approved RC handler migration and the public ElectricCollectionConfig type`,
    limits: `Source entries only; built declarations, npm resolution, and application migrations are separate receivers.`,
  },
  owns: [`src/electric.ts#electricCollectionOptions`],
  histories: handlerHistories(`electric`),
  label: ({ adapter, key, scalar, schema, data }) =>
    `${adapter} ${key} ${scalar} ${schema ? `schema` : `plain`} ${data}`,
  resolve: handlerPlan,
  model: admissionModel,
  reached: (_plan, _trace, expected) => expected.reached,
  driver: compileElectricHandlers,
  check: checkHandlerAdmission,
  calibrations: handlerCalibrations,
})
