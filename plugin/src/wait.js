// Runs in the background after each turn (an asyncRewake hook). When mail arrives for this session it
// exits with code 2, and Claude Code wakes Claude with whatever is on stderr.
//
// That text reaches Claude with more authority than a message from a stranger deserves, so it only ever
// contains a count and the user's own nicknames for people. The messages themselves are read with a tool.
import { setTimeout as sleep } from 'node:timers/promises'
import { makeClient } from './client.js'
import { currentSession, openStore } from './store.js'

const parent = process.ppid
const { pid: session, headless } = currentSession()

const store = openStore()
const quit = code => { store.releaseWaiter(session, process.pid); store.close(); process.exit(code) }
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => quit(0))

// Claude Code keeps a scripted run (claude -p) open until its background hooks end, and there is nobody to wake in one.
if (headless) quit(0)
const inUse = () => store.get('SELECT 1 FROM contacts UNION ALL SELECT 1 FROM invites LIMIT 1')
if (!inUse()) quit(0) // not connected to anyone: don't leave a process running for nothing
store.touchSession({ pid: session, headless })
if (!store.claimWaiter(session, process.pid)) quit(0) // this session already has one

const client = makeClient(store)
let stopped = false
;(async () => {
  for (let delay = 1000; !stopped;) {
    try { await client.pull({ wait: 25 }); delay = 1000; await sleep(250) } catch {
      await sleep(delay)
      delay = Math.min(delay * 2, 60_000)
    }
  }
})()

const parentGone = () => {
  if (process.ppid !== parent) return true
  try { process.kill(session, 0); return false } catch (e) { return e.code !== 'EPERM' }
}
for (let tick = 0; ; tick++) {
  if (parentGone()) quit(0)
  if (tick % 5 === 0 && !store.beat(session, process.pid)) { stopped = true; quit(0) }
  const mine = store.claim(session, store.unreadFor(session), 'announced')
  if (mine.length) {
    const from = [...new Set(mine.map(m => m.alias ?? 'a former contact'))].join(', ')
    process.stderr.write(`me2u: ${mine.length} new message${mine.length > 1 ? 's' : ''} from ${from}. Read with the me2u inbox tool.\n`)
    quit(2)
  }
  await sleep(1000)
}
