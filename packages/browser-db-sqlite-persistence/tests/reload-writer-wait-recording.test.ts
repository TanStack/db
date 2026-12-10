import { expect, it } from 'vitest'
import { observeReload } from '../../db-sqlite-persistence-core/tests/reload-class-oracle'
import { registerReloadWriterWaitRecording } from '../../db-sqlite-persistence-core/tests/reload-writer-wait-recording'
import { nodeBrowserHost } from './reload-class-native-driver'

registerReloadWriterWaitRecording((history) =>
  observeReload(nodeBrowserHost(), history),
)

it(`closes each actual tab once after successful recording`, async () => {
  const host = nodeBrowserHost()
  const closes: Array<number> = []
  const open = host.openTab
  host.openTab = async (name) => {
    const tab = await open(name)
    const id = closes.length
    closes.push(0)
    return {
      ...tab,
      close: async () => {
        closes[id]!++
        await tab.close()
      },
    }
  }
  const result = await observeReload(host, {
    collections: [{ kind: `eager`, missing: [], schemaChange: false }],
    databaseDamage: `none`,
    grantTasks: 1,
    statementLatency: 0,
    lifecycle: `none`,
    need: `none`,
    writerWait: true,
  })
  expect(result.cleanupErrors ?? []).toEqual([])
  expect(closes).toEqual([1, 1])
}, 120_000)

it(`closes every acquired filler resource after a seed and second cleanup fail`, async () => {
  const host = nodeBrowserHost()
  const collections: Array<{ status: string }> = []
  host.onFillerCollection = (collection) => {
    const index = collections.length
    collections.push(collection)
    if (index !== 1) return
    const cleanup = collection.cleanup.bind(collection)
    collection.cleanup = async (...args) => {
      await cleanup(...args)
      throw new Error(`injected second filler cleanup failure`)
    }
  }
  let opened = 0
  let closed = 0
  const openTab = host.openTab
  host.openTab = async (name) => {
    const tab = await openTab(name)
    opened++
    return {
      ...tab,
      close: async () => {
        closed++
        await tab.close()
      },
    }
  }
  await expect(
    observeReload(host, {
      collections: Array.from({ length: 3 }, () => ({
        kind: `eager`,
        missing: [],
        schemaChange: false,
      })),
      databaseDamage: `none`,
      grantTasks: 1,
      statementLatency: 0,
      lifecycle: `none`,
      need: `none`,
      writerWait: true,
      writerWaitDiagnosticFault: `fill`,
    }),
  ).rejects.toMatchObject({
    name: `AggregateError`,
    cause: { message: `injected writer-wait seed failure` },
    errors: [
      { message: `injected writer-wait seed failure` },
      { message: `injected second filler cleanup failure` },
    ],
  })
  expect(collections.map((collection) => collection.status)).toEqual([
    `cleaned-up`,
    `cleaned-up`,
    `cleaned-up`,
  ])
  expect({ opened, closed }).toEqual({ opened: 1, closed: 1 })
}, 120_000)
