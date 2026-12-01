/** Native OPFS tab driver for the shared follower rotation judgment. */
import { openBrowserWASQLiteOPFSDatabase } from '../src/opfs-database'
import { createFollowerRotationTab } from '../tests/follower-rotation-support'

export type FollowerRotationProbe = ReturnType<typeof createFollowerRotationTab>
declare global {
  interface Window {
    followerRotationHostReady?: boolean
    __followerRotation?: FollowerRotationProbe
    __followerRotationFailure?: string
  }
}
window.followerRotationHostReady = true
if (new URL(location.href).searchParams.has(`db`))
  try {
    const query = new URL(location.href).searchParams
    const dbName = query.get(`db`)!
    const database = await openBrowserWASQLiteOPFSDatabase({
      databaseName: `${dbName}.sqlite`,
    })
    const probe = createFollowerRotationTab({
      database,
      dbName,
      version: Number(query.get(`version`)),
      holdReplies: query.get(`hold`) === `true`,
      holdRotation: query.get(`hold`) === `true`,
    })
    window.__followerRotation = probe
    probe.start()
  } catch (error) {
    window.__followerRotationFailure = `${String(error)} ${JSON.stringify(error, Object.getOwnPropertyNames(error))}`
  }
