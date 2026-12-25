// Runs in the background when a chat opens, after me2u's tools were used in it, and when a turn ends (an asyncRewake hook).
// It ends at once unless this chat is waiting for something: an answer, someone to use a link, the chat it is linked with,
// new messages because its user said to listen, or another go at a message that a failed turn left open. When that arrives,
// it exits with code 2, and Claude Code wakes Claude with whatever is on stderr.
//
// That text reaches Claude with more authority than a message from a stranger deserves, so it only ever
// contains a count and the user's own nicknames for people. The messages themselves are read with a tool.
import { setTimeout as sleep } from 'node:timers/promises'
import { makeClient } from './client.js'
import { currentSession, openStore } from './store.js'

const SLEPT_MS = 15_000  // this process checks the time every second, so a longer gap means that the computer was asleep
const SETTLE_MS = 30_000 // a closed laptop wakes for some seconds now and then; a turn started then would fail

let last = Date.now() // when this process last looked at the clock
const parent = process.ppid
const { pid, chat, headless } = currentSession()
const [event] = process.argv.slice(2) // opened, used, finished or failed: see hooks.json

/** The plugin's "Auto-check" option, in minutes. Claude Code passes it on only once the user has set it. */
const option = process.env.CLAUDE_PLUGIN_OPTION_AUTOCHECK_MINUTES, minutes = Number(option)
const every = option && minutes >= 0 ? Math.min(minutes, 120) : 15

const store = openStore()
const quit = code => { store.releaseWaiter(chat, process.pid); store.close(); process.exit(code) }
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => quit(0))

if (!headless) store.enter({ chat, pid })
if (['finished', 'failed'].includes(event)) store.turnOver(chat, event === 'failed')
// Claude Code keeps a scripted run (claude -p) open until its background hooks end, and there is nobody to wake in one.
if (headless) quit(0)
const needed = () => store.expecting(chat) || store.unreadFor(chat).length > 0 || store.canTellAgain(chat, every)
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
let settled = 0 // when the computer will have been awake for long enough, if it has just been asleep
for (let tick = 0; ; tick++) {
  const now = Date.now()
  if (now - last > SLEPT_MS) { settled = now + SETTLE_MS; tick = 0 } // tick 0: show the other chats at once that this one still listens
  last = now
  if (parentGone()) quit(0)
  if (tick % 5 === 0 && !(store.beat(chat, process.pid) && needed())) { stopped = true; quit(0) }
  if (now >= settled) {
    const mine = store.tell(chat, { every, awoke: settled > 0 })
    settled = 0
    if (mine.length) {
      const from = [...new Set(mine.map(m => m.alias ?? 'a former contact'))].join(', ')
      const messages = kind => `${mine.length} ${kind} message${mine.length > 1 ? 's' : ''} from ${from}`
      const what = mine.every(m => m.state === 'new') ? messages('new') : `${messages('unfinished')}, because an earlier turn was cut off`
      process.stderr.write(`me2u: ${what}. Read with the me2u inbox tool.\n`)
      quit(2)
    }
  }
  await sleep(1000)
}
