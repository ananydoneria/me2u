// me2u in Codex. Codex starts one of these for a session, and says with every tool call which session it comes from.
import './home.js'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { serve, store } from '../plugin/src/server.js'
import { home } from '../plugin/src/store.js'
import { waiterOf, waitingSessions, wakes } from './sessions.js'

const codex = process.ppid, WAIT = fileURLToPath(new URL('wait.js', import.meta.url))

/**
 * Waking sessions is left to a process of its own, wait.js, which runs only while a session listens. This one would
 * not do: Codex ends it when it puts the session away, and may not start it again before the session uses a tool of me2u's.
 */
function watch() {
  try {
    if (store.waited(waiterOf(codex)) || !waitingSessions(store).length || !existsSync(WAIT)) return // no file: me2u was updated or removed
    spawn(process.execPath, [...process.execArgv, WAIT, String(codex)], { cwd: home(), detached: true, stdio: 'ignore', windowsHide: true }).on('error', () => {}).unref()
  } catch {} // the database is busy: next time
}
setInterval(watch, 5000)
watch()

serve({
  name: 'Codex', asks: true, pid: process.pid, wakes: chat => wakes(store, chat),
  listening: '. If you are busy, that is after your current task, and if this session is closed, once it is opened again.',
  chat(meta) {
    const id = meta?.sessionId ?? meta?.threadId
    if (!id) throw new Error('This Codex is too old for me2u: it does not say which session is calling. Tell the user to update it.')
    return `codex ${id}`
  },
  used(chat) {
    store.turnOver(chat, false) // Codex does not say when a turn ends, so what has been read counts as dealt with
    watch()
  },
})
