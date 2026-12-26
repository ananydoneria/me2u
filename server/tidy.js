// Moves what SQLite has collected in its log into the database file. That waits for the disk, for more than a second at times, so
// it has a thread of its own, and the relay goes on meanwhile.
import { DatabaseSync } from 'node:sqlite'
import { workerData } from 'node:worker_threads'

const db = new DatabaseSync(workerData.file, { timeout: 5000 })
setInterval(() => { try { db.exec('PRAGMA wal_checkpoint(PASSIVE)') } catch (err) { console.error(`checkpoint: ${err.message}`) } }, workerData.every)
