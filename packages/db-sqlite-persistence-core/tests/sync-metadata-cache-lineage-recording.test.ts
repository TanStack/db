// @vitest-environment node
/** Native resource controls supply no product-law or generated reach credit. */
import { expect, it } from 'vitest'
import { openNativeMetadataLineageHost } from './sync-metadata-cache-lineage-native-driver'

it.each([false, true])(
  `retains every native close failure with setup failure=%s`,
  async (setupFailure) => {
    const primary = new TypeError(`lineage setup failed`)
    const failures = {
      driver: new Error(`driver close failed`),
      database: new RangeError(`database close failed`),
      directory: new URIError(`directory removal failed`),
    }
    const released: Array<string> = []
    const open = openNativeMetadataLineageHost({
      afterAcquisition: () => {
        if (setupFailure) throw primary
      },
      afterRelease: (resource) => {
        released.push(resource)
        throw failures[resource]
      },
    })
    let actual: unknown
    try {
      const host = await open
      await host.close()
    } catch (error) {
      actual = error
    }
    expect(actual).toBeInstanceOf(AggregateError)
    expect((actual as AggregateError).cause).toBe(
      setupFailure ? primary : failures.driver,
    )
    expect((actual as AggregateError).errors).toEqual([
      ...(setupFailure ? [primary] : []),
      failures.driver,
      failures.database,
      failures.directory,
    ])
    expect(released).toEqual([`driver`, `database`, `directory`])
  },
)
