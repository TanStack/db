/** Shared build resources for metadata receiving properties; no expected values. */
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import { withOracleCleanup } from '../../db/tests/oracle-cleanup'
import { serveElectronFixture } from './atomic-subset-reload-electron-driver'
import { createElectronHistoryServer } from './electron-history-server'

export async function createMetadataElectronFixture({
  fixtureName = `sync-metadata-session`,
  mainAliases = {},
}: { fixtureName?: string; mainAliases?: Record<string, string> } = {}) {
  const fixture = resolve(import.meta.dirname, `e2e`, fixtureName)
  const existingFixture = resolve(import.meta.dirname, `e2e/reload-class`)
  const packages = resolve(import.meta.dirname, `../..`)
  const output = mkdtempSync(join(tmpdir(), `metadata-session-electron-app-`))
  const close = () => rmSync(output, { recursive: true, force: true })
  try {
    const alias = {
      '@tanstack/db': join(packages, `db/src`),
      '@tanstack/db-ivm': join(packages, `db-ivm/src`),
      '@tanstack/db-sqlite-persistence-core': join(
        packages,
        `db-sqlite-persistence-core/src`,
      ),
    }
    await build({
      entryPoints: [join(fixture, `main.ts`)],
      outfile: join(output, `main.mjs`),
      bundle: true,
      platform: `node`,
      format: `esm`,
      external: [`electron`],
      alias: { ...alias, ...mainAliases },
      banner: {
        js: `import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);`,
      },
    })
    await build({
      entryPoints: [join(fixture, `renderer.ts`)],
      outfile: join(output, `renderer.js`),
      bundle: true,
      platform: `browser`,
      format: `iife`,
      alias,
    })
    copyFileSync(
      join(existingFixture, `preload.cjs`),
      join(output, `preload.cjs`),
    )
    copyFileSync(join(existingFixture, `page.html`), join(output, `page.html`))
    // One Electron process serves the file's histories (served-history.ts).
    const server = createElectronHistoryServer(output)
    const unserve = serveElectronFixture(output, server)
    return {
      output,
      close: () =>
        withOracleCleanup(() => {
          unserve()
          return server.close()
        }, [close]),
    }
  } catch (error) {
    return withOracleCleanup(() => {
      throw error
    }, [close])
  }
}
