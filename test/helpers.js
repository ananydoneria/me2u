import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeClient } from '../plugin/src/client.js'
import { startRelay } from '../server/relay.js'
import { openStore } from '../plugin/src/store.js'

export const file = path => new URL(`../${path}`, import.meta.url).pathname
const NODE = ['--disable-warning=ExperimentalWarning']

/** Everything a test opens, closed when it ends, including after a failure. */
export function world(t) {
  const cleanups = []
  t.after(async () => { for (const fn of cleanups.reverse()) await fn(); delete process.env.ME2U_RELAY })
  const w = {
    async relay(options = {}) {
      const server = await startRelay({ port: 0, ...options })
      cleanups.push(() => new Promise(r => { server.close(r); server.closeAllConnections() }))
      return w.use(`http://127.0.0.1:${server.address().port}${options.key ? '#' + options.key : ''}`)
    },
    /** From here on, new people in this test use this server instead of the built-in one. */
    use: relay => process.env.ME2U_RELAY = relay,
    person(name) {
      const dir = mkdtempSync(join(tmpdir(), `me2u-${name}-`))
      const store = openStore(dir)
      cleanups.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
      return { name, dir, store, client: makeClient(store) }
    },
    /** The same person in another program, which knows only what is in the database. */
    reopen({ name, dir }) {
      const store = openStore(dir)
      cleanups.push(() => store.close())
      return { name, dir, store, client: makeClient(store) }
    },
    async pair(a, b) {
      const { link } = await a.client.invite({ name: a.name })
      await b.client.join({ link, name: b.name })
      await a.client.pull()
    },
    /** A stand-in for a Claude process showing one chat. Pass a chat's id to reopen it in a new process. */
    session(chat = randomUUID()) {
      const child = Object.assign(spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']), { chat })
      cleanups.push(() => child.kill('SIGKILL'))
      return child
    },
    mcp(person, session, env = {}) {
      const child = spawn(process.execPath, [...NODE, file('plugin/src/mcp.js')], {
        env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'cli', HOME: person.dir, ME2U_HOME: person.dir, CLAUDE_PID: String(session.pid), CLAUDE_CODE_SESSION_ID: session.chat, ...env }, stdio: ['pipe', 'pipe', 'inherit'],
      })
      cleanups.push(() => child.kill('SIGKILL'))
      const pending = new Map()
      let next = 1
      createInterface({ input: child.stdout }).on('line', line => {
        const m = JSON.parse(line)
        pending.get(m.id)?.(m); pending.delete(m.id)
      })
      const rpc = (method, params) => new Promise(resolve => {
        const id = next++
        pending.set(id, resolve)
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      })
      return {
        rpc,
        async call(name, args = {}) {
          const { result, error } = await rpc('tools/call', { name, arguments: args })
          if (error) throw new Error(error.message)
          const body = result.content[0].text
          if (result.isError) throw new Error(body)
          return JSON.parse(body)
        },
      }
    },
    /** The background hook, as Claude Code runs it when a chat is opened, me2u was used in it, or its turn finished or failed. */
    waiter(person, session, env = {}, event = 'opened') {
      const child = spawn('/bin/sh', [file('plugin/hooks/wait.sh'), event], {
        env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_PLUGIN_ROOT: file('plugin'), ME2U_HOME: person.dir, CLAUDE_PID: String(session.pid), CLAUDE_CODE_SESSION_ID: session.chat, ...env },
      })
      cleanups.push(() => child.kill('SIGKILL'))
      let stderr = ''
      child.stderr.on('data', d => { stderr += d })
      const exit = new Promise(resolve => child.on('close', code => resolve({ code, stderr })))
      return { child, exit, within: ms => Promise.race([exit, new Promise(r => setTimeout(r, ms, 'still waiting').unref())]) }
    },
    /** What the hook tells Claude when a chat is opened, or when its user writes in it. */
    news: (person, session, event = 'wrote', env = {}) => new Promise((resolve, reject) => execFile('/bin/sh', [file('plugin/hooks/news.sh'), event], {
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: file('plugin'), ME2U_HOME: person.dir, CLAUDE_PID: String(session.pid), CLAUDE_CODE_SESSION_ID: session.chat, ...env },
    }, (err, stdout) => err ? reject(err) : resolve(stdout && JSON.parse(stdout).hookSpecificOutput.additionalContext))),
  }
  return w
}
export const sleep = ms => new Promise(r => setTimeout(r, ms))
export async function until(check, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (await check()) return
  throw new Error('timed out waiting')
}

/** Two people, each with a session and an MCP server, connected by a link. */
export async function connect(w, options) {
  const relay = await w.relay(options)
  const ann = w.person('ann'), bob = w.person('bob')
  writeFileSync(join(ann.dir, '.gitconfig'), '[core]\n\teditor = vi\n[user]\n\temail = a@example.com\n\tname = Ann Lee\n')
  writeFileSync(join(bob.dir, '.gitconfig'), '[user]\n\tname = "Bob Stone"\n')
  const annSession = w.session(), bobSession = w.session()
  const a = w.mcp(ann, annSession), b = w.mcp(bob, bobSession)
  const invited = await a.call('invite')
  const joined = await b.call('join', { link: `Hey, paste this into Claude: ${invited.link}. See you there!` })
  const { notices } = await a.call('inbox')
  ann.store.turnOver(annSession.chat, false) // Claude has told Ann about it
  return { relay, ann, bob, annSession, bobSession, a, b, invited, joined, notices }
}
