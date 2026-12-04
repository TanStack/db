import { openBrowserWASQLiteOPFSDatabase } from '../src/index'

declare global {
  interface Window {
    runConcurrentOPFSStartup?: (
      databaseName: string,
      peer: number,
      tables: number,
    ) => Promise<void>
    readConcurrentOPFSRows?: (
      databaseName: string,
      tables: number,
    ) => Promise<Array<Array<number>>>
  }
}

window.runConcurrentOPFSStartup = async (databaseName, peer, tables) => {
  const database = await openBrowserWASQLiteOPFSDatabase({ databaseName })
  try {
    for (let table = 0; table < tables; table++) {
      await database.execute(
        'CREATE TABLE IF NOT EXISTS startup_' + table + ' (peer INTEGER)',
      )
      await database.execute('INSERT INTO startup_' + table + ' VALUES (?)', [
        peer,
      ])
      await database.execute('SELECT peer FROM startup_' + table)
    }
  } finally {
    await database.close?.()
  }
}

window.readConcurrentOPFSRows = async (databaseName, tables) => {
  const database = await openBrowserWASQLiteOPFSDatabase({ databaseName })
  try {
    const rows: Array<Array<number>> = []
    for (let table = 0; table < tables; table++) {
      const entries = await database.execute<{ peer: number }>(
        'SELECT peer FROM startup_' + table + ' ORDER BY peer',
      )
      rows.push(entries.map(({ peer }) => peer))
    }
    return rows
  } finally {
    await database.close?.()
  }
}
