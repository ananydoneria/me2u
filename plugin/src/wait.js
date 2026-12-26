// Runs in the background when a chat opens, after me2u's tools were used in it, and when a turn ends (an asyncRewake hook).
// It ends at once unless this chat is waiting for something: an answer, someone to use a link, the chat it is linked with,
// new messages because its user said to listen, or another go at a message that a failed turn left open. When that arrives,
// it exits with code 2, and Claude Code wakes Claude with whatever is on stderr.
const since = Date.now() // before anything else, so that a computer that falls asleep right now is noticed
const [{ makeClient }, { news }, { currentSession, openStore }, { setTimeout: sleep }] = await Promise.all([import('./client.js'), import('./listen.js'), import('./store.js'), import('node:timers/promises')])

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

const gone = () => {
  if (process.ppid !== parent) return true
  try { process.kill(pid, 0); return false } catch (e) { return e.code !== 'EPERM' }
}
const text = await news({ store, client: makeClient(store), chat, every: () => every, gone, since })
if (text) {
  process.stderr.write(`${text}\n`)
  await sleep(5) // so that word of having picked it up mostly gets out as well. If not, whoever asks the relay next takes care of it
}
quit(text ? 2 : 0)
