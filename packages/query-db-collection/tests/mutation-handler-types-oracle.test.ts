/**
 * Query handlers return Promise<void>. A thrown handler is legal;
 * coordination objects and ordinary values are not. Undefined is a void result,
 * but a synchronous void handler does not supply the required Promise.
 * Authority: the approved RC handler migration and the public
 * QueryCollectionConfig type.
 *
 * ```ts
 * queryCollectionOptions({ ...base, onInsert: async () => {} }) // → accepted
 * queryCollectionOptions({ ...base, onInsert: () => {} }) // → rejected at onInsert: Promise<void>
 * queryCollectionOptions({ ...base, onInsert: async () => ({ refetch: false }) }) // → rejected at onInsert: Promise<void>
 * ```
 *
 * The shared grammar, driver, model and check live in
 * ../../db/tests/mutation-handler-types-support. This file supplies the Query
 * receiver: consumers import @tanstack/query-db-collection from src/index.ts,
 * and each consumer resolves to a candidate declaration whose handler the
 * Query type either admits or rejects at its CRUD property.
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
const compileQueryHandlers = createHandlerCompiler({
  packageRoot,
  paths: {
    '@tanstack/db': [resolve(packageRoot, `../db/src/index.ts`)],
    '@tanstack/query-core': [
      resolve(packageRoot, `node_modules/@tanstack/query-core`),
    ],
    '@tanstack/query-db-collection': [resolve(packageRoot, `src/index.ts`)],
  },
})

// What this oracle owns: the queryCollectionOptions factory, which accepts the
// QueryCollectionConfig handler members whose admission the law judges. An
// interface cannot be an owns entry, so the factory names that surface.
oracleProperty({
  id: `adapter.handler-types`,
  law: {
    statement: `Query handlers admit exactly the results that Promise<void> accepts: a handler that returns a value, or a synchronous handler that returns, is rejected at its CRUD property with a Promise<void> diagnostic, and no other diagnostic appears.`,
    authority: `the approved RC handler migration and the public QueryCollectionConfig type`,
    limits: `Source entries only; built declarations, npm resolution, and application migrations are separate receivers.`,
  },
  owns: [`src/query.ts#queryCollectionOptions`],
  histories: handlerHistories(`query`),
  label: ({ adapter, key, scalar, schema, data }) =>
    `${adapter} ${key} ${scalar} ${schema ? `schema` : `plain`} ${data}`,
  resolve: handlerPlan,
  model: admissionModel,
  reached: (_plan, _trace, expected) => expected.reached,
  driver: compileQueryHandlers,
  check: checkHandlerAdmission,
  calibrations: handlerCalibrations,
})
