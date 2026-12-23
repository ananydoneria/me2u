// Started when a chat opens and after each of its turns (an asyncRewake hook). It ends at once unless this chat is waiting
// for something: an answer, someone to use a link, or new messages because its user said to listen. When that arrives,
// it exits with code 2, and Claude Code wakes Claude with whatever is on stderr.
//
// That text reaches Claude with more authority than a message from a stranger deserves, so it only ever
// contains a count and the user's own nicknames for people. The messages themselves are read with a tool.
import { setTimeout as sleep } from 'node:timers/promises'
import { makeClient } from './client.js'
import { currentSession, openStore } from './store.js'

const parent = process.ppid
const { pid, chat, headless } = currentSession()

const store = openStore()
const quit = code => { store.releaseWaiter(chat, process.pid); store.close(); process.exit(code) }
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => quit(0))

// Claude Code keeps a scripted run (claude -p) open until its background hooks end, and there is nobody to wake in one.
if (headless) quit(0)
store.enter({ chat, pid })
const needed = () => store.expecting(chat) || store.unreadFor(chat).length > 0
if (!needed()) quit(0)
if (!store.claimWaiter(chat, process.pid)) quit(0) // this chat already has one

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
  try { process.kill(pid, 0); return false } catch (e) { return e.code !== 'EPERM' }
}
for (let tick = 0; ; tick++) {
  if (parentGone()) quit(0)
  if (tick % 5 === 0 && !(store.beat(chat, process.pid) && needed())) { stopped = true; quit(0) }
  const mine = store.claim(chat, store.unreadFor(chat), 'announced')
  if (mine.length) {
    const from = [...new Set(mine.map(m => m.alias ?? 'a former contact'))].join(', ')
    process.stderr.write(`me2u: ${mine.length} new message${mine.length > 1 ? 's' : ''} from ${from}. Read with the me2u inbox tool.\n`)
    quit(2)
  }
  await sleep(1000)
}
