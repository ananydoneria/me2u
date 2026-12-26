// Waits for whatever a chat is waiting for, however long that takes and however often the computer sleeps meanwhile.
import { setTimeout as sleep } from 'node:timers/promises'

const SLEPT_MS = 15_000  // the clock is checked at least every second, so a longer gap means that the computer was asleep
const SETTLE_MS = 30_000 // a closed laptop wakes for some seconds now and then; a turn started then would fail

/**
 * What a chat is told. It reaches the model with more authority than a message from a stranger deserves, so it only ever
 * contains a count and the user's own nicknames for people. The messages themselves are read with a tool.
 */
function describe(messages) {
  const from = [...new Set(messages.map(m => m.alias ?? 'a former contact'))].join(', ')
  const count = kind => `${messages.length} ${kind} message${messages.length > 1 ? 's' : ''} from ${from}`
  const what = messages.every(m => m.state === 'new') ? count('new') : `${count('unfinished')}, because an earlier turn was cut off`
  return `me2u: ${what}. Read with the me2u inbox tool.`
}

/** Whether a chat waits for anything: an answer, someone to use a link, new messages, or another go at one that was left open. */
export const waits = (store, chat, every) => store.expecting(chat) || store.unreadFor(chat).length > 0 || store.canTellAgain(chat, every)

const bells = new Set()
/** A second's rest, or less if mail arrives. */
const rest = () => new Promise(resolve => {
  const over = () => { clearTimeout(timer); bells.delete(over); resolve() }, timer = setTimeout(over, 1000)
  bells.add(over)
})

/** Collects messages from the relay as they arrive, until told to stop. */
export async function collect(client, signal) {
  for (let delay = 1000; !signal.aborted;) {
    const began = Date.now()
    try {
      if (await client.pull({ wait: 25, signal })) for (const ring of bells) ring()
      else if (Date.now() - began < 1000) await sleep(1000) // it was supposed to wait
      delay = 1000
    } catch {
      await sleep(signal.aborted ? 0 : delay)
      delay = Math.min(delay * 2, 60_000)
    }
  }
}

/**
 * Resolves with what to tell the chat, or with null if it is not, or no longer, waiting for anything, or if another process
 * already waits for it. `every()` is the auto-check in minutes, `gone()` says that the chat was closed, and `kept` that the app
 * holds on to a wake-up until the chat gets to it. `since` is when this process last looked at the clock. Without a `client`,
 * someone else has to collect the messages.
 */
export async function news({ store, client, chat, every, gone = () => false, kept = false, since = Date.now() }) {
  if (!waits(store, chat, every()) || !store.claimWaiter(chat, process.pid)) return null
  const done = new AbortController()
  if (client) collect(client, done.signal)
  let settled = 0 // when the computer will have been awake for long enough, if it has just been asleep
  try {
    for (let tick = 0, last = since; ; tick++) {
      const now = Date.now()
      if (now - last > SLEPT_MS) { settled = now + SETTLE_MS; tick = 0 } // tick 0: show the other chats at once that this one still listens
      last = now
      if (gone() || (tick % 5 === 0 && !(store.beat(chat, process.pid) && waits(store, chat, every())))) return null
      if (now >= settled) {
        const told = store.tell(chat, { every: every(), awoke: settled > 0, kept })
        settled = 0
        if (told.length) return describe(told)
      }
      await rest()
    }
  } finally {
    done.abort()
    store.releaseWaiter(chat, process.pid)
  }
}
