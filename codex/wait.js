// Waits for messages for Codex sessions that listen. server.js starts it. It ends with the Codex that it is
// given, when no session listens any more, and when me2u is updated or removed.
//
// Nothing in Codex lets a plugin start a turn. But a message can be queued for a session, as "codex queue" does by hand. Codex
// delivers it within seconds if the session is idle, after the current task if it is busy, and once it is opened if it is closed.
import './home.js'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, readlinkSync } from 'node:fs'
import { basename } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { makeClient } from '../plugin/src/client.js'
import { collect, news } from '../plugin/src/listen.js'
import { alive, openStore } from '../plugin/src/store.js'
import { every, WAKE_PROBLEM, waiterOf, waitingSessions } from './sessions.js'

const TRY_AGAIN_MS = 10 * 60_000 // after a session could not be woken

const codex = Number(process.argv[2]), self = waiterOf(codex), store = openStore()
store.enter({ chat: self, pid: codex })
if (!store.claimWaiter(self, process.pid)) process.exit() // this Codex already has one

/**
 * The very Codex that runs, which is not always the first one on the PATH: the ChatGPT app brings its own. Looked up each time,
 * because an update can remove it while it runs.
 */
function findCodex() {
  const run = (command, ...args) => execFileSync(command, args, { encoding: 'utf8', timeout: 10_000, windowsHide: true }).trim()
  const paths = {
    linux: () => readlinkSync(`/proc/${codex}/exe`).replace(/ \(deleted\)$/, ''),
    win32: () => run('powershell', '-NoProfile', '-Command', `(Get-Process -Id ${codex}).Path`),
  }
  try {
    const path = (paths[process.platform] ?? (() => run('ps', '-o', 'comm=', '-p', String(codex))))()
    if (/^codex/i.test(basename(path)) && existsSync(path)) return path
  } catch {} // then the one on the PATH has to do
  return 'codex'
}
const thread = chat => chat.slice('codex '.length), options = { timeout: 20_000, windowsHide: true }

/** Whether an earlier wake-up is still in the session's queue, because Codex is busy there. Only Codex's app server can tell. */
const stillQueued = (command, chat) => new Promise(done => {
  const server = execFile(command, ['app-server'], options, () => done(false))
  server.stdin.on('error', () => {})
  createInterface({ input: server.stdout }).on('line', line => {
    let answer
    try { answer = JSON.parse(line) } catch { return }
    if (answer.id !== 1) return
    done(Boolean(answer.result?.data?.some(item => JSON.stringify(item).includes('"me2u: '))))
    server.kill()
  })
  for (const message of [
    { id: 0, method: 'initialize', params: { clientInfo: { name: 'me2u', version: '1' }, capabilities: { experimentalApi: true } } },
    { method: 'initialized' },
    { id: 1, method: 'thread/queue/list', params: { threadId: thread(chat) } },
  ]) server.stdin.write(JSON.stringify(message) + '\n')
})

const runCodex = promisify(execFile)
// Older CLIs can take "queue" for a prompt and reject --thread instead.
const noQueue = /(?:unknown|unrecognized|no such|invalid) (?:sub)?command\W+queue\b|unexpected argument\W+--thread\b/i
let retryAt = 0
/** A refused session affects only that chat. Never put command output in a message to the user. */
async function wake(chat, text) {
  if (Date.now() < retryAt) return false
  const command = findCodex()
  if (await stillQueued(command, chat)) return true
  if (!waitingSessions(store).includes(chat)) return false // the user stopped listening during the queue check
  try {
    await runCodex(command, ['queue', '--thread', thread(chat), '--message', text], options)
  } catch (err) {
    let problem
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ENOEXEC'].includes(err.code)) problem = 'cannot start'
    else if (noQueue.test(err.stderr)) problem = 'no queue'
    if (problem) {
      store.set(WAKE_PROBLEM, problem)
      retryAt = Date.now() + TRY_AGAIN_MS // other chats need not launch the same broken command
    }
    return false
  }
  if (store.setting(WAKE_PROBLEM)) store.run('DELETE FROM settings WHERE key = ?', WAKE_PROBLEM)
  return true
}

const waiting = new Set()
async function waitFor(chat) {
  waiting.add(chat)
  const gone = () => !waitingSessions(store).includes(chat)
  try {
    for (let text; (text = await news({ store, chat, every: () => every(store, chat), kept: true, gone }));) {
      if (await wake(chat, text)) continue
      store.notTold(chat)
      if (gone()) break
      await sleep(TRY_AGAIN_MS)
    }
  } finally { waiting.delete(chat) }
}

function quit() {
  for (const chat of waiting) store.releaseWaiter(chat, process.pid)
  store.run('DELETE FROM chats WHERE id = ? AND waiter = ?', self, process.pid)
  process.exit()
}
if (!waitingSessions(store).length) quit() // the last listener may have stopped while this process was starting
collect(makeClient(store), new AbortController().signal)
for (let looked = 0; ; await sleep(1000)) {
  if (!alive(codex) || !existsSync(fileURLToPath(import.meta.url))) quit()
  if (Date.now() - looked < 5000) continue
  looked = Date.now()
  if (!store.beat(self, process.pid)) quit()
  const sessions = waitingSessions(store)
  if (!sessions.length) quit()
  for (const chat of sessions) if (!waiting.has(chat)) waitFor(chat)
}
