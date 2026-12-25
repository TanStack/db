import { execFileSync } from 'node:child_process'
import { createPackedConsumer } from '../packages/db/package-tests/indexed-db/packed-consumer'

// Use the same fully installed tarball dependency closure as the package
// oracles. Directory extraction plus one symlink misses external dependencies.
const consumer = createPackedConsumer()
try {
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const api = await import('@tanstack/db');
if (typeof api.createCollection !== 'function') throw new Error('Missing packed createCollection export')`,
    ],
    { cwd: consumer.root, stdio: 'inherit' },
  )
} finally {
  consumer.cleanup()
}
